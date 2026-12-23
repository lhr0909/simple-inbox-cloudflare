import { afterEach, describe, expect, it } from 'vitest'

import { AuthRepository } from '../src/repositories/auth-repository'
import { MailboxScopedRepository, type ThreadFolder } from '../src/repositories/scoped-inbox'
import { SortingRepository } from '../src/repositories/sorting'
import { MIGRATIONS, TestD1Database } from './support/d1'
import {
  insertInboundMessage,
  insertMailbox,
  insertMember,
  insertOutboundMessage,
  insertThread,
  insertUser,
  NOW,
} from './support/fixtures'

const UPGRADE = '0011_mail_sorting.sql'
const TOKENS = { all: 'a'.repeat(64), revoked: 'b'.repeat(64), selected: 'c'.repeat(64) }
const STATES = {
  archived: 'inbox = 0',
  read: `read_at = ${NOW}`,
  spam: `spam_at = ${NOW}, spam_reason = 'manual'`,
  blocked: `spam_at = ${NOW}, spam_reason = 'blacklist_domain', inbox = 0`,
  starred: `starred_at = ${NOW}`,
  trashed: `trashed_at = ${NOW}`,
  unread: 'inbox = 1',
} as const
const NEW_TABLES = { message_labels: [], sorting_settings: [], sorting_versions: [] }

const databases: TestD1Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

describe('0011 on an installation that already has tokens and mail', () => {
  it('rebuilds no table and only adds an empty column and three empty tables', () => {
    const db = installationBeforeUpgrade()
    const before = allRows(db)
    const objects = schema(db)
    expect(before['messages']).toHaveLength(Object.keys(STATES).length + 1)

    db.migrate([UPGRADE])

    const { sqlite_sequence: sequence, ...after } = allRows(db)
    expect(sequence).toEqual([])
    expect(after).toEqual({
      ...before,
      ...NEW_TABLES,
      messages: before['messages']?.map((row) => ({ ...row, low_priority_at: null })),
    })
    const changed = Object.entries(schema(db)).filter(([name, sql]) => objects[name] !== sql)
    expect(changed.map(([name]) => name).sort()).toEqual([
      'message_labels',
      'message_labels_queue_idx',
      'messages',
      'sorting_settings',
      'sorting_versions',
      'sqlite_autoindex_message_labels_1',
      'sqlite_sequence',
    ])
    expect(schema(db)['messages']).toBe(
      objects['messages']?.replace(
        '`spam_reason` text,',
        '`spam_reason` text, `low_priority_at` integer,',
      ),
    )
    expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('answers as before, with an empty Low priority folder and no labels', async () => {
    const db = upgradedInstallation()
    const inbox = new MailboxScopedRepository(db.asD1(), { userId: 'owner' })
    expect(await inbox.listMailboxes()).toMatchObject([
      {
        activeCount: 4,
        archiveCount: 1,
        id: 'inbox',
        inboxCount: 3,
        lowPriorityCount: 0,
        sentCount: 1,
        spamCount: 2,
        starredCount: 1,
        trashCount: 1,
        unreadCount: 2,
      },
      { activeCount: 0, id: 'sales' },
    ])
    const inFolder = async (folder: ThreadFolder) =>
      (await inbox.listThreads({ folder })).items.map(({ id }) => id).sort()
    expect({
      all: await inFolder('all'),
      archive: await inFolder('archive'),
      inbox: await inFolder('inbox'),
      low_priority: await inFolder('low_priority'),
      sent: await inFolder('sent'),
      spam: await inFolder('spam'),
      starred: await inFolder('starred'),
      trash: await inFolder('trash'),
    }).toEqual({
      all: ['archived', 'read', 'starred', 'unread'],
      archive: ['archived'],
      inbox: ['read', 'starred', 'unread'],
      low_priority: [],
      sent: ['read'],
      spam: ['blocked', 'spam'],
      starred: ['starred'],
      trash: ['trashed'],
    })
    for (const id of Object.keys(STATES)) {
      const detail = await inbox.getThreadDetail(id)
      expect(detail?.thread.hasLowPriority, id).toBe(false)
      for (const message of detail!.messages) {
        expect(message, id).toMatchObject({ label: null, lowPriorityAt: null })
      }
    }
    expect(await new SortingRepository(db.asD1()).live()).toEqual({ mode: 'off', version: null })
  })

  it('keeps every token and its inboxes', async () => {
    const auth = new AuthRepository(upgradedInstallation().asD1())
    expect(await auth.findApiToken(TOKENS.all, 'read', NOW)).toMatchObject({ mailboxIds: null })
    expect(await auth.findApiToken(TOKENS.selected, 'read', NOW)).toMatchObject({
      mailboxIds: ['sales'],
    })
    expect(await auth.findApiToken(TOKENS.revoked, 'read', NOW)).toBeUndefined()
  })

  it('remembers an owner correction on mail from before the upgrade', async () => {
    const db = upgradedInstallation()
    const inbox = new MailboxScopedRepository(db.asD1(), { userId: 'owner' })
    await inbox.patchMessageState('spam', { location: 'not_spam' }, NOW + 1, 'owner')
    expect((await inbox.getThreadDetail('spam'))?.messages[0]).toMatchObject({
      inbox: true,
      label: { decidedBy: 'owner', value: 'worth_reading', versionId: null },
      spamAt: null,
    })
  })
})

function installationBeforeUpgrade(): TestD1Database {
  const db = new TestD1Database(MIGRATIONS.filter((name) => name < UPGRADE))
  databases.push(db)
  const { sqlite } = db
  insertUser(sqlite, 'owner', 'owner@example.test')
  for (const mailbox of ['inbox', 'sales']) {
    insertMailbox(sqlite, mailbox, `${mailbox}@example.test`)
    insertMember(sqlite, mailbox, 'owner')
  }
  for (const [index, [state, columns]] of Object.entries(STATES).entries()) {
    insertThread(sqlite, state, 'inbox')
    insertInboundMessage(sqlite, `${index}_mail`, 'inbox', state)
    sqlite.prepare(`UPDATE messages SET ${columns} WHERE id = ?`).run(`${index}_mail`)
    sqlite.prepare('UPDATE threads SET message_count = 1 WHERE id = ?').run(state)
  }
  insertOutboundMessage(sqlite, 'reply', 'inbox', 'read')
  sqlite.exec("UPDATE messages SET inbox = 0 WHERE id = 'reply'")
  for (const [id, digest, all, revokedAt] of [
    ['all', TOKENS.all, 1, null],
    ['selected', TOKENS.selected, 0, null],
    ['revoked', TOKENS.revoked, 1, NOW],
  ] as const) {
    sqlite
      .prepare(`INSERT INTO api_tokens (id, user_id, token_digest, name, scopes, all_mailboxes,
          revoked_at, created_at) VALUES (?, 'owner', ?, ?, 1, ?, ?, ?)`)
      .run(id, digest, id, all, revokedAt, NOW)
  }
  sqlite.exec("INSERT INTO api_token_mailboxes VALUES ('selected', 'sales')")
  return db
}

function upgradedInstallation(): TestD1Database {
  const db = installationBeforeUpgrade()
  db.migrate(MIGRATIONS.filter((name) => name >= UPGRADE))
  return db
}

function schema(db: TestD1Database): Record<string, string | null> {
  return Object.fromEntries(
    db.sqlite
      .prepare('SELECT name, sql FROM sqlite_master')
      .all()
      .map((row) => [String(row['name']), row['sql'] as string | null]),
  )
}

function allRows(db: TestD1Database): Record<string, Record<string, unknown>[]> {
  const tables = db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return Object.fromEntries(
    tables.map(({ name }) => [
      String(name),
      db.sqlite.prepare(`SELECT * FROM "${String(name)}"`).all(),
    ]),
  )
}
