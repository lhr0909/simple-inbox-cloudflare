import { DEFAULT_SORTING_DOCUMENT } from '@cloudflare-inbox/contracts/sorting'
import {
  createInboxDatabase,
  mailboxes,
  messages,
  sortingSettings,
  sortingVersions,
  threads,
} from '@cloudflare-inbox/db'
import { seedSyntheticInbox } from '@cloudflare-inbox/db/testing'
import {
  meterRowsRead,
  openLocalD1,
  seedSyntheticConversations,
  type MeteredD1,
} from '@cloudflare-inbox/db/testing-d1'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { captureInboundEmail } from '../src/services/inbound'
import { D1MailStore } from '../src/services/mail-store'
import {
  createDependencies,
  createFakeEnvironment,
  createForwardableMessage,
  FakeMailStore,
  NOW,
} from './support/fakes'

const OWNER = 'user_owner'
const SUPPORT = 'mailbox_support'
const MAILBOXES = [SUPPORT, 'mailbox_b']
const SMALL = 100
const LARGE = 4 * SMALL

let database: Awaited<ReturnType<typeof openLocalD1>>
let metered: MeteredD1

beforeAll(async () => {
  database = await openLocalD1()
  metered = meterRowsRead(database.binding)
  await seedSyntheticInbox(database.binding, {
    mailboxes: MAILBOXES.map((id) => ({
      address: `${id}@example.test`,
      forwardTo: null,
      id,
      ownerUserId: OWNER,
      senderAlias: null,
    })),
    now: NOW,
    users: [{ email: 'owner@example.test', id: OWNER }],
  })
}, 60_000)

afterAll(() => database.close())

describe.each([
  { conversations: SMALL, offset: 0 },
  { conversations: LARGE, offset: SMALL },
])('rows an email reads with $conversations conversations in every mailbox', (size) => {
  beforeAll(
    () =>
      seedSyntheticConversations(database.binding, {
        conversations: size.conversations - size.offset,
        firstSentAt: NOW,
        mailboxIds: MAILBOXES,
        offset: size.offset,
        ownerUserId: OWNER,
      }),
    60_000,
  )

  it('finds the conversation of a reply by any Message-ID it was sent under', async () => {
    const store = new D1MailStore(metered.binding)
    metered.takeRowsRead()
    expect(await store.findThreadByMessageIds(SUPPORT, ['<message-0-7-0@example.test>'])).toBe(
      'thread-0-7',
    )
    expect(
      await store.findThreadByMessageIds(SUPPORT, ['<provider-message-0-8-1@example.test>']),
    ).toBe('thread-0-8')
    expect(
      await store.findThreadByMessageIds('mailbox_b', ['<message-0-7-0@example.test>']),
    ).toBeUndefined()
    expect(metered.takeRowsRead()).toBeLessThan(20)
  })

  it('reads a few rows for each unknown reference', async () => {
    const references = Array.from({ length: 20 }, (_, index) => `<unknown-${index}@example.test>`)
    metered.takeRowsRead()
    expect(
      await new D1MailStore(metered.binding).findThreadByMessageIds(SUPPORT, references),
    ).toBeUndefined()
    expect(metered.takeRowsRead()).toBeLessThan(100)
  })

  it('looks up a new or a common subject without reading the other recent conversations', async () => {
    await createInboxDatabase(database.binding)
      .update(threads)
      .set({ normalizedSubject: 'invoice' })
      .where(eq(threads.mailboxId, 'mailbox_b'))
    const store = new D1MailStore(metered.binding)
    const candidates = (normalizedSubject: string) =>
      store.listSubjectThreadCandidates({
        mailboxId: 'mailbox_b',
        normalizedSubject,
        receivedAt: NOW + 1e9,
        windowMs: 2e9,
      })

    metered.takeRowsRead()
    expect(await candidates('never seen before')).toEqual([])
    expect(metered.takeRowsRead()).toBeLessThan(5)
    expect((await candidates('invoice')).map(({ threadId }) => threadId)).toEqual(
      Array.from({ length: 20 }, (_, index) => `thread-1-${size.conversations - 1 - index}`),
    )
    expect(metered.takeRowsRead()).toBeLessThan(350)
  })

  it('forwards without reading other conversations or mailboxes', async () => {
    const db = createInboxDatabase(database.binding)
    for (let number = size.offset; number < size.conversations; number += 10) {
      await db.insert(mailboxes).values(
        Array.from({ length: 10 }, (_, index) => ({
          address: `discovered-${number + index}@example.test`,
          createdAt: NOW,
          id: `discovered-${number + index}`,
          updatedAt: NOW,
        })),
      )
    }
    await db
      .update(messages)
      .set({
        forwardAttemptedAt: null,
        forwardState: 'pending',
        providerErrorCode: null,
        retryability: 'retryable',
      })
      .where(eq(messages.id, 'message-0-9-2'))
    const store = new D1MailStore(metered.binding)
    const claim = () => store.claimPendingForward({ messageId: 'message-0-9-2', now: NOW + 1e9 })
    const forwardTo = (address: string | null) =>
      db.update(mailboxes).set({ forwardTo: address }).where(eq(mailboxes.id, SUPPORT))

    metered.takeRowsRead()
    expect(await store.findLatestOwnerForward(SUPPORT, 'thread-0-9')).toBe(
      '<provider-message-0-9-0@example.test>',
    )
    await forwardTo(null)
    expect(await claim()).toBe(false)
    await forwardTo('owner@example.test')
    expect(await claim()).toBe(true)
    expect(metered.takeRowsRead()).toBeLessThan(30)
  })

  it('sorts an arriving email for a few rows more than without sorting', async () => {
    const db = createInboxDatabase(database.binding)
    await db
      .insert(sortingVersions)
      .values({
        createdAt: NOW,
        document: JSON.stringify(DEFAULT_SORTING_DOCUMENT),
        id: 1,
        note: '',
      })
      .onConflictDoNothing()
    const store = new D1MailStore(metered.binding)
    const runtime = createFakeEnvironment()
    runtime.env.GEMINI_API_KEY = 'synthetic-key'
    const arrive = async (mode: 'off' | 'on', id: string, inReplyTo: string) => {
      const values = { id: 1, mode, updatedAt: NOW, versionId: 1 }
      await db
        .insert(sortingSettings)
        .values(values)
        .onConflictDoUpdate({ set: values, target: sortingSettings.id })
      const raw = [
        'From: customer-7@example.test',
        `To: ${SUPPORT}@example.test`,
        `Subject: Re: ${id} ${size.conversations}`,
        `Message-ID: <${id}-${size.conversations}@example.test>`,
        `In-Reply-To: <${inReplyTo}@example.test>`,
        '',
        `Body ${id} ${size.conversations}`,
      ].join('\r\n')
      metered.takeRowsRead()
      const outcome = await captureInboundEmail(
        createForwardableMessage(new TextEncoder().encode(raw), { to: `${SUPPORT}@example.test` })
          .message,
        runtime.env,
        createDependencies(new FakeMailStore(), {
          createStore: () => store,
          fetch: async () =>
            Response.json({
              answers: {
                label: {
                  probabilities: { support: 1, worth_reading: 0, low_priority: 0, spam: 0 },
                },
              },
            }),
          generateId: () => crypto.randomUUID(),
        }),
        'trace_rows_read_test',
      )
      expect(outcome.kind).toBe('captured')
      return metered.takeRowsRead()
    }
    const without = await arrive('off', 'off', 'message-0-7-0')
    expect(await arrive('on', 'conversation', 'message-0-7-0')).toBeLessThan(without + 20)
    expect(await arrive('on', 'gemini', 'unknown')).toBeLessThan(without + 20)
    const answered = `gemini-${size.conversations}`
    expect(await arrive('on', 'gemini-again', answered)).toBeLessThan(without + 20)
    expect(without).toBeLessThan(60)
  }, 30_000)

  it('recognizes a reply it already relayed without reading the mailbox', async () => {
    const store = new D1MailStore(metered.binding)
    const digest = (number: number) => number.toString(16).padStart(64, '0')
    const relayed = { mailboxId: SUPPORT, rawSha256: digest(1e9 + 3 * 7 + 1) }
    metered.takeRowsRead()
    expect(await store.hasRawProjection({ ...relayed, direction: 'outbound' })).toBe(true)
    expect(
      await store.hasRawProjection({ ...relayed, direction: 'outbound', mailboxId: 'mailbox_b' }),
    ).toBe(false)
    expect(
      await store.hasRawProjection({
        direction: 'outbound',
        mailboxId: SUPPORT,
        rawSha256: digest(1e9 + 3 * 7),
      }),
    ).toBe(false)
    expect(metered.takeRowsRead()).toBeLessThan(10)
  })
})
