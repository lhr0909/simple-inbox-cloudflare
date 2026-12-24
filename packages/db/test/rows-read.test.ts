import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MailProjectionRepository } from '../src/repositories/mail-projection'
import { MailboxScopedRepository } from '../src/repositories/scoped-inbox'
import { UploadedFileRepository } from '../src/repositories/uploaded-files'
import { seedSyntheticInbox } from '../src/testing'
import {
  meterRowsRead,
  openLocalD1,
  seedSyntheticConversations,
  type MeteredD1,
} from '../src/testing-d1'
import { NOW } from './support/fixtures'

const OWNER = 'user_owner'
const MAILBOXES = ['mailbox_support', 'mailbox_b', 'mailbox_c', 'mailbox_d']
const SUPPORT = 'mailbox_support'
const SMALL = 100
const LARGE = 4 * SMALL

let database: Awaited<ReturnType<typeof openLocalD1>>
let metered: MeteredD1

async function rowsRead(run: () => Promise<unknown>): Promise<number> {
  metered.takeRowsRead()
  await run()
  return metered.takeRowsRead()
}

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
  await database.binding
    .prepare("INSERT INTO sorting_versions (document, note, created_at) VALUES ('{}', '', 1)")
    .run()
}, 60_000)

afterAll(() => database.close())

describe.each([
  { conversations: SMALL, offset: 0 },
  { conversations: LARGE, offset: SMALL },
])('rows D1 reads with $conversations conversations in every mailbox', (size) => {
  const inbox = (mailboxIds?: string[]) =>
    new MailboxScopedRepository(metered.binding, { mailboxIds, userId: OWNER })

  beforeAll(async () => {
    await seedSyntheticConversations(database.binding, {
      conversations: size.conversations - size.offset,
      firstSentAt: NOW,
      mailboxIds: MAILBOXES,
      offset: size.offset,
      ownerUserId: OWNER,
    })
    await database.binding
      .prepare(`INSERT INTO uploaded_files (id, owner_user_id, filename, media_type, size,
          object_key, multipart_id, download_token, etag, outbound_send_id, created_at)
        VALUES ('file', ?, 'a.txt', 'text/plain', 1, 'key', 'part', 'token', 'etag', 'send-0-1', 1)
        ON CONFLICT DO NOTHING`)
      .bind(OWNER)
      .run()
    await database.binding
      .prepare(`INSERT INTO message_labels (message_id, version_id, label, decided_by, tier,
          support_probability, worth_reading_probability, low_priority_probability,
          spam_probability, created_at)
        SELECT id, 1, 'spam', iif(rowid % 2, 'gemini', 'rule'), iif(rowid % 4 = 1, 'check', 'hide'),
          iif(rowid % 2, 0.25, NULL), iif(rowid % 2, 0.25, NULL), iif(rowid % 2, 0.25, NULL),
          iif(rowid % 2, 0.25, NULL), received_at
        FROM (SELECT row_number() OVER (ORDER BY id) AS rowid, id, received_at FROM messages
          WHERE mailbox_id = 'mailbox_support' AND direction = 'inbound'
            AND CAST(substr(thread_id, 10) AS INTEGER) BETWEEN 10 AND 29)
        WHERE true
        ON CONFLICT DO NOTHING`)
      .run()
  }, 60_000)

  it('lists every page of a mailbox for the cost of that page', async () => {
    const repository = inbox([SUPPORT])
    const pages: number[] = []
    let cursor: string | null | undefined
    while (cursor !== null) {
      const from = cursor === undefined ? {} : { cursor }
      pages.push(
        await rowsRead(async () => {
          const page = await repository.listThreads({
            ...from,
            folder: 'all',
            limit: 50,
            mailboxId: SUPPORT,
          })
          expect(page.items).toHaveLength(50)
          cursor = page.nextCursor
        }),
      )
    }
    expect(pages).toHaveLength(size.conversations / 50)
    expect(Math.max(...pages)).toBeLessThan(2_300)
  })

  it('counts folders by reading each message in scope a fixed number of times', async () => {
    const messages = size.conversations * 3
    expect(await rowsRead(() => inbox([SUPPORT]).listMailboxes())).toBeLessThan(messages * 3 + 50)
    expect(await rowsRead(() => inbox().listMailboxes())).toBeLessThan(messages * 4 * 3 + 50)
  })

  it('lists mailbox access without reading any mail', async () => {
    expect(await rowsRead(() => inbox().listMailboxAccess())).toBeLessThan(MAILBOXES.length * 5)
  })

  it('searches without repeating the match for every conversation', async () => {
    const rows = await rowsRead(() => inbox().searchThreads({ mailboxId: SUPPORT, query: 'body' }))
    expect(rows).toBeLessThan(size.conversations * 3 * 4 * 3 + 1_500)
  })

  it.each([
    ['an inbound message', undefined],
    [
      'a sorted message',
      {
        decidedBy: 'gemini',
        durationMs: 400,
        inputTokens: 500,
        kind: 'answered',
        label: 'support',
        probabilities: { support: 1, worth_reading: 0, low_priority: 0, spam: 0 },
        tier: 'show',
        versionId: 1,
      },
    ],
  ] as const)('stores %s without reading the rest of the mail', async (name, sorting) => {
    const id = `new-${name.length}-${size.conversations}`
    const rows = await rowsRead(() =>
      new MailProjectionRepository(metered.binding).insertInboundProjection({
        projection: {
          attachments: [],
          message: {
            createdAt: NOW,
            direction: 'inbound',
            forwardAttemptedAt: null,
            forwardState: 'not_applicable',
            fromAddress: 'customer-1@example.test',
            fromName: null,
            htmlBody: null,
            htmlPolicy: 'none',
            id,
            inReplyTo: null,
            ingestDigest: `${name.length}${size.conversations}`.padStart(64, 'e'),
            internetMessageId: `<${id}@example.test>`,
            mailboxId: SUPPORT,
            preview: 'Preview',
            providerErrorCode: null,
            providerMessageId: null,
            rawR2Key: `raw/${id}`,
            rawSha256: 'e'.repeat(64),
            rawSize: 1,
            readAt: null,
            receivedAt: NOW,
            sendAttemptedAt: null,
            sendState: 'not_applicable',
            sentAt: NOW,
            subject: 'Subject 1',
            textBody: 'Body',
            threadId: 'thread-0-1',
            updatedAt: NOW,
          },
          recipients: [
            { address: 'inbox@example.test', displayName: null, kind: 'to', position: 0 },
          ],
          references: [],
        },
        sorting,
      }),
    )
    expect(rows).toBeLessThan(50)
  })

  it('reads the check queue without reading mail that is not in it', async () => {
    const week = NOW + 60 * 24 * 60 * 60 * 1_000
    const rows = await rowsRead(async () => {
      const page = await inbox().listSortingQueue({ limit: 50, now: week, since: NOW })
      expect(page.items).toHaveLength(20)
    })
    expect(rows).toBeLessThan(250)
  })

  it('serves a shared or authorized upload without reading every send', async () => {
    const uploads = new UploadedFileRepository(metered.binding)
    expect(
      await rowsRead(async () =>
        expect(await uploads.shared('token')).toMatchObject({ id: 'file' }),
      ),
    ).toBeLessThan(10)
    expect(
      await rowsRead(async () =>
        expect(await uploads.forMessage('file', 'message-0-1-1', OWNER)).toMatchObject({
          id: 'file',
        }),
      ),
    ).toBeLessThan(10)
  })
})

it('lists Other inbound without building summaries that the page does not show', async () => {
  const hide = (whitelisted: 0 | 1) =>
    database.binding
      .prepare("UPDATE mailboxes SET whitelisted = ? WHERE id = 'mailbox_c'")
      .bind(whitelisted)
      .run()
  await hide(0)
  const rows = await rowsRead(async () => {
    const page = await new MailboxScopedRepository(metered.binding, { userId: OWNER }).listThreads({
      folder: 'all',
      limit: 50,
      mailboxId: 'other',
    })
    expect(page.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `thread-2-${LARGE - 1 - index}`),
    )
  })
  await hide(1)
  expect(rows).toBeLessThan(LARGE * MAILBOXES.length * 2 + 2_300)
})

it('pages through a long run of equal dates for the cost of each page', async () => {
  const mailboxId = 'mailbox_d'
  await database.binding
    .prepare('UPDATE threads SET last_message_at = ? WHERE mailbox_id = ?')
    .bind(NOW, mailboxId)
    .run()
  const repository = new MailboxScopedRepository(metered.binding, { userId: OWNER })
  const ids: string[] = []
  const pages: number[] = []
  let cursor: string | null | undefined
  while (cursor !== null) {
    const from = cursor === undefined ? {} : { cursor }
    pages.push(
      await rowsRead(async () => {
        const page = await repository.listThreads({ ...from, folder: 'all', limit: 50, mailboxId })
        ids.push(...page.items.map(({ id }) => id))
        cursor = page.nextCursor
      }),
    )
  }
  expect(ids).toEqual(
    Array.from({ length: LARGE }, (_, number) => `thread-3-${number}`)
      .sort()
      .reverse(),
  )
  expect(Math.max(...pages)).toBeLessThan(2_300)
})
