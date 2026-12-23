import {
  DEFAULT_SORTING_DOCUMENT,
  type ApiTokenCreatedResponse,
  type MailboxListResponse,
  type SortingDocument,
  type SortingQueueResponse,
  type ThreadDetailResponse,
  type ThreadListResponse,
} from '@cloudflare-inbox/contracts'
import {
  labelHarnessMessage,
  migrateAndSeedHarness,
  sameOriginHeaders,
  sessionCookie,
  setHarnessSorting,
  startInboxTestHarness,
  TEST_IDS,
  TEST_MAGIC_TOKEN,
  type InboxTestHarness,
} from '@cloudflare-inbox/test-harness'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const DOCUMENT: SortingDocument = {
  ...DEFAULT_SORTING_DOCUMENT,
  senderRules: [
    { kind: 'domain', value: 'news.example.test', label: 'low_priority' },
    { kind: 'domain', value: 'junk.example.test', label: 'spam' },
  ],
}

describe('mail sorting in the built Worker', () => {
  let harness: InboxTestHarness
  let cookie: string
  let tokens: { all: string; selected: string; sender: string }

  beforeAll(async () => {
    harness = await startInboxTestHarness()
    await migrateAndSeedHarness(harness)
    cookie = sessionCookie(
      await request('/auth/magic-links/verify', {
        body: { token: TEST_MAGIC_TOKEN },
        method: 'POST',
      }),
    )
    const issue = async (body: Record<string, unknown>) => {
      const response = await request('/auth/api-tokens', {
        body: { expiresAt: null, name: 'Synthetic agent', ...body },
        headers: sameOriginHeaders(harness.origin, cookie),
        method: 'POST',
      })
      expect(response.status).toBe(201)
      return ((await response.json()) as ApiTokenCreatedResponse).token
    }
    tokens = {
      all: await issue({ mailboxIds: null, scopes: ['read', 'settings'] }),
      selected: await issue({
        mailboxIds: [TEST_IDS.mailbox],
        scopes: ['read'],
      }),
      sender: await issue({ mailboxIds: null, scopes: ['send'] }),
    }
  })

  afterAll(async () => harness.close())

  function request(
    path: string,
    init: { body?: unknown; headers?: Record<string, string>; method?: string } = {},
  ) {
    return harness.worker.fetch(new URL(`/api/v1${path}`, harness.origin).href, {
      headers: { 'content-type': 'application/json', ...init.headers },
      method: init.method ?? 'GET',
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
  }
  const withToken = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })
  const read = async <T>(path: string, token = tokens.all): Promise<T> => {
    const response = await request(path, withToken(token))
    expect(response.status, path).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    return (await response.json()) as T
  }
  async function deliver(from: string, subject: string, to = 'inbox@example.test') {
    await harness.worker.email({
      from,
      raw: [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Message-ID: <${subject.replaceAll(' ', '-')}@example.test>`,
        '',
        `Body of ${subject}`,
      ].join('\r\n'),
      to,
    })
    const page = await read<ThreadListResponse>(
      `/threads?mailboxId=${await mailboxId(to)}&folder=all`,
    )
    const spam = await read<ThreadListResponse>(
      `/threads?mailboxId=${await mailboxId(to)}&folder=spam`,
    )
    const thread = [...page.items, ...spam.items].find((item) => item.subject === subject)
    return (await read<ThreadDetailResponse>(`/threads/${thread!.id}`)).messages[0]!
  }
  async function mailboxId(address: string) {
    const { mailboxes } = await read<MailboxListResponse>('/mailboxes')
    return mailboxes.find((mailbox) => mailbox.address === address)!.id
  }
  const counts = async () =>
    (await read<MailboxListResponse>('/mailboxes')).mailboxes.find(
      ({ id }) => id === TEST_IDS.mailbox,
    )!.counts

  it('is off on a new installation, and says so to a token for all inboxes only', async () => {
    expect(await read('/sorting')).toEqual({ mode: 'off', version: null })
    expect((await request('/sorting', withToken(tokens.selected))).status).toBe(403)
    expect((await request('/sorting', withToken(tokens.sender))).status).toBe(403)
    expect((await request('/sorting')).status).toBe(401)
    expect((await request('/sorting', { headers: { cookie } })).status).toBe(200)
    expect(await deliver('ann@news.example.test', 'before sorting')).toMatchObject({
      inbox: true,
      label: null,
      lowPriorityAt: null,
    })
    expect(await counts()).toMatchObject({ inbox: 1, low_priority: 0, unread: 1 })
  })

  it('hides ruled mail, shows the live version, and keeps the rest without a key', async () => {
    const versionId = await setHarnessSorting(harness, { document: DOCUMENT, mode: 'on' })
    expect(await read('/sorting')).toEqual({
      mode: 'on',
      version: {
        createdAt: expect.any(String),
        document: DOCUMENT,
        id: versionId,
        note: 'synthetic',
      },
    })
    const label = { decidedBy: 'rule', probabilities: null, versionId }
    expect(await deliver('ann@news.example.test', 'newsletter')).toMatchObject({
      forwardState: 'not_applicable',
      inbox: false,
      label: { ...label, value: 'low_priority' },
      lowPriorityAt: expect.any(String),
      spamAt: null,
    })
    expect(await deliver('ann@junk.example.test', 'junk')).toMatchObject({
      forwardState: 'not_applicable',
      inbox: false,
      label: { ...label, value: 'spam' },
      lowPriorityAt: null,
      spamReason: 'sorting',
    })
    expect(await deliver('ann@other.example.test', 'question')).toMatchObject({
      inbox: true,
      label: null,
    })
    expect(await counts()).toMatchObject({
      all: 3,
      archive: 0,
      inbox: 2,
      low_priority: 1,
      spam: 1,
      unread: 2,
    })
    const low = await read<ThreadListResponse>(
      `/threads?mailboxId=${TEST_IDS.mailbox}&folder=low_priority`,
    )
    expect(low.items).toMatchObject([
      { hasInbox: false, hasLowPriority: true, hasNormal: true, subject: 'newsletter' },
    ])
    expect(await (await request('/capabilities')).json()).toMatchObject({ ai: false })
  })

  it('remembers a move by the owner and not one by a token', async () => {
    const moved = async (subject: string, headers: Record<string, string>) => {
      const { threadId } = await deliver('ann@news.example.test', subject)
      const response = await request(`/threads/${threadId}/state`, {
        body: { location: 'inbox' },
        headers,
        method: 'PATCH',
      })
      expect(response.status).toBe(204)
      return (await read<ThreadDetailResponse>(`/threads/${threadId}`)).messages[0]!
    }
    expect(await moved('moved by owner', sameOriginHeaders(harness.origin, cookie))).toMatchObject({
      inbox: true,
      label: { decidedBy: 'owner', value: 'worth_reading' },
      lowPriorityAt: null,
    })
    expect(await moved('moved by agent', withToken(tokens.all).headers)).toMatchObject({
      inbox: true,
      label: { decidedBy: 'rule', value: 'low_priority' },
      lowPriorityAt: null,
    })
  })

  it('lists the check queue within the inboxes of the token', async () => {
    const day = 24 * 60 * 60 * 1_000
    const versionId = await setHarnessSorting(harness, { document: DOCUMENT, mode: 'watch' })
    const unsure = await deliver('ann@other.example.test', 'unsure')
    const sampled = await deliver('ann@other.example.test', 'sampled')
    const elsewhere = await deliver('ann@other.example.test', 'elsewhere', 'else@example.test')
    const now = Date.now()
    for (const [message, tier, age] of [
      [unsure, 'check', 1],
      [sampled, 'hide', 14],
      [elsewhere, 'check', 1],
    ] as const) {
      await labelHarnessMessage(harness, {
        messageId: message.id,
        receivedAt: now - age * day,
        tier,
        versionId,
      })
    }
    const since = new Date(now - 14 * day).toISOString()
    const queue = await read<SortingQueueResponse>(`/sorting/queue?since=${since}`)
    expect(queue.nextCursor).toBeNull()
    expect(queue.items.map(({ messageId }) => messageId).sort()).toEqual(
      [unsure.id, sampled.id, elsewhere.id].sort(),
    )
    expect(queue.items[0]).toEqual({
      from: { address: 'ann@other.example.test', displayName: null },
      label: {
        decidedBy: 'gemini',
        probabilities: { support: 0.1, worth_reading: 0, low_priority: 0.2, spam: 0.7 },
        value: 'spam',
        versionId,
      },
      mailboxId: TEST_IDS.mailbox,
      messageId: sampled.id,
      reason: 'sample',
      receivedAt: since,
      subject: 'sampled',
      threadId: sampled.threadId,
    })

    const page = await read<SortingQueueResponse>(
      `/sorting/queue?since=${since}&limit=1`,
      tokens.selected,
    )
    const rest = await read<SortingQueueResponse>(
      `/sorting/queue?since=${since}&cursor=${page.nextCursor}`,
      tokens.selected,
    )
    expect([...page.items, ...rest.items].map(({ messageId }) => messageId)).toEqual([
      sampled.id,
      unsure.id,
    ])

    for (const [query, status] of [
      ['', 400],
      ['?since=yesterday', 400],
      [`?since=${since}&limit=51`, 400],
      [`?since=${since}&cursor=not_a_real_cursor`, 400],
    ] as const) {
      expect((await request(`/sorting/queue${query}`, withToken(tokens.all))).status).toBe(status)
    }
    expect((await request(`/sorting/queue?since=${since}`, withToken(tokens.sender))).status).toBe(
      403,
    )
    expect((await request(`/sorting/queue?since=${since}`)).status).toBe(401)
  })
})
