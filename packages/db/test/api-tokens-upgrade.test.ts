import type { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import type { ApiTokenScope } from '../src/auth'
import { ApiTokenRepository, type ApiTokenRecord } from '../src/repositories/api-tokens'
import { AuthRepository } from '../src/repositories/auth-repository'
import { MailboxScopedRepository } from '../src/repositories/scoped-inbox'
import { UploadedFileRepository } from '../src/repositories/uploaded-files'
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

const UPGRADE = '0009_scoped_api_tokens.sql'
const UPGRADED_AT = NOW + 1_000
const FULL_DIGEST = '1'.repeat(64)
const READER_DIGEST = '2'.repeat(64)
const SCOPES: readonly ApiTokenScope[] = ['read', 'send', 'settings']

interface OldToken {
  id: string
  digest: string
  scopes: number
  expiresAt: number | null
  revokedAt: number | null
  accepted: readonly ApiTokenScope[]
}

const OLD_TOKENS: readonly OldToken[] = [
  {
    id: 'full',
    digest: FULL_DIGEST,
    scopes: 7,
    expiresAt: null,
    revokedAt: null,
    accepted: ['read', 'send', 'settings'],
  },
  {
    id: 'reader',
    digest: READER_DIGEST,
    scopes: 1,
    expiresAt: UPGRADED_AT + 1_000,
    revokedAt: null,
    accepted: ['read'],
  },
  {
    id: 'sender',
    digest: '3'.repeat(64),
    scopes: 2,
    expiresAt: null,
    revokedAt: null,
    accepted: ['send'],
  },
  {
    id: 'expired',
    digest: '4'.repeat(64),
    scopes: 7,
    expiresAt: UPGRADED_AT - 1,
    revokedAt: null,
    accepted: [],
  },
  {
    id: 'revoked',
    digest: '5'.repeat(64),
    scopes: 7,
    expiresAt: null,
    revokedAt: NOW + 1,
    accepted: [],
  },
]

const ACTIVE_SESSION = 'a'.repeat(64)
const REVOKED_SESSION = 'b'.repeat(64)

const databases: TestD1Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

describe('0009 on an installation that already has tokens, mail, and uploads', () => {
  it('keeps every stored row and only adds the new columns', () => {
    const db = installationBeforeUpgrade()
    const before = allRows(db.sqlite)
    expect(before['api_tokens']).toHaveLength(OLD_TOKENS.length)
    expect(before['uploaded_files']).toHaveLength(3)

    db.migrate([UPGRADE])

    expect(allRows(db.sqlite)).toEqual({
      ...before,
      api_tokens: before['api_tokens']?.map((row) => ({ ...row, all_mailboxes: 1 })),
      uploaded_files: before['uploaded_files']?.map((row) => ({ ...row, api_token_id: null })),
      api_token_mailboxes: [],
    })
    expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each(OLD_TOKENS)('accepts or refuses the $id token as before', async (token) => {
    const { auth } = upgradedInstallation()
    for (const scope of SCOPES) {
      const principal = await auth.findApiToken(token.digest, scope, UPGRADED_AT)
      if (token.accepted.includes(scope)) {
        expect(principal, scope).toEqual({
          email: 'owner@example.test',
          mailboxIds: null,
          scopes: token.scopes,
          tokenId: token.id,
          userId: 'owner',
        })
      } else {
        expect(principal, scope).toBeUndefined()
      }
    }
  })

  it('still expires a token at its old time', async () => {
    const { auth } = upgradedInstallation()
    expect(await auth.findApiToken(READER_DIGEST, 'read', UPGRADED_AT + 999)).toBeDefined()
    expect(await auth.findApiToken(READER_DIGEST, 'read', UPGRADED_AT + 1_000)).toBeUndefined()
  })

  it('lists old tokens to the owner as all-inbox tokens that can be revoked', async () => {
    const { auth, binding } = upgradedInstallation()
    const tokens = new ApiTokenRepository(binding, 'owner')
    const access = (
      token: Pick<ApiTokenRecord, 'id' | 'mailboxIds' | 'expiresAt' | 'revokedAt'>,
    ) => [
      token.id,
      { mailboxIds: token.mailboxIds, expiresAt: token.expiresAt, revokedAt: token.revokedAt },
    ]
    expect(Object.fromEntries((await tokens.list()).map(access))).toEqual(
      Object.fromEntries(OLD_TOKENS.map((token) => access({ ...token, mailboxIds: null }))),
    )
    expect(await tokens.revoke('full', UPGRADED_AT)).toBe(true)
    expect(await auth.findApiToken(FULL_DIGEST, 'read', UPGRADED_AT)).toBeUndefined()
  })

  it.each(OLD_TOKENS.filter((token) => token.accepted.length > 0))(
    "lets the $id token reach exactly the owner's inboxes, also one the owner joins later",
    async (token) => {
      const { auth, binding, db } = upgradedInstallation()
      const actor = await auth.findApiToken(token.digest, token.accepted[0]!, UPGRADED_AT)
      const inbox = new MailboxScopedRepository(binding, actor!)

      expect(await reach(inbox)).toEqual({
        mailboxes: ['inbox', 'sales'],
        messages: ['mail_1', 'mail_2'],
        threads: ['thread_inbox', 'thread_sales'],
      })

      insertMember(db.sqlite, 'private', 'owner')

      expect(await reach(inbox)).toEqual({
        mailboxes: ['inbox', 'private', 'sales'],
        messages: ['mail_1', 'mail_2', 'mail_3'],
        threads: ['thread_inbox', 'thread_private', 'thread_sales'],
      })
    },
  )

  it('keeps the owner signed in and a revoked session signed out', async () => {
    const { auth } = upgradedInstallation()
    expect(await auth.findSession(ACTIVE_SESSION, UPGRADED_AT)).toMatchObject({
      sessionId: 'session_active',
      userId: 'owner',
    })
    expect(await auth.findSession(REVOKED_SESSION, UPGRADED_AT)).toBeUndefined()
  })

  it('leaves old uploads to the web session and to no bearer token', async () => {
    const { binding } = upgradedInstallation()
    const uploads = new UploadedFileRepository(binding)
    for (const id of ['unfinished', 'finished', 'sent']) {
      expect(await uploads.owned(id, 'owner'), id).toMatchObject({ id, apiTokenId: null })
      for (const token of OLD_TOKENS) {
        expect(await uploads.owned(id, 'owner', token.id), `${id} ${token.id}`).toBeNull()
      }
    }
    expect(await uploads.shared('download_sent')).toMatchObject({ id: 'sent' })
    expect(await uploads.forMessage('sent', 'mail_sent', 'owner')).toMatchObject({ id: 'sent' })

    await uploads.complete('unfinished', 'owner', 'etag_unfinished')
    expect(await uploads.owned('unfinished', 'owner')).toMatchObject({ etag: 'etag_unfinished' })

    await uploads.create(newUpload('restarted', 'full'))
    expect(await uploads.owned('restarted', 'owner', 'full')).toMatchObject({ id: 'restarted' })
    expect(await uploads.owned('restarted', 'owner', 'sender')).toBeNull()
  })
})

describe('0010 on the same installation', () => {
  const INDEXES = '0010_row_read_indexes.sql'
  const LATER = MIGRATIONS.filter((name) => name > INDEXES)

  it('changes no row and no answer, also when it arrives after 0009', async () => {
    const db = installationBeforeUpgrade()
    db.migrate([UPGRADE])
    const rows = allRows(db.sqlite)

    db.migrate([INDEXES])

    expect(allRows(db.sqlite)).toEqual(rows)

    db.migrate(LATER)
    const withoutIndexes = installationBeforeUpgrade()
    withoutIndexes.migrate([UPGRADE, ...LATER])
    const answers = async (installation: TestD1Database) => {
      const inbox = new MailboxScopedRepository(installation.asD1(), { userId: 'owner' })
      return [
        await inbox.listMailboxes(),
        await inbox.listThreads({ folder: 'all' }),
        await inbox.getThreadDetail('thread_inbox'),
      ]
    }
    const expected = await answers(withoutIndexes)
    expect(expected).toMatchObject([
      [{ id: 'inbox' }, { id: 'sales' }],
      { items: [{ id: 'thread_sales' }, { id: 'thread_inbox' }] },
      { messages: [{ id: 'mail_1' }, { id: 'mail_sent' }] },
    ])
    expect(await answers(db)).toEqual(expected)
    expect(schema(db)).toEqual(schema(upgradedInstallation().db))
  })
})

describe('deleting rows that 0009 connects', () => {
  it('takes away access with a deleted inbox and never widens it', async () => {
    const { auth, binding, db } = upgradedInstallation()
    const both = '6'.repeat(64)
    const last = '7'.repeat(64)
    await issueToken(binding, 'both', both, ['inbox', 'sales'])
    await issueToken(binding, 'last', last, ['sales'])

    db.sqlite.prepare("DELETE FROM mailboxes WHERE id = 'sales'").run()

    const reachOf = async (digest: string) => {
      const actor = await auth.findApiToken(digest, 'read', UPGRADED_AT)
      const { mailboxes, threads } = await reach(new MailboxScopedRepository(binding, actor!))
      return { mailboxIds: actor!.mailboxIds, mailboxes, threads }
    }
    expect(await reachOf(both)).toEqual({
      mailboxIds: ['inbox'],
      mailboxes: ['inbox'],
      threads: ['thread_inbox'],
    })
    expect(await reachOf(last)).toEqual({ mailboxIds: [], mailboxes: [], threads: [] })
    expect(await reachOf(FULL_DIGEST)).toEqual({
      mailboxIds: null,
      mailboxes: ['inbox'],
      threads: ['thread_inbox'],
    })
    expect(grantedTokenIds(db)).toEqual(['both'])
  })

  it('removes the grants of a deleted token', async () => {
    const { binding, db } = upgradedInstallation()
    await issueToken(binding, 'selected', '6'.repeat(64), ['inbox', 'sales'])
    await issueToken(binding, 'neighbour', '7'.repeat(64), ['sales'])

    db.sqlite.prepare("DELETE FROM api_tokens WHERE id = 'selected'").run()

    expect(grantedTokenIds(db)).toEqual(['neighbour'])
  })

  it('refuses to delete a token that still owns an upload', async () => {
    const { binding, db } = upgradedInstallation()
    const uploads = new UploadedFileRepository(binding)
    await uploads.create(newUpload('owned_by_token', 'full'))

    expect(() => db.sqlite.prepare("DELETE FROM api_tokens WHERE id = 'full'").run()).toThrow(
      'FOREIGN KEY constraint failed',
    )

    expect(await uploads.owned('owned_by_token', 'owner', 'full')).toMatchObject({
      id: 'owned_by_token',
    })
  })
})

function installationBeforeUpgrade(): TestD1Database {
  const db = new TestD1Database(MIGRATIONS.filter((name) => name < UPGRADE))
  databases.push(db)
  const { sqlite } = db

  insertUser(sqlite, 'owner', 'owner@example.test')
  insertUser(sqlite, 'other', 'other@example.test')
  for (const [mailbox, member, message] of [
    ['inbox', 'owner', 'mail_1'],
    ['sales', 'owner', 'mail_2'],
    ['private', 'other', 'mail_3'],
  ] as const) {
    insertMailbox(sqlite, mailbox, `${mailbox}@example.test`)
    insertMember(sqlite, mailbox, member)
    insertThread(sqlite, `thread_${mailbox}`, mailbox)
    insertInboundMessage(sqlite, message, mailbox, `thread_${mailbox}`)
  }

  insertOutboundMessage(sqlite, 'mail_sent', 'inbox', 'thread_inbox')
  sqlite
    .prepare(`
      INSERT INTO outbound_sends (
        id, idempotency_key, actor_user_id, mailbox_id, thread_id, request_digest, state,
        message_id, retryability, attempt_count, last_attempted_at, created_at, updated_at
      ) VALUES (
        'send', 'synthetic-key-0001', 'owner', 'inbox', 'thread_inbox', ?, 'sent',
        'mail_sent', 'not_retryable', 1, ?, ?, ?
      )
    `)
    .run('c'.repeat(64), NOW, NOW, NOW)

  for (const [id, digest, revokedAt] of [
    ['active', ACTIVE_SESSION, null],
    ['revoked', REVOKED_SESSION, NOW + 1],
  ] as const) {
    sqlite
      .prepare(`
        INSERT INTO magic_links (id, user_id, token_digest, expires_at, used_at, requested_at)
        VALUES (?, 'owner', ?, ?, ?, ?)
      `)
      .run(`link_${id}`, digest, NOW + 900_000, NOW, NOW)
    sqlite
      .prepare(`
        INSERT INTO sessions (
          id, user_id, token_digest, source_magic_link_id, expires_at, revoked_at, last_seen_at,
          created_at
        ) VALUES (?, 'owner', ?, ?, ?, ?, ?, ?)
      `)
      .run(`session_${id}`, digest, `link_${id}`, NOW + 86_400_000, revokedAt, NOW, NOW)
  }

  for (const token of OLD_TOKENS) {
    sqlite
      .prepare(`
        INSERT INTO api_tokens (
          id, user_id, token_digest, name, scopes, expires_at, revoked_at, created_at
        ) VALUES (?, 'owner', ?, ?, ?, ?, ?, ?)
      `)
      .run(
        token.id,
        token.digest,
        `Synthetic ${token.id}`,
        token.scopes,
        token.expiresAt,
        token.revokedAt,
        NOW,
      )
  }

  for (const [id, etag, sendId] of [
    ['unfinished', null, null],
    ['finished', 'etag_finished', null],
    ['sent', 'etag_sent', 'send'],
  ] as const) {
    sqlite
      .prepare(`
        INSERT INTO uploaded_files (
          id, owner_user_id, filename, media_type, size, object_key, multipart_id, download_token,
          etag, outbound_send_id, created_at
        ) VALUES (?, 'owner', ?, 'text/plain', 12, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        `${id}.txt`,
        `attachments/${id}`,
        `multipart_${id}`,
        `download_${id}`,
        etag,
        sendId,
        NOW,
      )
  }
  return db
}

function upgradedInstallation() {
  const db = installationBeforeUpgrade()
  db.migrate(MIGRATIONS.filter((name) => name >= UPGRADE))
  const binding = db.asD1()
  return { auth: new AuthRepository(binding), binding, db }
}

function allRows(db: DatabaseSync) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => String(row['name']))
  return Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]),
  )
}

function schema(db: TestD1Database) {
  return db.sqlite.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()
}

async function reach(inbox: MailboxScopedRepository) {
  const messages: string[] = []
  for (const id of ['mail_1', 'mail_2', 'mail_3']) {
    if ((await inbox.getRawMessage(id)) !== undefined) messages.push(id)
  }
  return {
    mailboxes: (await inbox.listMailboxes()).map(({ id }) => id).sort(),
    messages,
    threads: (await inbox.listThreads({ folder: 'all' })).items.map(({ id }) => id).sort(),
  }
}

async function issueToken(
  binding: D1Database,
  id: string,
  digest: string,
  mailboxIds: string[],
): Promise<void> {
  await new ApiTokenRepository(binding, 'owner').create({
    id,
    digest,
    expiresAt: null,
    mailboxIds,
    name: `Synthetic ${id}`,
    now: NOW,
    scopes: ['read'],
  })
}

function grantedTokenIds(db: TestD1Database): string[] {
  return db.sqlite
    .prepare('SELECT DISTINCT token_id FROM api_token_mailboxes ORDER BY token_id')
    .all()
    .map((row) => String(row['token_id']))
}

function newUpload(id: string, apiTokenId: string) {
  return {
    id,
    apiTokenId,
    createdAt: UPGRADED_AT,
    downloadToken: `download_${id}`,
    etag: null,
    filename: `${id}.txt`,
    mediaType: 'text/plain',
    multipartId: `multipart_${id}`,
    objectKey: `attachments/${id}`,
    outboundSendId: null,
    ownerUserId: 'owner',
    size: 12,
  }
}
