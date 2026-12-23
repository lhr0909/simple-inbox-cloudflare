/// <reference types="@cloudflare/workers-types" />
/// <reference types="node" />

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { getPlatformProxy } from 'wrangler'

const migrationsUrl = new URL('../migrations/', import.meta.url)

/** A migrated, in-memory D1 from Wrangler. It reports `meta.rows_read`, which `node:sqlite` cannot. */
export async function openLocalD1(): Promise<{ binding: D1Database; close(): Promise<void> }> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: fileURLToPath(new URL('../../../wrangler.jsonc', import.meta.url)),
    envFiles: [],
    persist: false,
    remoteBindings: false,
  })
  const binding = proxy.env.DB
  for (const file of readdirSync(migrationsUrl)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    const statements = readFileSync(new URL(file, migrationsUrl), 'utf8')
      .replaceAll(/^--(?!> ).*$/gmu, '')
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0)
    await binding.batch(statements.map((statement) => binding.prepare(statement)))
  }
  return { binding, close: () => proxy.dispose() }
}

export interface SyntheticConversationSeed {
  /** Threads per mailbox. Each holds an inbound message, a sent reply, and an unread follow-up. */
  conversations: number
  firstSentAt: number
  /** Threads already seeded per mailbox, so that a later call adds newer ones. */
  offset?: number
  ownerUserId: string
  mailboxIds: readonly string[]
}

/** Fills mailboxes with projected mail in a few statements, large enough to measure reads on. */
export async function seedSyntheticConversations(
  binding: D1Database,
  input: SyntheticConversationSeed,
): Promise<void> {
  const offset = input.offset ?? 0
  const statements = input.mailboxIds.flatMap((mailboxId, mailboxIndex) => {
    const numbered = `
      WITH RECURSIVE
        conversation(n) AS (
          SELECT ${offset} UNION ALL
          SELECT n + 1 FROM conversation WHERE n + 1 < ${offset + input.conversations}
        ),
        part(k) AS (VALUES (0), (1), (2)),
        thread AS (
          SELECT n, 'thread-${mailboxIndex}-' || n AS id, 'customer-' || n || '@example.test' AS customer,
            ${input.firstSentAt} + n * 60000 AS at
          FROM conversation
        ),
        message AS (
          SELECT thread.*, k, 'message-${mailboxIndex}-' || n || '-' || k AS message_id,
            printf('%064x', ${(mailboxIndex + 1) * 1e9} + n * 3 + k) AS digest
          FROM thread, part
        )`
    const run = (sql: string, ...values: string[]) =>
      binding.prepare(`${numbered} ${sql}`).bind(...values)
    return [
      run(
        `INSERT INTO threads (id, mailbox_id, subject, normalized_subject, workflow_state,
          last_message_at, last_message_preview, last_message_direction, last_sender_address,
          message_count, unread_count, created_at, updated_at)
        SELECT id, ?, 'Subject ' || n, 'subject ' || n, 'needs_reply', at + 2, 'Preview', 'inbound',
          customer, 3, 1, at, at FROM thread`,
        mailboxId,
      ),
      run(
        `INSERT INTO messages (id, mailbox_id, thread_id, direction, ingest_digest,
          internet_message_id, provider_message_id, from_address, subject, preview, text_body,
          html_policy, sent_at, received_at, raw_r2_key, raw_size, raw_sha256, read_at, send_state,
          forward_state, retryability, forward_attempted_at, created_at, updated_at, inbox)
        SELECT message_id, ?, id, iif(k = 1, 'outbound', 'inbound'), iif(k = 1, NULL, digest),
          '<' || message_id || '@example.test>', '<provider-' || message_id || '@example.test>',
          iif(k = 1, 'inbox@example.test', customer), 'Subject ' || n, 'Preview', 'Body',
          'none', at + k, iif(k = 1, NULL, at + k), 'raw/' || message_id, 1, digest,
          iif(k = 0, at, NULL), iif(k = 1, 'sent', 'not_applicable'),
          iif(k = 1, 'not_applicable', 'forwarded'), 'not_retryable', iif(k = 1, NULL, at + k),
          at, at, k <> 1 FROM message`,
        mailboxId,
      ),
      run(`INSERT INTO message_recipients (message_id, kind, position, address)
        SELECT message_id, 'to', 0, iif(k = 1, customer, 'inbox@example.test') FROM message`),
      run(
        `INSERT INTO message_search (message_id, thread_id, mailbox_id, subject, participants, body,
          tags, workflow_state)
        SELECT message_id, id, ?, 'Subject ' || n, customer, 'Body', '', 'needs_reply' FROM message`,
        mailboxId,
      ),
      run(
        `INSERT INTO outbound_sends (id, idempotency_key, actor_user_id, mailbox_id, thread_id,
          request_digest, state, message_id, retryability, attempt_count, created_at, updated_at)
        SELECT 'send-${mailboxIndex}-' || n, 'idempotency-key-${mailboxIndex}-' || n, ?, ?, id, digest,
          'sent', message_id, 'not_retryable', 1, at, at FROM message WHERE k = 1`,
        input.ownerUserId,
        mailboxId,
      ),
    ]
  })
  await binding.batch(statements)
}

export interface MeteredD1 {
  binding: D1Database
  /** Rows read since the previous call, counted the way D1 bills them. */
  takeRowsRead(): number
}

/** Wraps a D1 binding that reports `meta.rows_read`, such as Wrangler's local one. */
export function meterRowsRead(binding: D1Database): MeteredD1 {
  let rowsRead = 0
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  const count = <T>(result: D1Result<T>): D1Result<T> => {
    rowsRead += result.meta.rows_read
    return result
  }
  const meter = (statement: D1PreparedStatement): D1PreparedStatement => {
    const metered = {
      all: async () => count(await statement.all()),
      bind: (...values: unknown[]) => meter(statement.bind(...values)),
      first: async (column?: string) => {
        const row = count(await statement.all<Record<string, unknown>>()).results[0]
        return (column === undefined ? row : row?.[column]) ?? null
      },
      raw: async () => {
        count(await statement.all())
        return statement.raw()
      },
      run: async () => count(await statement.run()),
    } as unknown as D1PreparedStatement
    originals.set(metered, statement)
    return metered
  }
  return {
    binding: {
      batch: async (statements: D1PreparedStatement[]) =>
        (
          await binding.batch(statements.map((statement) => originals.get(statement) ?? statement))
        ).map(count),
      prepare: (query: string) => meter(binding.prepare(query)),
    } as unknown as D1Database,
    takeRowsRead: () => {
      const taken = rowsRead
      rowsRead = 0
      return taken
    },
  }
}
