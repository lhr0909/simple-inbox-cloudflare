import type { SortingLabel } from '@cloudflare-inbox/contracts/sorting'
import { afterEach, describe, expect, it } from 'vitest'

import { MailProjectionRepository } from '../src/repositories/mail-projection'
import { MailboxScopedRepository } from '../src/repositories/scoped-inbox'
import { SortingRepository, type SortingResult } from '../src/repositories/sorting'
import { TestD1Database } from './support/d1'
import {
  insertInboundMessage,
  insertMailbox,
  insertMember,
  insertOutboundMessage,
  insertThread,
  insertUser,
  NOW,
} from './support/fixtures'

const databases: TestD1Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

const answered = (
  label: SortingLabel,
  tier: 'check' | 'hide' | 'show',
  probabilities: Partial<Record<SortingLabel, number>> = {},
): SortingResult => ({
  decidedBy: 'gemini',
  durationMs: 400,
  inputTokens: 500,
  kind: 'answered',
  label,
  probabilities: { support: 0, worth_reading: 0, low_priority: 0, spam: 0, ...probabilities },
  tier,
  versionId: 1,
})

describe('live sorting version', () => {
  it('is off without a settings row, and names the version once one is chosen', async () => {
    const { db, sorting } = installation()
    expect(await sorting.live()).toEqual({ mode: 'off', version: null })
    db.sqlite.prepare("INSERT INTO sorting_settings VALUES (1, 'watch', 1, ?)").run(NOW)
    expect(await sorting.live()).toEqual({
      mode: 'watch',
      version: { createdAt: NOW, document: '{}', id: 1, note: 'first' },
    })
  })

  it.each([
    ['a second settings row', "INSERT INTO sorting_settings VALUES (2, 'off', NULL, 1)"],
    ['an unknown mode', "INSERT INTO sorting_settings VALUES (1, 'maybe', 1, 1)"],
    ['watching without a version', "INSERT INTO sorting_settings VALUES (1, 'watch', NULL, 1)"],
    ['a version that does not exist', "INSERT INTO sorting_settings VALUES (1, 'on', 9, 1)"],
    ['a document that is not JSON', "INSERT INTO sorting_versions VALUES (2, 'no', '', 1)"],
  ])('cannot store %s', (_name, statement) => {
    expect(() => installation().db.sqlite.exec(statement)).toThrow('constraint failed')
  })
})

describe('labels in the database', () => {
  const columns =
    'message_id, version_id, label, decided_by, tier, support_probability, worth_reading_probability, low_priority_probability, spam_probability, failure, owner_label, created_at'
  it.each([
    ['a label without who decided', "'spam', NULL, 'hide', NULL, NULL, NULL, NULL, NULL, NULL"],
    ['a tier without a label', "NULL, NULL, 'hide', NULL, NULL, NULL, NULL, 'timeout', NULL"],
    ['Gemini without percentages', "'spam', 'gemini', 'hide', NULL, NULL, NULL, NULL, NULL, NULL"],
    ['Gemini with three percentages', "'spam', 'gemini', 'hide', 0, 0, 0, NULL, NULL, NULL"],
    ['a rule with percentages', "'spam', 'rule', 'hide', 0, 0, 0, 1, NULL, NULL"],
    ['a percentage above one', "'spam', 'gemini', 'hide', 0, 0, 0, 1.5, NULL, NULL"],
    ['an unknown owner label', "NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'junk'"],
    ['an empty row', 'NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL'],
  ])('refuse %s', (_name, values) => {
    const { db } = installation()
    addInbound(db, 'mail')
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO message_labels (${columns}) VALUES ('mail', 1, ${values}, ${NOW})`,
      ),
    ).toThrow('CHECK constraint failed')
  })

  it('disappear with their message', () => {
    const { db } = installation()
    addInbound(db, 'mail')
    addOwnerLabel(db, 'mail', 'support')
    db.sqlite.exec("DELETE FROM messages WHERE id = 'mail'")
    expect(labelRows(db)).toEqual([])
  })
})

describe('storing a sorted message', () => {
  it.each([
    ['low_priority', { lowPriorityAt: NOW }, 'low_priority'],
    ['spam', { spamAt: NOW, spamReason: 'sorting' }, 'spam'],
  ] as const)(
    'keeps hidden %s mail out of the Inbox and leaves an archived conversation archived',
    async (label, hidden, folder) => {
      const { db, inbox } = installation()
      db.sqlite.exec(`UPDATE threads SET archived_at = ${NOW}`)
      await project(db, 'new', hidden, answered(label, 'hide', { [label]: 1 }))

      const detail = await inbox.getThreadDetail('thread')
      expect(detail?.messages).toMatchObject([
        {
          id: 'new',
          inbox: false,
          label: { decidedBy: 'gemini', value: label, versionId: 1 },
          lowPriorityAt: null,
          spamAt: null,
          ...hidden,
        },
      ])
      expect(detail?.thread).toMatchObject({
        archivedAt: NOW,
        hasInbox: false,
        hasLowPriority: folder === 'low_priority',
        hasSpam: folder === 'spam',
        unreadCount: 1,
      })
      expect(await folders(inbox)).toEqual(folder === 'spam' ? ['spam'] : ['all', 'low_priority'])
      expect((await inbox.listMailboxes())[0]).toMatchObject({ inboxCount: 0, unreadCount: 0 })
    },
  )

  it('stores a failed call without a label', async () => {
    const { db, inbox } = installation()
    await project(
      db,
      'new',
      {},
      { durationMs: 3_000, failure: 'timeout', kind: 'failed', versionId: 1 },
    )
    expect(labelRows(db)).toMatchObject([
      { duration_ms: 3_000, failure: 'timeout', label: null, version_id: 1 },
    ])
    const detail = await inbox.getThreadDetail('thread')
    expect(detail?.messages[0]).toMatchObject({ inbox: true, label: null })
  })
})

describe('conversations the owner has written in', () => {
  it('looks for an outbound message first, then for the label that counts', async () => {
    const { db, sorting } = installation()
    addInbound(db, 'asked')
    addOwnerLabel(db, 'asked', 'support')
    const conversation = () => sorting.conversation('inbox', 'thread')
    expect(await conversation()).toEqual({ hasSupport: false, ownerHasWritten: false })
    insertOutboundMessage(db.sqlite, 'reply', 'inbox', 'thread')
    expect(await conversation()).toEqual({ hasSupport: true, ownerHasWritten: true })
    db.sqlite.exec(
      "UPDATE message_labels SET version_id = 1, label = 'support', decided_by = 'rule', tier = 'show', owner_label = 'worth_reading'",
    )
    expect(await conversation()).toEqual({ hasSupport: false, ownerHasWritten: true })
    db.sqlite.exec('UPDATE message_labels SET owner_label = NULL')
    expect(await conversation()).toEqual({ hasSupport: true, ownerHasWritten: true })
    expect(await sorting.conversation('sales', 'thread')).toEqual({
      hasSupport: false,
      ownerHasWritten: false,
    })
  })
})

describe('corrections by the owner', () => {
  const ownerLabels = (db: TestD1Database) =>
    Object.fromEntries(
      labelRows(db).map(({ message_id, owner_label }) => [message_id, owner_label]),
    )

  it('remembers Spam on inbound mail only and leaves the automatic label alone', async () => {
    const { db, inbox } = installation()
    await project(db, 'sorted', {}, answered('support', 'show', { support: 0.9 }))
    addInbound(db, 'never_sorted')
    insertOutboundMessage(db.sqlite, 'reply', 'inbox', 'thread')

    expect(await inbox.patchMessageState('thread', { location: 'spam' }, NOW + 1, 'owner')).toBe(
      true,
    )

    expect(ownerLabels(db)).toEqual({ never_sorted: 'spam', sorted: 'spam' })
    const labels = (await inbox.getThreadDetail('thread'))?.messages.map(({ id, label }) => [
      id,
      label,
    ])
    expect(Object.fromEntries(labels!)).toEqual({
      never_sorted: { decidedBy: 'owner', probabilities: null, value: 'spam', versionId: null },
      reply: null,
      sorted: {
        decidedBy: 'owner',
        probabilities: { support: 0.9, worth_reading: 0, low_priority: 0, spam: 0 },
        value: 'spam',
        versionId: 1,
      },
    })
    expect(labelRows(db).find((row) => row['message_id'] === 'sorted')).toMatchObject({
      label: 'support',
      tier: 'show',
    })
  })

  it.each([
    ['the automatic label when it was wanted', answered('support', 'show'), 'support'],
    [
      'the likelier wanted label of junk',
      answered('spam', 'hide', { spam: 0.92, support: 0.05, worth_reading: 0.03 }),
      'support',
    ],
    [
      'Worth reading when that was likelier',
      answered('low_priority', 'hide', { low_priority: 0.95, support: 0.01, worth_reading: 0.04 }),
      'worth_reading',
    ],
    [
      'Worth reading without percentages',
      { decidedBy: 'rule', kind: 'settled', label: 'spam', tier: 'hide', versionId: 1 } as const,
      'worth_reading',
    ],
    [
      'Worth reading after a failed call',
      { durationMs: 1, failure: 'timeout', kind: 'failed', versionId: 1 } as const,
      'worth_reading',
    ],
    ['Worth reading for mail that was never sorted', undefined, 'worth_reading'],
  ])('turns Not spam and Move to Inbox into %s', async (_name, result, expected) => {
    for (const location of ['not_spam', 'inbox'] as const) {
      const { db, inbox } = installation()
      await project(db, 'mail', { spamAt: NOW, spamReason: 'sorting' }, result)
      await inbox.patchMessageState('thread', { location }, NOW + 1, 'owner')
      expect(ownerLabels(db), location).toEqual({ mail: expected })
      expect((await inbox.getThreadDetail('thread'))?.messages[0]).toMatchObject({
        inbox: true,
        spamAt: null,
        spamReason: null,
      })
    }
  })

  it('returns a Support email to Support when a Spam move is undone', async () => {
    const { db, inbox } = installation()
    await project(db, 'mail', {}, answered('support', 'show', { support: 0.9 }))
    await inbox.patchMessageState('thread', { location: 'spam' }, NOW + 1, 'owner')
    await inbox.patchMessageState('thread', { location: 'not_spam' }, NOW + 2, 'owner')
    expect(ownerLabels(db)).toEqual({ mail: 'support' })
  })

  it('labels only the hidden email of a conversation, or only the selected one', async () => {
    const { db, inbox } = installation()
    await project(db, 'visible', {}, answered('support', 'show', { support: 0.9 }))
    for (const id of ['hidden_1', 'hidden_2']) {
      await project(db, id, { lowPriorityAt: NOW }, answered('low_priority', 'hide'))
    }
    await inbox.patchMessageState(
      'thread',
      { location: 'inbox', messageIds: ['hidden_1', 'visible'] },
      NOW + 1,
      'owner',
    )
    expect(ownerLabels(db)).toEqual({ hidden_1: 'worth_reading', hidden_2: null, visible: null })
    await inbox.setThreadArchived('thread', null, NOW + 2, 'owner')
    expect(ownerLabels(db)).toEqual({
      hidden_1: 'worth_reading',
      hidden_2: 'worth_reading',
      visible: null,
    })
    expect((await inbox.listMailboxes())[0]).toMatchObject({ inboxCount: 1, unreadCount: 3 })
  })

  it('moves mail for an agent without writing an owner label', async () => {
    const { db, inbox } = installation()
    await project(db, 'mail', { lowPriorityAt: NOW }, answered('low_priority', 'hide'))
    for (const location of ['spam', 'not_spam', 'inbox'] as const) {
      await inbox.patchMessageState('thread', { location }, NOW + 1)
      expect(ownerLabels(db), location).toEqual({ mail: null })
    }
    expect(await folders(inbox)).toEqual(['all', 'inbox'])
  })

  it('writes nothing for mail that the caller cannot reach', async () => {
    const { db } = installation()
    addInbound(db, 'mail')
    for (const actor of [{ userId: 'stranger' }, { mailboxIds: ['sales'], userId: 'owner' }]) {
      const repository = new MailboxScopedRepository(db.asD1(), actor)
      expect(
        await repository.patchMessageState('thread', { location: 'spam' }, NOW + 1, 'owner'),
      ).toBe(false)
    }
    expect(labelRows(db)).toEqual([])
  })

  it('returns a Low priority email from Trash to Low priority, and archives it out of there', async () => {
    const { db, inbox } = installation()
    await project(db, 'mail', { lowPriorityAt: NOW }, answered('low_priority', 'hide'))
    const move = async (location: 'archive' | 'restore' | 'trash') => {
      await inbox.patchMessageState('thread', { location }, NOW + 1, 'owner')
      return folders(inbox)
    }
    expect(await move('trash')).toEqual(['trash'])
    expect(await move('restore')).toEqual(['all', 'low_priority'])
    expect(await move('archive')).toEqual(['all', 'archive'])
    expect(ownerLabels(db)).toEqual({ mail: null })
  })
})

it('shows mail that an older Worker moved to the Inbox in the Inbox only', async () => {
  const { db, inbox } = installation()
  await project(db, 'mail', { lowPriorityAt: NOW }, answered('low_priority', 'hide'))
  db.sqlite.exec('UPDATE messages SET inbox = 1')
  expect(await folders(inbox)).toEqual(['all', 'inbox'])
})

describe('a blocking rule that arrives before the forward', () => {
  it('turns the label into Spam by rule, and only while the forward is pending', async () => {
    const { db, sorting } = installation()
    await project(db, 'mail', { forwardState: 'pending' }, answered('support', 'show'))
    await sorting.markPendingForwardAsSpam('mail', 'blacklist_sender', NOW + 1)
    const stored = () => [
      db.sqlite.prepare('SELECT spam_reason, inbox, forward_state FROM messages').get(),
      labelRows(db)[0],
    ]
    expect(stored()).toMatchObject([
      { forward_state: 'not_applicable', inbox: 0, spam_reason: 'blacklist_sender' },
      { decided_by: 'rule', label: 'spam', spam_probability: null, tier: 'hide' },
    ])
    const before = stored()
    await sorting.markPendingForwardAsSpam('mail', 'blacklist_domain', NOW + 2)
    expect(stored()).toEqual(before)
  })
})

describe('each statement that changes a label, on each kind of stored row', () => {
  const automatic = answered('spam', 'hide', { spam: 0.9, support: 0.07, worth_reading: 0.03 })
  const failed: SortingResult = {
    durationMs: 3_000,
    failure: 'timeout',
    kind: 'failed',
    versionId: 1,
  }
  const bySpamRule = ['spam', 'rule', 'hide', 1]
  const unlabelled = [null, null, null]
  const kinds = {
    'no row': { sorting: undefined, owner: null, stored: null, late: null, back: 'worth_reading' },
    'an automatic label': {
      sorting: automatic,
      owner: null,
      stored: ['spam', 'gemini', 'hide', 1, null],
      late: [...bySpamRule, null],
      back: 'support',
    },
    'a failure only': {
      sorting: failed,
      owner: null,
      stored: [...unlabelled, 1, 'timeout'],
      late: [...bySpamRule, 'timeout'],
      back: 'worth_reading',
    },
    'an owner label only': {
      sorting: undefined,
      owner: 'spam',
      stored: [...unlabelled, null, null],
      late: [...unlabelled, null, null],
      back: 'worth_reading',
    },
    'an automatic and an owner label': {
      sorting: automatic,
      owner: 'spam',
      stored: ['spam', 'gemini', 'hide', 1, null],
      late: [...bySpamRule, null],
      back: 'support',
    },
    'a failure and an owner label': {
      sorting: failed,
      owner: 'spam',
      stored: [...unlabelled, 1, 'timeout'],
      late: [...bySpamRule, 'timeout'],
      back: 'worth_reading',
    },
  } as const

  async function stored(kind: keyof typeof kinds) {
    const { owner, sorting: result } = kinds[kind]
    const setup = installation()
    const hidden = { forwardState: 'pending', spamAt: NOW, spamReason: 'manual' } as const
    await project(setup.db, 'mail', hidden, result)
    if (owner !== null) {
      await setup.inbox.patchMessageState('thread', { location: 'spam' }, NOW, 'owner')
    }
    const row = () => {
      const [label] = labelRows(setup.db)
      if (label === undefined) return null
      const { decided_by, failure, label: value, owner_label, tier, version_id } = label
      return { automatic: [value, decided_by, tier, version_id, failure], owner: owner_label }
    }
    return { ...setup, row }
  }

  describe.each(Object.keys(kinds) as (keyof typeof kinds)[])('%s', (kind) => {
    const { back, late, owner, stored: before } = kinds[kind]
    const automaticPart = before ?? [...unlabelled, null, null]

    it('is stored as expected', async () => {
      const { row } = await stored(kind)
      expect(row()).toEqual(before === null ? null : { automatic: before, owner })
    })

    it('is left alone when the same message is stored again', async () => {
      const { db, row } = await stored(kind)
      const unchanged = row()
      await expect(project(db, 'mail', {}, automatic)).rejects.toThrow(
        'UNIQUE constraint failed: messages.',
      )
      expect(row()).toEqual(unchanged)
    })

    it('survives a blocking rule that arrives before the forward', async () => {
      const { db, row, sorting } = await stored(kind)
      await sorting.markPendingForwardAsSpam('mail', 'blacklist_sender', NOW + 1)
      expect(row()).toEqual(late === null ? null : { automatic: late, owner })
      expect(
        db.sqlite.prepare('SELECT spam_reason, inbox, forward_state FROM messages').get(),
      ).toEqual({ forward_state: 'not_applicable', inbox: 0, spam_reason: 'blacklist_sender' })
    })

    it('takes Spam by the owner', async () => {
      const { inbox, row } = await stored(kind)
      await inbox.patchMessageState('thread', { location: 'spam' }, NOW + 1, 'owner')
      expect(row()).toEqual({ automatic: automaticPart, owner: 'spam' })
    })

    it.each(['not_spam', 'inbox'] as const)('takes %s by the owner', async (location) => {
      const { inbox, row } = await stored(kind)
      await inbox.patchMessageState('thread', { location }, NOW + 1, 'owner')
      expect(row()).toEqual({ automatic: automaticPart, owner: back })
    })
  })
})

describe('check queue', () => {
  const HOUR = 60 * 60 * 1_000
  const DAY = 24 * HOUR
  const MONDAY = Date.UTC(2026, 7, 3)
  const STORING_MS = 3_500
  const NEXT_MONDAY = MONDAY + 7 * DAY
  const tail = (value: number) => `01996f7a-7bcd-7000-8000-${value.toString(16).padStart(12, '0')}`

  function queue() {
    const setup = installation()
    const add = (
      id: string,
      receivedAt: number,
      tier: 'check' | 'hide' | 'show',
      options: { decidedBy?: 'gemini' | 'rule'; mailbox?: 'inbox' | 'sales' } = {},
    ) => {
      const mailbox = options.mailbox ?? 'inbox'
      insertInboundMessage(
        setup.db.sqlite,
        id,
        mailbox,
        mailbox === 'inbox' ? 'thread' : 'thread_sales',
        receivedAt,
      )
      const percentage = options.decidedBy === 'rule' ? null : 0.25
      setup.db.sqlite
        .prepare(`INSERT INTO message_labels (message_id, version_id, label, decided_by, tier,
            support_probability, worth_reading_probability, low_priority_probability,
            spam_probability, created_at) VALUES (?, 1, 'spam', ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          options.decidedBy ?? 'gemini',
          tier,
          percentage,
          percentage,
          percentage,
          percentage,
          receivedAt,
        )
    }
    const list = async (
      since: number,
      now: number,
      options: { limit?: number; mailboxIds?: string[] } = {},
    ) => {
      const repository = new MailboxScopedRepository(setup.db.asD1(), {
        mailboxIds: options.mailboxIds,
        userId: 'owner',
      })
      const items: Awaited<ReturnType<typeof repository.listSortingQueue>>['items'] = []
      let cursor: string | null = null
      do {
        const page = await repository.listSortingQueue({
          limit: options.limit ?? 50,
          now,
          since,
          ...(cursor === null ? {} : { cursor }),
        })
        items.push(...page.items)
        cursor = page.nextCursor
      } while (cursor !== null)
      return items
    }
    return { ...setup, add, list }
  }
  const ids = (items: { messageId: string }[]) => items.map(({ messageId }) => messageId)

  it('returns unsure mail from the start date on, oldest first, and leaves the rest out', async () => {
    const { add, list } = queue()
    add(tail(5), MONDAY - 60_001, 'check')
    add(tail(4), MONDAY + HOUR, 'check')
    add(tail(9), MONDAY, 'check')
    add(tail(3), MONDAY, 'show')
    add(tail(2), MONDAY, 'hide', { decidedBy: 'rule' })
    const items = await list(MONDAY, MONDAY + DAY)
    expect(ids(items)).toEqual([tail(9), tail(4)])
    expect(items[0]).toEqual({
      from: { address: 'sender@example.test', displayName: 'Synthetic Sender' },
      label: {
        decidedBy: 'gemini',
        probabilities: { support: 0.25, worth_reading: 0.25, low_priority: 0.25, spam: 0.25 },
        value: 'spam',
        versionId: 1,
      },
      mailboxId: 'inbox',
      messageId: tail(9),
      reason: 'unsure',
      receivedAt: MONDAY,
      subject: 'Synthetic subject',
      threadId: 'thread',
    })
  })

  it('samples the same 10 hidden emails of a finished week for every start date in it', async () => {
    const { add, list } = queue()
    const order = [7, 3, 11, 1, 9, 5, 12, 2, 10, 4, 8, 6]
    order.forEach((value, index) => add(tail(value), MONDAY + index * HOUR, 'hide'))
    add('by_rule', MONDAY, 'hide', { decidedBy: 'rule' })
    const expected = order.filter((value) => value <= 10).map(tail)

    expect(await list(MONDAY, NEXT_MONDAY - 1)).toEqual([])
    expect(await list(MONDAY, NEXT_MONDAY + 59_999)).toEqual([])
    for (const since of [MONDAY - 30 * DAY, MONDAY, MONDAY + 3 * DAY, NEXT_MONDAY + 59_999]) {
      for (const now of [NEXT_MONDAY + 60_000, NEXT_MONDAY + 40 * DAY]) {
        const items = await list(since, now)
        expect(ids(items)).toEqual(expected)
        expect(new Set(items.map(({ reason }) => reason))).toEqual(new Set(['sample']))
      }
    }
    expect(await list(NEXT_MONDAY + 60_000, NEXT_MONDAY + 40 * DAY)).toEqual([])
  })

  it.each([
    ['at 00:00:00.000', 0],
    ['at 00:00:30', 30_000],
    ['at 00:00:59.999', 59_999],
    ['at 00:01:00.000', 60_000],
    ['on a Wednesday', 2 * DAY + 9 * HOUR],
  ])('gives a weekly caller %s every unsure email and every sample once', async (_name, offset) => {
    const { add, list } = queue()
    const calls = [0, 1, 2, 3, 4, 5].map((week) => MONDAY + week * 7 * DAY + offset)
    const mail: { at: number; id: string; tier: 'check' | 'hide' }[] = []
    for (let week = 0; week < 4; week += 1) {
      const start = MONDAY + week * 7 * DAY
      for (const [at, tier] of [
        [start, 'hide'],
        [start + 3 * DAY, 'hide'],
        [start + 7 * DAY - 1, 'hide'],
        [start + 3 * DAY, 'check'],
        ...[-60_001, -60_000, -59_999, -2_000, -1, 0, 1].map(
          (distance) => [calls[week + 1]! + distance, 'check'] as const,
        ),
      ] as const) {
        mail.push({ at, id: tail(mail.length + 1), tier })
      }
    }
    const received: string[] = []
    const stored = new Set<string>()
    for (let call = 1; call < calls.length; call += 1) {
      for (const { at, id, tier } of mail) {
        if (stored.has(id) || at + STORING_MS > calls[call]!) continue
        add(id, at, tier)
        stored.add(id)
      }
      received.push(...ids(await list(calls[call - 1]!, calls[call]!)))
    }
    expect(received.sort()).toEqual(mail.map(({ id }) => id).sort())
  })

  it('gives an unsure email that is stored just after a call to the next call', async () => {
    const { add, list } = queue()
    const call = MONDAY + DAY
    add(tail(1), call - 61_000, 'check')
    expect(ids(await list(MONDAY, call))).toEqual([tail(1)])
    add(tail(2), call - 2_000, 'check')
    expect(ids(await list(call, call + 7 * DAY))).toEqual([tail(2)])
  })

  it('returns all hidden emails of a quiet week, and up to 10 for each week', async () => {
    const { add, list } = queue()
    add(tail(1), MONDAY, 'hide')
    add(tail(2), NEXT_MONDAY - 1, 'hide')
    for (let value = 10; value < 25; value += 1) add(tail(value), NEXT_MONDAY, 'hide')
    expect(ids(await list(MONDAY, NEXT_MONDAY + 8 * DAY))).toEqual(
      [1, 2, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map(tail),
    )
  })

  it('keeps an email that the owner moved', async () => {
    const { add, db, inbox, list } = queue()
    add('unsure', MONDAY, 'check')
    add(tail(1), MONDAY, 'hide')
    db.sqlite.exec(`UPDATE messages SET low_priority_at = ${NOW}, inbox = 0`)
    await inbox.patchMessageState('thread', { location: 'inbox' }, NOW + 1, 'owner')
    await inbox.patchMessageState('thread', { location: 'trash' }, NOW + 2, 'owner')
    expect(
      (await list(MONDAY, NEXT_MONDAY + DAY)).map(({ label, messageId }) => [
        messageId,
        label.decidedBy,
      ]),
    ).toEqual([
      [tail(1), 'owner'],
      ['unsure', 'owner'],
    ])
  })

  it('samples only from inboxes that the caller may read', async () => {
    const { add, list } = queue()
    for (let value = 1; value <= 12; value += 1) add(tail(value), MONDAY, 'hide')
    add(tail(20), MONDAY, 'hide', { mailbox: 'sales' })
    add('unsure_inbox', MONDAY, 'check')
    add('unsure_sales', MONDAY, 'check', { mailbox: 'sales' })
    const now = NEXT_MONDAY + DAY
    expect(ids(await list(MONDAY, now, { mailboxIds: ['sales'] }))).toEqual([
      tail(20),
      'unsure_sales',
    ])
    expect(await list(MONDAY, now, { mailboxIds: [] })).toEqual([])
    expect(ids(await list(MONDAY, now))).toHaveLength(12)
  })

  it('pages across equal times without a gap or a repeat', async () => {
    const { add, list } = queue()
    for (let value = 1; value <= 14; value += 1) add(tail(value), MONDAY, 'hide')
    for (let value = 30; value <= 36; value += 1) add(tail(value), MONDAY, 'check')
    const now = NEXT_MONDAY + DAY
    const whole = ids(await list(MONDAY, now))
    expect(whole).toHaveLength(17)
    for (const limit of [1, 2, 5]) {
      expect(ids(await list(MONDAY, now, { limit }))).toEqual(whole)
    }
  })
})

function installation() {
  const db = new TestD1Database()
  databases.push(db)
  insertUser(db.sqlite, 'owner', 'owner@example.test')
  insertUser(db.sqlite, 'stranger', 'stranger@example.test')
  insertMailbox(db.sqlite, 'inbox', 'inbox@example.test')
  insertMailbox(db.sqlite, 'sales', 'sales@example.test')
  insertMember(db.sqlite, 'inbox', 'owner')
  insertMember(db.sqlite, 'sales', 'owner')
  insertThread(db.sqlite, 'thread', 'inbox')
  insertThread(db.sqlite, 'thread_sales', 'sales')
  db.sqlite.prepare("INSERT INTO sorting_versions VALUES (1, '{}', 'first', ?)").run(NOW)
  return {
    db,
    inbox: new MailboxScopedRepository(db.asD1(), { userId: 'owner' }),
    sorting: new SortingRepository(db.asD1()),
  }
}

function addInbound(db: TestD1Database, id: string): void {
  insertInboundMessage(db.sqlite, id, 'inbox', 'thread')
}

function addOwnerLabel(db: TestD1Database, id: string, label: SortingLabel): void {
  db.sqlite
    .prepare('INSERT INTO message_labels (message_id, owner_label, created_at) VALUES (?, ?, ?)')
    .run(id, label, NOW)
}

function labelRows(db: TestD1Database) {
  return db.sqlite.prepare('SELECT * FROM message_labels ORDER BY message_id').all()
}

async function folders(inbox: MailboxScopedRepository) {
  const names = ['all', 'archive', 'inbox', 'low_priority', 'spam', 'trash'] as const
  const found: string[] = []
  for (const folder of names) {
    if ((await inbox.listThreads({ folder })).items.length > 0) found.push(folder)
  }
  return found
}

async function project(
  db: TestD1Database,
  id: string,
  change: {
    forwardState?: 'pending'
    lowPriorityAt?: number
    spamAt?: number
    spamReason?: string
  },
  sorting: SortingResult | undefined,
): Promise<void> {
  await new MailProjectionRepository(db.asD1()).insertInboundProjection({
    projection: {
      attachments: [],
      message: {
        createdAt: NOW,
        direction: 'inbound',
        forwardAttemptedAt: null,
        forwardState: 'not_applicable',
        fromAddress: 'sender@example.test',
        fromName: null,
        htmlBody: null,
        htmlPolicy: 'none',
        id,
        inReplyTo: null,
        ingestDigest: id.replaceAll(/[^0-9a-f]/gu, 'a').padEnd(64, 'b'),
        internetMessageId: `<${id}@example.test>`,
        mailboxId: 'inbox',
        preview: 'Preview',
        providerErrorCode: null,
        providerMessageId: null,
        rawR2Key: `raw/${id}`,
        rawSha256: 'c'.repeat(64),
        rawSize: 1,
        readAt: null,
        receivedAt: NOW,
        sendAttemptedAt: null,
        sendState: 'not_applicable',
        sentAt: NOW,
        subject: 'Subject',
        textBody: 'Body',
        threadId: 'thread',
        updatedAt: NOW,
        ...change,
      },
      recipients: [],
      references: [],
    },
    sorting,
  })
}
