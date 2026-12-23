import { afterEach, describe, expect, it } from 'vitest'

import { MailboxScopedRepository, type ThreadFolder } from '../src/repositories/scoped-inbox'
import { SpamRuleRepository } from '../src/repositories/spam-rules'
import {
  insertInboundMessage,
  insertMailbox,
  insertMember,
  insertOutboundMessage,
  insertThread,
  insertUser,
  NOW,
} from './support/fixtures'
import { TestD1Database } from './support/d1'

type MessageState =
  | 'archived'
  | 'low'
  | 'low trash'
  | 'read'
  | 'sent'
  | 'spam'
  | 'starred'
  | 'trash'
  | 'unread'

/** Conversations per mailbox, each `[last message time, states of its messages]`. */
const MAIL: Record<string, [number, MessageState[]][]> = {
  blocked: [[5, ['unread']]],
  empty: [],
  hidden: [
    [4, ['unread', 'sent']],
    [4, ['trash']],
  ],
  stranger: [[9, ['unread', 'starred', 'sent']]],
  support: [
    [1, ['unread']],
    [3, ['read', 'sent']],
    [3, ['archived']],
    [3, ['archived', 'unread', 'unread']],
    [3, ['spam']],
    [3, ['trash', 'read']],
    [2, ['spam', 'trash']],
    [2, ['starred']],
    [7, ['sent']],
    [6, []],
    [2, ['low']],
    [2, ['low', 'unread']],
    [2, ['low', 'archived']],
    [2, ['low', 'spam']],
    [2, ['low trash']],
  ],
}
const NORMAL = (state: MessageState) => !['low trash', 'spam', 'trash'].includes(state)
const FOLDERS: Record<ThreadFolder, (states: MessageState[]) => boolean> = {
  all: (states) => states.some(NORMAL),
  archive: (states) =>
    states.some((state) => state === 'archived' || state === 'sent') &&
    !states.some((state) => ['read', 'starred', 'unread'].includes(state)),
  inbox: (states) => states.some((state) => ['read', 'starred', 'unread'].includes(state)),
  low_priority: (states) => states.includes('low'),
  sent: (states) => states.includes('sent'),
  spam: (states) => states.includes('spam'),
  starred: (states) => states.includes('starred'),
  trash: (states) => states.includes('trash') || states.includes('low trash'),
}
const COLUMNS: Record<MessageState, string> = {
  archived: `inbox = 0, read_at = ${NOW}`,
  low: `inbox = 0, low_priority_at = ${NOW}`,
  'low trash': `inbox = 0, low_priority_at = ${NOW}, trashed_at = ${NOW}, read_at = ${NOW}`,
  read: `read_at = ${NOW}`,
  sent: 'inbox = 0',
  spam: `spam_at = ${NOW}, spam_reason = 'manual'`,
  starred: `starred_at = ${NOW}, read_at = ${NOW}`,
  trash: `trashed_at = ${NOW}`,
  unread: 'inbox = 1',
}
const UNREAD: readonly MessageState[] = ['low', 'unread']
const OWNED = ['blocked', 'empty', 'hidden', 'support']
const VISIBLE = { all: OWNED, support: ['support'] }

const databases: TestD1Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

describe('inbox listing results', () => {
  it.each(['all', 'support'] as const)(
    'counts each folder and unread message for the %s token',
    async (scope) => {
      const inbox = actor(await seed(), scope)
      const summaries = await inbox.listMailboxes()
      expect(await inbox.listMailboxAccess()).toEqual(
        summaries.map(({ address, id, role }) => ({ address, id, role })),
      )
      const count = (mailbox: string, folder: ThreadFolder) =>
        MAIL[mailbox]!.filter(([, states]) => FOLDERS[folder](states)).length
      expect(
        summaries.map(({ createdAt: _created, updatedAt: _updated, ...summary }) => summary),
      ).toEqual(
        VISIBLE[scope].map((mailbox) => ({
          activeCount: count(mailbox, 'all'),
          address: `${mailbox}@example.test`,
          archiveCount: count(mailbox, 'archive'),
          blocked: mailbox === 'blocked',
          forwardHtml: true,
          forwardSent: true,
          forwardTo: null,
          id: mailbox,
          inboxCount: count(mailbox, 'inbox'),
          lowPriorityCount: count(mailbox, 'low_priority'),
          renderHtml: false,
          role: 'owner',
          senderAlias: null,
          sentCount: count(mailbox, 'sent'),
          spamCount: count(mailbox, 'spam'),
          starredCount: count(mailbox, 'starred'),
          trashCount: count(mailbox, 'trash'),
          unreadCount: MAIL[mailbox]!.flatMap(([, states]) => states).filter(
            (state) => state === 'unread',
          ).length,
          whitelisted: mailbox !== 'hidden',
        })),
      )
    },
  )

  it.each(
    (['all', 'support'] as const).flatMap((scope) =>
      ['blocked', 'empty', 'hidden', 'other', 'stranger', 'support', undefined].map(
        (mailboxId) => ({
          mailboxId,
          scope,
        }),
      ),
    ),
  )('pages through $mailboxId for the $scope token in date and ID order', async (view) => {
    const inbox = actor(await seed(), view.scope)
    const mailboxes = VISIBLE[view.scope].filter((mailbox) =>
      view.mailboxId === 'other'
        ? mailbox === 'blocked' || mailbox === 'hidden'
        : view.mailboxId === undefined || mailbox === view.mailboxId,
    )
    for (const folder of Object.keys(FOLDERS) as ThreadFolder[]) {
      for (const unreadOnly of [false, true]) {
        const expected = mailboxes
          .flatMap((mailbox) =>
            MAIL[mailbox]!.map(([at, states], index) => ({
              at,
              id: threadId(mailbox, index),
              states,
            })),
          )
          .filter(({ states }) => FOLDERS[folder](states))
          .filter(({ states }) => !unreadOnly || states.some((state) => UNREAD.includes(state)))
          .sort((left, right) => right.at - left.at || (left.id < right.id ? 1 : -1))
          .map(({ id }) => id)
        for (const limit of [1, 2, 50]) {
          expect(await walk(inbox, { folder, limit, unreadOnly, ...mailboxOf(view) })).toEqual(
            expected,
          )
        }
      }
    }
  })
})

function mailboxOf({ mailboxId }: { mailboxId: string | undefined }) {
  return mailboxId === undefined ? {} : { mailboxId }
}

function threadId(mailbox: string, index: number): string {
  return `${mailbox}_${index}`
}

function actor(database: TestD1Database, scope: keyof typeof VISIBLE): MailboxScopedRepository {
  return new MailboxScopedRepository(database.asD1(), {
    mailboxIds: scope === 'all' ? null : VISIBLE[scope],
    userId: 'owner',
  })
}

async function walk(
  inbox: MailboxScopedRepository,
  input: { folder: ThreadFolder; limit: number; mailboxId?: string; unreadOnly: boolean },
): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | null | undefined
  while (cursor !== null) {
    const page = await inbox.listThreads(cursor === undefined ? input : { ...input, cursor })
    ids.push(...page.items.map(({ id }) => id))
    cursor = page.nextCursor
  }
  return ids
}

async function seed(): Promise<TestD1Database> {
  const database = new TestD1Database()
  databases.push(database)
  insertUser(database.sqlite, 'owner', 'owner@example.test')
  insertUser(database.sqlite, 'stranger', 'stranger@example.test')
  let number = 0
  for (const [mailbox, conversations] of Object.entries(MAIL)) {
    insertMailbox(database.sqlite, mailbox, `${mailbox}@example.test`)
    insertMember(database.sqlite, mailbox, mailbox === 'stranger' ? 'stranger' : 'owner')
    database.sqlite
      .prepare('UPDATE mailboxes SET whitelisted = ? WHERE id = ?')
      .run(mailbox === 'hidden' ? 0 : 1, mailbox)
    for (const [index, [at, states]] of conversations.entries()) {
      const thread = threadId(mailbox, index)
      insertThread(database.sqlite, thread, mailbox, NOW + at)
      for (const state of states) {
        const message = String((number += 1)).padStart(4, '0')
        const insert = state === 'sent' ? insertOutboundMessage : insertInboundMessage
        insert(database.sqlite, message, mailbox, thread, NOW + at)
        database.sqlite.prepare(`UPDATE messages SET ${COLUMNS[state]} WHERE id = ?`).run(message)
      }
      const unread = states.filter((state) => UNREAD.includes(state)).length
      database.sqlite
        .prepare('UPDATE threads SET message_count = ?, unread_count = ? WHERE id = ?')
        .run(states.length, unread, thread)
    }
  }
  await new SpamRuleRepository(database.asD1(), 'owner').add({
    createdAt: NOW,
    id: 'rule',
    kind: 'recipient',
    value: 'blocked@example.test',
  })
  return database
}
