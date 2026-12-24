import {
  DEFAULT_SORTING_DOCUMENT,
  type SortingDocument,
  type SortingMode,
  type SortingProbabilities,
} from '@cloudflare-inbox/contracts/sorting'
import {
  AuthRepository,
  createInboxDatabase,
  MailboxScopedRepository,
  mailboxes,
  messageLabels,
  messages,
  sortingSettings,
  sortingVersions,
  SpamRuleRepository,
  threads,
} from '@cloudflare-inbox/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureInboundEmail } from '../src/services/inbound'
import { D1MailStore } from '../src/services/mail-store'
import type { MailDependencies } from '../src/types'
import { TestD1Database } from './support/d1'
import {
  createDependencies,
  createFakeEnvironment,
  createForwardableMessage,
  FakeMailStore,
  NOW,
  testUuid,
} from './support/fakes'

const KEY = 'synthetic-gemini-key'
const DOCUMENT: SortingDocument = {
  ...DEFAULT_SORTING_DOCUMENT,
  products: [{ match: 'support@example.test', line: 'Notewell, an iPhone app.' }],
  senderRules: [
    { kind: 'sender', value: 'builds@tools.example.test', label: 'low_priority' },
    { kind: 'domain', value: 'junk.example.test', label: 'spam' },
    { kind: 'domain', value: 'friends.example.test', label: 'support' },
  ],
}
const SPAM = { support: 0.02, worth_reading: 0.03, low_priority: 0.05, spam: 0.9 }
const LOW = { support: 0, worth_reading: 0.1, low_priority: 0.7, spam: 0.2 }
const SUPPORT = { support: 0.6, worth_reading: 0.2, low_priority: 0.1, spam: 0.1 }
const UNSURE = { support: 0.3, worth_reading: 0.3, low_priority: 0.2, spam: 0.2 }

type Fetch = MailDependencies['fetch']

const databases: TestD1Database[] = []
let logged: string[]

beforeEach(() => {
  logged = []
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void logged.push(String(line)))
  }
})

afterEach(() => {
  vi.useRealTimers()
  for (const database of databases.splice(0)) database.close()
})

const answer = (probabilities: SortingProbabilities) => async () =>
  Response.json({ answers: { label: { probabilities } }, usage: { total_input_tokens: 412 } })

async function installation(
  options: {
    document?: unknown
    fetch?: Fetch
    key?: string | null
    mode?: SortingMode | 'no settings row'
    store?: (store: D1MailStore) => void
  } = {},
) {
  const database = new TestD1Database()
  databases.push(database)
  const binding = database.asD1()
  const db = createInboxDatabase(binding)
  const { userId } = await new AuthRepository(binding).bootstrapOwner({
    mailboxAddress: 'support@example.test',
    mailboxId: testUuid(900),
    now: NOW,
    ownerEmail: 'owner@example.test',
    userId: testUuid(901),
  })
  const mode = options.mode ?? 'on'
  if (mode !== 'no settings row') {
    await db.insert(sortingVersions).values({
      createdAt: NOW,
      document: JSON.stringify(options.document ?? DOCUMENT),
      id: 7,
      note: 'synthetic',
    })
    await db.insert(sortingSettings).values({ id: 1, mode, updatedAt: NOW, versionId: 7 })
  }
  const store = new D1MailStore(binding)
  options.store?.(store)
  const runtime = createFakeEnvironment()
  runtime.env.DB = binding
  if (options.key !== null) runtime.env.GEMINI_API_KEY = options.key ?? KEY
  const fetch = vi.fn<Fetch>(options.fetch ?? answer(SUPPORT))
  let id = 100
  const dependencies = createDependencies(new FakeMailStore(), {
    createStore: () => store,
    fetch,
    generateAliasToken: () => (id++).toString(36).padStart(32, 'a'),
    generateId: () => testUuid(id++),
  })
  const deliver = async (input: Parameters<typeof email>[0]) =>
    captureInboundEmail(
      createForwardableMessage(new TextEncoder().encode(email(input))).message,
      runtime.env,
      dependencies,
      'trace_sorting_test',
    )
  const stored = async (id: string) => {
    const [row] = await db
      .select()
      .from(messages)
      .leftJoin(messageLabels, eq(messageLabels.messageId, messages.id))
      .where(eq(messages.internetMessageId, `<${id}@example.test>`))
    return { label: row?.message_labels ?? null, message: row!.messages }
  }
  const ownerWrites = async (threadId: string, id = 'owner-reply') =>
    db.insert(messages).values({
      createdAt: NOW,
      direction: 'outbound',
      forwardState: 'not_applicable',
      fromAddress: 'support@example.test',
      htmlPolicy: 'none',
      id,
      inbox: false,
      internetMessageId: `<${id}@example.test>`,
      mailboxId: testUuid(900),
      preview: 'Reply',
      rawR2Key: `raw/${id}`,
      rawSha256: 'f'.repeat(64),
      rawSize: 1,
      retryability: 'not_retryable',
      sendState: 'sent',
      sentAt: NOW,
      subject: 'Reply',
      threadId,
      updatedAt: NOW,
    })
  return {
    block: (value: string) =>
      new SpamRuleRepository(binding, userId).add({
        createdAt: NOW,
        id: testUuid(950),
        kind: 'sender',
        value,
      }),
    db,
    deliver,
    dependencies,
    fetch,
    forwarded: () => runtime.sent.map(({ subject }) => subject),
    ownerWrites,
    stored,
    webmail: new MailboxScopedRepository(binding, { userId }),
  }
}

function email(input: { from?: string; id: string; inReplyTo?: string; subject?: string }) {
  return [
    `From: Sam Example <${input.from ?? 'sam@sender.example.test'}>`,
    'To: support@example.test',
    'Reply-To: replies@sender.example.test',
    `Subject: ${input.subject ?? input.id}`,
    `Message-ID: <${input.id}@example.test>`,
    ...(input.inReplyTo === undefined ? [] : [`In-Reply-To: <${input.inReplyTo}@example.test>`]),
    'Date: Fri, 01 Aug 2026 04:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'A private sentence.',
  ].join('\r\n')
}

describe.each(['off', 'no settings row'] as const)('sorting with %s', (mode) => {
  it('asks nobody and stores no label for new, answered, blocked, or repeated mail', async () => {
    const inbox = await installation({ mode })
    const first = await inbox.deliver({ id: 'new' })
    if (first.kind !== 'captured') throw new Error('Not captured.')
    await inbox.ownerWrites(first.threadId)
    await inbox.deliver({ id: 'answer', inReplyTo: 'owner-reply' })
    await inbox.deliver({ from: 'builds@tools.example.test', id: 'ruled' })
    expect((await inbox.deliver({ id: 'new' })).kind).toBe('duplicate')
    await inbox.block('sam@sender.example.test')
    await inbox.deliver({ id: 'blocked' })

    expect(inbox.fetch).not.toHaveBeenCalled()
    expect(await inbox.db.select().from(messageLabels)).toEqual([])
    expect(inbox.forwarded()).toEqual(['new', 'answer', 'ruled'])
    expect(logged.filter((line) => line.includes('mail.sorting'))).toEqual([])
    expect((await inbox.stored('blocked')).message).toMatchObject({
      forwardState: 'not_applicable',
      inbox: false,
      spamReason: 'blacklist_sender',
    })
  })

  it('ends a pending forward as spam after the owner marked the email and blocked its sender', async () => {
    const inbox = await installation({
      mode,
      store: (store) =>
        vi
          .spyOn(store, 'findLatestOwnerForward')
          .mockRejectedValueOnce(new Error('synthetic D1 failure')),
    })
    await expect(inbox.deliver({ id: 'mail' })).rejects.toThrow('synthetic D1 failure')
    const { message } = await inbox.stored('mail')
    expect(message.forwardState).toBe('pending')
    await inbox.block('sam@sender.example.test')
    await inbox.webmail.patchMessageState(message.threadId, { location: 'spam' }, NOW + 1, 'owner')
    const { label } = await inbox.stored('mail')
    expect(label).toMatchObject({ label: null, ownerLabel: 'spam', versionId: null })

    expect((await inbox.deliver({ id: 'mail' })).kind).toBe('duplicate')

    expect(await inbox.stored('mail')).toEqual({
      label,
      message: expect.objectContaining({
        forwardState: 'not_applicable',
        inbox: false,
        spamAt: NOW,
        spamReason: 'blacklist_sender',
      }),
    })
    expect(inbox.forwarded()).toEqual([])
    expect(inbox.fetch).not.toHaveBeenCalled()
  })

  it('stores the message row that the version without sorting stored', async () => {
    const inbox = await installation({ mode })
    await inbox.deliver({ id: 'new' })
    const { message } = await inbox.stored('new')
    expect(message).toEqual({
      createdAt: NOW,
      direction: 'inbound',
      forwardAttemptedAt: NOW,
      forwardState: 'forwarded',
      fromAddress: 'sam@sender.example.test',
      fromName: 'Sam Example',
      htmlBody: message.htmlBody,
      htmlPolicy: 'sanitized',
      id: testUuid(103),
      inReplyTo: null,
      inbox: true,
      ingestDigest: message.ingestDigest,
      internetMessageId: '<new@example.test>',
      lowPriorityAt: null,
      mailboxId: testUuid(900),
      preview: 'A private sentence.',
      providerErrorCode: null,
      providerMessageId: '<provider-accepted@example.test>',
      rawDeletedAt: null,
      rawR2Key: message.rawR2Key,
      rawSha256: message.rawSha256,
      rawSize: email({ id: 'new' }).length,
      readAt: null,
      receivedAt: NOW,
      retryability: 'not_retryable',
      sendAttemptedAt: null,
      sendState: 'not_applicable',
      sentAt: Date.parse('2026-08-01T04:00:00.000Z'),
      spamAt: null,
      spamReason: null,
      starredAt: null,
      subject: 'new',
      textBody: 'A private sentence.',
      threadId: testUuid(102),
      trashedAt: null,
      updatedAt: NOW,
    })
  })
})

describe('the first match decides', () => {
  it('blocks before a sender rule', async () => {
    const inbox = await installation()
    await inbox.block('ann@friends.example.test')
    await inbox.deliver({ from: 'ann@friends.example.test', id: 'mail' })
    expect(await inbox.stored('mail')).toMatchObject({
      label: { decidedBy: 'rule', label: 'spam', tier: 'hide', versionId: 7 },
      message: { inbox: false, spamAt: NOW, spamReason: 'blacklist_sender' },
    })
    expect(inbox.fetch).not.toHaveBeenCalled()
    expect(inbox.forwarded()).toEqual([])
  })

  it.each([
    ['builds@tools.example.test', 'low_priority', { lowPriorityAt: NOW, spamAt: null }],
    ['a@mail.junk.example.test', 'spam', { lowPriorityAt: null, spamReason: 'sorting' }],
  ] as const)('hides mail from %s by a sender rule', async (from, label, message) => {
    const inbox = await installation()
    await inbox.deliver({ from, id: 'mail' })
    expect(await inbox.stored('mail')).toMatchObject({
      label: { decidedBy: 'rule', label, tier: 'hide' },
      message: { forwardState: 'not_applicable', inbox: false, ...message },
    })
    expect(inbox.fetch).not.toHaveBeenCalled()
    expect(inbox.forwarded()).toEqual([])
  })

  it('follows a sender rule before the conversation', async () => {
    const inbox = await installation()
    const first = await inbox.deliver({ from: 'builds@tools.example.test', id: 'first' })
    if (first.kind !== 'captured') throw new Error('Not captured.')
    await inbox.ownerWrites(first.threadId)
    await inbox.deliver({
      from: 'builds@tools.example.test',
      id: 'second',
      inReplyTo: 'owner-reply',
    })
    expect(await inbox.stored('second')).toMatchObject({
      label: { decidedBy: 'rule', label: 'low_priority' },
      message: { inbox: false, threadId: first.threadId },
    })
  })

  it('shows mail from a sender with a wanted label', async () => {
    const inbox = await installation({ fetch: answer(SPAM) })
    await inbox.deliver({ from: 'ann@friends.example.test', id: 'mail' })
    expect(await inbox.stored('mail')).toMatchObject({
      label: { decidedBy: 'rule', label: 'support', tier: 'show' },
      message: { inbox: true },
    })
    expect(inbox.forwarded()).toEqual(['mail'])
  })

  it.each([
    [SUPPORT, 'support'],
    [UNSURE, 'support'],
    [{ support: 0.2, worth_reading: 0.6, low_priority: 0.1, spam: 0.1 }, 'worth_reading'],
  ])(
    'never hides or asks about an answer to the owner, and keeps Support',
    async (firstAnswer, expected) => {
      const inbox = await installation({ fetch: answer(firstAnswer) })
      const first = await inbox.deliver({ id: 'question' })
      if (first.kind !== 'captured') throw new Error('Not captured.')
      await inbox.ownerWrites(first.threadId)
      inbox.fetch.mockImplementation(answer(SPAM))
      await inbox.deliver({ id: 'answer', inReplyTo: 'owner-reply' })
      expect(await inbox.stored('answer')).toMatchObject({
        label: { decidedBy: 'conversation', label: expected, spamProbability: null, tier: 'show' },
        message: { inbox: true, threadId: first.threadId },
      })
      expect(inbox.fetch).toHaveBeenCalledOnce()
      expect(inbox.forwarded()).toEqual(['question', 'answer'])
    },
  )

  it('asks Gemini about a conversation that the owner has not written in', async () => {
    const inbox = await installation()
    await inbox.deliver({ id: 'first' })
    inbox.fetch.mockImplementation(answer(SPAM))
    await inbox.deliver({ id: 'second', inReplyTo: 'first' })
    expect(await inbox.stored('second')).toMatchObject({
      label: { decidedBy: 'gemini', label: 'spam' },
      message: { inbox: false },
    })
  })
})

describe('a decision by Gemini', () => {
  it('sends the email once and stores the answer', async () => {
    const inbox = await installation()
    await inbox.deliver({ id: 'mail', subject: 'Export' })
    expect(inbox.fetch).toHaveBeenCalledOnce()
    const body = JSON.parse(inbox.fetch.mock.calls[0]![1].body as string)
    expect(JSON.parse(body.input)).toEqual({
      email: {
        attachments: [],
        body: 'A private sentence.',
        from: 'Sam Example <sam@sender.example.test>',
        replyTo: ['replies@sender.example.test'],
        subject: 'Export',
      },
      mailbox: 'support@example.test',
      product: 'Notewell, an iPhone app.',
    })
    expect((await inbox.stored('mail')).label).toEqual({
      createdAt: NOW,
      decidedBy: 'gemini',
      durationMs: 0,
      failure: null,
      inputTokens: 412,
      label: 'support',
      lowPriorityProbability: 0.1,
      messageId: (await inbox.stored('mail')).message.id,
      ownerLabel: null,
      spamProbability: 0.1,
      supportProbability: 0.6,
      tier: 'show',
      versionId: 7,
      worthReadingProbability: 0.2,
    })
  })

  it.each([
    ['spam at the cut-off', SPAM, 'spam', 'hide', false],
    ['Low priority at the cut-off, 0.7 + 0.2', LOW, 'low_priority', 'hide', false],
    [
      'junk just below the cut-off',
      { support: 0.05, worth_reading: 0.051, low_priority: 0.199, spam: 0.7 },
      'spam',
      'check',
      true,
    ],
    ['Support at the cut-off', SUPPORT, 'support', 'show', true],
    [
      'Support just below the cut-off',
      { support: 0.599, worth_reading: 0.201, low_priority: 0.1, spam: 0.1 },
      'support',
      'check',
      true,
    ],
  ] as const)('handles %s', async (_name, probabilities, label, tier, visible) => {
    const inbox = await installation({ fetch: answer(probabilities) })
    await inbox.deliver({ id: 'mail' })
    const { label: stored, message } = await inbox.stored('mail')
    expect(stored).toMatchObject({ decidedBy: 'gemini', label, tier })
    expect(message).toMatchObject({
      forwardState: visible ? 'forwarded' : 'not_applicable',
      inbox: visible,
      lowPriorityAt: tier === 'hide' && label === 'low_priority' ? NOW : null,
      spamAt: tier === 'hide' && label === 'spam' ? NOW : null,
      spamReason: tier === 'hide' && label === 'spam' ? 'sorting' : null,
    })
    expect(inbox.forwarded()).toEqual(visible ? ['mail'] : [])
  })

  it('does not forward or ask again when a hidden email is delivered twice', async () => {
    const inbox = await installation({ fetch: answer(LOW) })
    await inbox.deliver({ id: 'mail' })
    expect((await inbox.deliver({ id: 'mail' })).kind).toBe('duplicate')
    expect(inbox.fetch).toHaveBeenCalledOnce()
    expect(inbox.forwarded()).toEqual([])
  })

  it.each([
    ['spam', SPAM],
    ['low_priority', LOW],
  ])('only watches: %s is labelled, visible, and forwarded', async (label, probabilities) => {
    const inbox = await installation({ fetch: answer(probabilities), mode: 'watch' })
    await inbox.deliver({ id: 'mail' })
    await inbox.deliver({ from: 'builds@tools.example.test', id: 'ruled' })
    expect(await inbox.stored('mail')).toMatchObject({
      label: { decidedBy: 'gemini', label, tier: 'hide' },
      message: { inbox: true, lowPriorityAt: null, spamAt: null, spamReason: null },
    })
    expect(await inbox.stored('ruled')).toMatchObject({
      label: { decidedBy: 'rule', label: 'low_priority', tier: 'hide' },
      message: { inbox: true, lowPriorityAt: null },
    })
    expect(inbox.forwarded()).toEqual(['mail', 'ruled'])
  })

  it('leaves an archived conversation archived when the new email is hidden', async () => {
    const inbox = await installation()
    const first = await inbox.deliver({ id: 'first' })
    if (first.kind !== 'captured') throw new Error('Not captured.')
    await inbox.db.update(threads).set({ archivedAt: NOW })
    inbox.fetch.mockImplementation(answer(LOW))
    await inbox.deliver({ id: 'second', inReplyTo: 'first' })
    const [thread] = await inbox.db.select().from(threads)
    expect(thread).toMatchObject({ archivedAt: NOW, messageCount: 2 })
  })
})

describe('when no label can be had', () => {
  const expectHandledAsToday = async (
    inbox: Awaited<ReturnType<typeof installation>>,
    failure: string | null,
  ) => {
    const { label, message } = await inbox.stored('mail')
    expect(message).toMatchObject({
      forwardState: 'forwarded',
      inbox: true,
      lowPriorityAt: null,
      spamAt: null,
    })
    if (failure === null) expect(label).toBeNull()
    else expect(label).toMatchObject({ failure, label: null, tier: null, versionId: 7 })
    expect(inbox.forwarded()).toEqual(['mail'])
  }

  it.each([
    ['a server that never answers', () => new Promise<Response>(() => undefined)],
    [
      'a server that sends headers and then stalls',
      async () => new Response(new ReadableStream({ start: () => undefined })),
    ],
  ])('waits 3 seconds for %s, then stores and forwards', async (_name, respond) => {
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] })
    const asked = Promise.withResolvers<void>()
    const inbox = await installation({
      fetch: () => {
        asked.resolve()
        return respond()
      },
    })
    const settled = vi.fn()
    const delivery = inbox.deliver({ id: 'mail' })
    void delivery.then(settled)
    await asked.promise
    await vi.advanceTimersByTimeAsync(2_999)
    expect(settled).not.toHaveBeenCalled()
    expect(await inbox.db.select().from(messages)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await delivery
    expect(vi.getTimerCount()).toBe(0)
    await expectHandledAsToday(inbox, 'timeout')
  })

  it.each([
    ['http_429', async () => new Response(null, { status: 429 })],
    ['http_500', async () => new Response(null, { status: 500 })],
    [
      'http_307',
      async () =>
        new Response(null, { headers: { location: 'https://b.example.test' }, status: 307 }),
    ],
    ['network_error', () => Promise.reject(new TypeError('synthetic'))],
    ['invalid_answer', async () => new Response('{')],
    ['invalid_answer', async () => Response.json({ answers: { label: { choice: 'spam' } } })],
    ['invalid_answer', answer({ support: 0, worth_reading: 0, low_priority: 0.9, spam: 0.9 })],
  ] satisfies [string, Fetch][])(
    'stores %s once and handles the email as today',
    async (failure, fetch) => {
      const inbox = await installation({ fetch })
      await inbox.deliver({ id: 'mail' })
      expect(inbox.fetch).toHaveBeenCalledOnce()
      await expectHandledAsToday(inbox, failure)
      expect(logged.filter((line) => line.includes('mail.sorting.failed'))).toHaveLength(1)
    },
  )

  it.each([null, '', ' '])('does not call without a key (%j)', async (key) => {
    const inbox = await installation({ key })
    await inbox.deliver({ id: 'mail' })
    expect(inbox.fetch).not.toHaveBeenCalled()
    await expectHandledAsToday(inbox, 'no_key')
  })

  it('does not call when the settings cannot be read', async () => {
    const inbox = await installation({
      store: (store) =>
        vi.spyOn(store, 'getLiveSorting').mockRejectedValue(new Error('synthetic D1 failure')),
    })
    await inbox.deliver({ id: 'mail' })
    expect(inbox.fetch).not.toHaveBeenCalled()
    await expectHandledAsToday(inbox, null)
    expect(logged.join('\n')).toContain('settings_unreadable')
  })

  it('does not call with a stored version that no longer parses', async () => {
    const inbox = await installation({ document: { ...DOCUMENT, cutoffs: { hide: 0 } } })
    await inbox.deliver({ id: 'mail' })
    expect(inbox.fetch).not.toHaveBeenCalled()
    await expectHandledAsToday(inbox, 'version_invalid')
  })

  it('stores the email when the conversation cannot be read', async () => {
    const inbox = await installation({
      store: (store) =>
        vi
          .spyOn(store, 'getConversationForSorting')
          .mockRejectedValue(new Error('synthetic D1 failure')),
    })
    const db = inbox.db
    await inbox.deliver({ id: 'first' })
    await inbox.deliver({ id: 'mail', inReplyTo: 'first' })
    expect(await db.select().from(messages)).toHaveLength(2)
    expect((await inbox.stored('mail')).label).toMatchObject({ failure: 'internal_error' })
    expect(inbox.forwarded()).toEqual(['first', 'mail'])
  })

  it('does not sort an email that cannot be parsed', async () => {
    const inbox = await installation({ fetch: answer(SPAM) })
    inbox.dependencies.parseMime = () => Promise.reject(new Error('synthetic'))
    await inbox.deliver({ id: 'mail' })
    expect(inbox.fetch).not.toHaveBeenCalled()
    expect(await inbox.db.select().from(messageLabels)).toEqual([])
    expect(await inbox.db.select({ inbox: messages.inbox }).from(messages)).toEqual([
      { inbox: true },
    ])
  })
})

describe('what changes while Gemini is asked', () => {
  it('joins a conversation that started in the meantime', async () => {
    const inbox = await installation()
    inbox.fetch.mockImplementationOnce(async () => {
      await inbox.deliver({ id: 'other', inReplyTo: 'root', subject: 'Same subject' })
      return answer(LOW)()
    })
    await inbox.deliver({ id: 'mail', inReplyTo: 'other', subject: 'Same subject' })
    expect(await inbox.db.select().from(threads)).toHaveLength(1)
    expect((await inbox.stored('mail')).message).toMatchObject({ inbox: false })
  })

  it('never hides an email when the owner has written in that conversation', async () => {
    const inbox = await installation()
    inbox.fetch.mockImplementationOnce(async () => {
      const other = await inbox.deliver({ id: 'other', subject: 'Same subject' })
      if (other.kind !== 'captured') throw new Error('Not captured.')
      await inbox.ownerWrites(other.threadId)
      return answer(LOW)()
    })
    await inbox.deliver({ id: 'mail', inReplyTo: 'owner-reply', subject: 'Same subject' })
    expect(await inbox.stored('mail')).toMatchObject({
      label: { decidedBy: 'conversation', label: 'support', tier: 'show' },
      message: { inbox: true },
    })
  })

  it.each([
    ['spam', SPAM],
    ['low_priority', LOW],
  ])(
    'shows and forwards an email that Gemini calls %s when the owner replies during the call',
    async (_label, probabilities) => {
      const inbox = await installation({ fetch: answer(UNSURE) })
      const first = await inbox.deliver({ id: 'first' })
      if (first.kind !== 'captured') throw new Error('Not captured.')
      inbox.fetch.mockImplementationOnce(async () => {
        await inbox.ownerWrites(first.threadId)
        return answer(probabilities)()
      })
      await inbox.deliver({ id: 'second', inReplyTo: 'first' })
      expect(await inbox.stored('second')).toMatchObject({
        label: { decidedBy: 'conversation', tier: 'show' },
        message: {
          forwardState: 'forwarded',
          inbox: true,
          lowPriorityAt: null,
          spamAt: null,
          threadId: first.threadId,
        },
      })
      expect(inbox.forwarded()).toEqual(['first', 'second'])
    },
  )

  it.each(['watch', 'on'] as const)(
    'labels mail Spam when a blocking rule arrives before the forward (%s)',
    async (mode) => {
      const inbox = await installation({
        mode,
        store: (store) =>
          vi
            .spyOn(store, 'listSpamRules')
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ id: 'late', kind: 'sender', value: 'sam@sender.example.test' }]),
      })
      await inbox.deliver({ id: 'mail' })
      expect(await inbox.stored('mail')).toMatchObject({
        label: { decidedBy: 'rule', label: 'spam', supportProbability: null, tier: 'hide' },
        message: { inbox: false, spamReason: 'blacklist_sender' },
      })
      expect(inbox.forwarded()).toEqual([])
    },
  )
})

it('logs codes, ids, and times, and never the email, its label, or the key', async () => {
  const inbox = await installation({ fetch: answer(SPAM) })
  await inbox.deliver({ id: 'mail', subject: 'A private subject' })
  inbox.fetch.mockResolvedValue(new Response(null, { status: 500 }))
  await inbox.deliver({ id: 'next', subject: 'A private subject two' })
  const lines = logged.filter((line) => line.includes('mail.sorting')).map((l) => JSON.parse(l))
  expect(lines).toEqual([
    {
      decidedBy: 'gemini',
      durationMs: 0,
      environment: 'test',
      event: 'mail.sorting.completed',
      level: 'info',
      outcome: 'completed',
      requestId: 'trace_sorting_test',
      service: 'mail',
      timestamp: expect.any(String),
      versionId: 7,
    },
    {
      code: 'http_500',
      durationMs: 0,
      environment: 'test',
      event: 'mail.sorting.failed',
      level: 'warn',
      outcome: 'failed',
      requestId: 'trace_sorting_test',
      service: 'mail',
      timestamp: expect.any(String),
      versionId: 7,
    },
  ])
  expect(logged.join('\n')).not.toMatch(/private|sender\.example|synthetic-gemini-key/u)
})

it('gives every inbox the same treatment, also one that nobody set up', async () => {
  const inbox = await installation({ fetch: answer(LOW) })
  await inbox.db.update(mailboxes).set({ whitelisted: false })
  await inbox.deliver({ id: 'mail' })
  expect((await inbox.stored('mail')).message).toMatchObject({ inbox: false, lowPriorityAt: NOW })
})
