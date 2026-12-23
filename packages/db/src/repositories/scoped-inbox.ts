import type { MessageLabel } from '@cloudflare-inbox/contracts/sorting'
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import { alias, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'

import { clampThreadPageSize, decodeThreadCursor, encodeThreadCursor } from '../cursor'
import { createInboxDatabase, type InboxDatabase } from '../database'
import type { DeliveryRetryability } from '../retryability'
import {
  attachments,
  mailboxMembers,
  mailboxes,
  messageLabels,
  messageRecipients,
  messageReferences,
  messages,
  tags,
  threadTags,
  threads,
} from '../schema'
import { messageLabelSelection, toMessageLabel, type MessageLabelRow } from './sorting'

export interface MessageStatePatch {
  read?: boolean | undefined
  starred?: boolean | undefined
  location?: 'inbox' | 'archive' | 'spam' | 'trash' | 'restore' | 'not_spam' | undefined
  messageIds?: string[] | undefined
}

export interface AuthenticatedActor {
  userId: string
  mailboxIds?: readonly string[] | null | undefined
}

export type MoveAuthor = 'agent' | 'owner'

export type ThreadFolder =
  | 'inbox'
  | 'starred'
  | 'all'
  | 'archive'
  | 'low_priority'
  | 'spam'
  | 'trash'
  | 'sent'

export interface ListThreadsInput {
  cursor?: string
  folder?: ThreadFolder
  limit?: number
  mailboxId?: string
  unreadOnly?: boolean
}

export interface ThreadSummary {
  hasInbox: boolean
  hasSent: boolean
  hasStarred: boolean
  hasLowPriority: boolean
  hasSpam: boolean
  hasTrash: boolean
  hasNormal: boolean
  archivedAt: number | null
  attachmentCount: number
  id: string
  lastMessageAt: number
  lastMessageDirection: string | null
  lastMessagePreview: string
  lastSenderAddress: string | null
  mailboxId: string
  messageCount: number
  normalizedSubject: string
  participants: ThreadParticipant[]
  subject: string
  tags: ThreadTagSummary[]
  unreadCount: number
  workflowState: string
}

export interface ThreadParticipant {
  address: string
  displayName: string | null
}

export interface ThreadTagSummary {
  name: string
}

export interface ThreadPage {
  items: ThreadSummary[]
  nextCursor: string | null
}

export interface SearchThreadsInput extends ListThreadsInput {
  query: string
}

export type MailboxAccess = Pick<MailboxSummary, 'address' | 'id' | 'role'>

export interface MailboxSummary {
  activeCount: number
  address: string
  archiveCount: number
  createdAt: number
  forwardHtml: boolean
  forwardSent: boolean
  renderHtml: boolean
  whitelisted: boolean
  blocked: boolean
  forwardTo: string | null
  id: string
  inboxCount: number
  lowPriorityCount: number
  starredCount: number
  spamCount: number
  trashCount: number
  role: string
  senderAlias: string | null
  sentCount: number
  unreadCount: number
  updatedAt: number
}

export interface MailboxSettings {
  address: string
  forwardHtml: boolean
  forwardSent: boolean
  renderHtml: boolean
  whitelisted: boolean
  blocked: boolean
  forwardTo: string | null
  id: string
  senderAlias: string | null
  updatedAt: number
}

export interface VisibleMessageRecipient {
  address: string
  displayName: string | null
  kind: string
  messageId: string
  position: number
}

export interface MessageReferenceProjection {
  internetMessageId: string
  messageId: string
  position: number
}

export interface ListSortingQueueInput {
  cursor?: string
  limit?: number
  now: number
  since: number
}

export interface SortingQueueItem {
  from: ThreadParticipant
  label: MessageLabel
  mailboxId: string
  messageId: string
  reason: 'sample' | 'unsure'
  receivedAt: number
  subject: string
  threadId: string
}

export interface SortingQueuePage {
  items: SortingQueueItem[]
  nextCursor: string | null
}

export interface MessageAttachmentMetadata {
  contentId: string | null
  disposition: string
  filename: string | null
  id: string
  mediaType: string
  messageId: string
  ordinal: number
  size: number
}

export interface ThreadDetailProjection {
  messages: Array<{
    attachments: Omit<MessageAttachmentMetadata, 'messageId'>[]
    direction: string
    failure: {
      retryability: DeliveryRetryability
      safeErrorCode: string
    } | null
    forwardState: string
    from: ThreadParticipant
    htmlBody: string | null
    htmlPolicy: string
    id: string
    inReplyTo: string | null
    internetMessageId: string | null
    mailboxId: string
    preview: string
    rawAvailable: boolean
    rawSize: number | null
    inbox: boolean
    starredAt: number | null
    trashedAt: number | null
    spamAt: number | null
    spamReason: string | null
    lowPriorityAt: number | null
    label: MessageLabel | null
    readAt: number | null
    receivedAt: number | null
    recipients: Omit<VisibleMessageRecipient, 'messageId'>[]
    references: string[]
    sendState: string
    sentAt: number
    subject: string
    textBody: string | null
    threadId: string
  }>
  thread: ThreadSummary
}

export interface AuthorizedRawMessage {
  id: string
  mailboxId: string
  rawR2Key: string
  rawSha256: string
  rawSize: number
  threadId: string
}

export interface AuthorizedAttachment {
  contentId: string | null
  displayFilename: string | null
  disposition: string
  id: string
  mailboxId: string
  mediaType: string
  messageId: string
  mimeOrdinal: number
  rawR2Key: string
  rawSha256: string
  rawSize: number
  size: number
}

/**
 * All browser/public-API inbox access is actor-bound at construction time.
 * Every statement below joins or EXISTS-checks mailbox_members; there are no
 * ID-only lookup methods to accidentally authorize after reading private data.
 */
export class MailboxScopedRepository {
  readonly #scope: string
  readonly #actorUserId: string
  readonly #binding: D1Database
  readonly #db: InboxDatabase

  constructor(binding: D1Database, actor: AuthenticatedActor) {
    if (actor.userId.length === 0) {
      throw new TypeError('An authenticated user ID is required.')
    }
    this.#scope = JSON.stringify(actor.mailboxIds ?? [null])
    this.#actorUserId = actor.userId
    this.#binding = binding
    this.#db = createInboxDatabase(binding)
  }

  /** The actor's mailboxes without folder counts, which would read every message in them. */
  async listMailboxAccess(): Promise<MailboxAccess[]> {
    return this.#db
      .select({ address: mailboxes.address, id: mailboxes.id, role: mailboxMembers.role })
      .from(mailboxes)
      .innerJoin(mailboxMembers, this.#memberOf(mailboxes.id))
      .orderBy(asc(mailboxes.address), asc(mailboxes.id))
  }

  async listMailboxes(): Promise<MailboxSummary[]> {
    const m = alias(messages, 'm')
    const has = (folder: ThreadFolder) =>
      sql<number>`max(${sql.raw(messageInFolderSql[folder])})`.as(`has_${folder}`)
    const conversations = this.#db
      .select({
        all: has('all'),
        archive: has('archive'),
        inbox: has('inbox'),
        lowPriority: has('low_priority'),
        mailboxId: m.mailboxId,
        sent: has('sent'),
        spam: has('spam'),
        starred: has('starred'),
        trash: has('trash'),
        unread:
          sql<number>`sum(${sql.raw(messageInFolderSql.inbox)} AND m.direction = 'inbound' AND m.read_at IS NULL)`.as(
            'unread',
          ),
      })
      .from(m)
      .where(
        inArray(
          m.mailboxId,
          this.#db
            .select({ id: mailboxMembers.mailboxId })
            .from(mailboxMembers)
            .where(this.#memberOf(mailboxMembers.mailboxId)),
        ),
      )
      .groupBy(m.mailboxId, m.threadId)
      .as('conversations')
    const total = (value: SQL | SQL.Aliased) =>
      sql<number>`coalesce(sum(${value}), 0)`.mapWith(Number)

    return this.#db
      .select({
        activeCount: total(conversations.all),
        address: mailboxes.address,
        archiveCount: total(sql`${conversations.archive} AND NOT ${conversations.inbox}`),
        createdAt: mailboxes.createdAt,
        forwardTo: mailboxes.forwardTo,
        forwardHtml: mailboxes.forwardHtml,
        forwardSent: mailboxes.forwardSent,
        renderHtml: mailboxes.renderHtml,
        whitelisted: mailboxes.whitelisted,
        blocked: this.#blockedMailbox(),
        id: mailboxes.id,
        inboxCount: total(conversations.inbox),
        lowPriorityCount: total(conversations.lowPriority),
        starredCount: total(conversations.starred),
        spamCount: total(conversations.spam),
        trashCount: total(conversations.trash),
        role: mailboxMembers.role,
        senderAlias: mailboxes.senderAlias,
        sentCount: total(conversations.sent),
        unreadCount: total(conversations.unread),
        updatedAt: mailboxes.updatedAt,
      })
      .from(mailboxes)
      .innerJoin(mailboxMembers, this.#memberOf(mailboxes.id))
      .leftJoin(conversations, eq(conversations.mailboxId, mailboxes.id))
      .groupBy(mailboxes.id, mailboxMembers.role)
      .orderBy(asc(mailboxes.address), asc(mailboxes.id))
  }

  async listThreads(input: ListThreadsInput = {}): Promise<ThreadPage> {
    const limit = clampThreadPageSize(input.limit)
    const predicates = this.#threadPredicates(input)

    const rows = await this.#db
      .select(threadSummarySelection)
      .from(threads)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, threads.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(and(...predicates))
      .orderBy(desc(threads.lastMessageAt), desc(threads.id))
      .limit(limit + 1)

    return toThreadPage(rows, limit)
  }

  async searchThreads(input: SearchThreadsInput): Promise<ThreadPage> {
    const limit = clampThreadPageSize(input.limit)
    const normalizedQuery = normalizeFtsQuery(input.query)
    const values: (number | string | null)[] = [normalizedQuery, this.#actorUserId, this.#scope]
    const clauses = [
      "mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)",
    ]

    if (input.mailboxId === 'other') {
      clauses.push(
        "EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = t.mailbox_id AND (mb.whitelisted = 0 OR EXISTS (SELECT 1 FROM spam_rules sr WHERE sr.user_id = ? AND sr.kind = 'recipient' AND sr.value = mb.address)))",
      )
      values.push(this.#actorUserId)
    } else if (input.mailboxId !== undefined) {
      clauses.push('t.mailbox_id = ?')
      values.push(input.mailboxId)
    }
    appendFolderSql(clauses, input.folder ?? 'all')
    if (input.unreadOnly === true) {
      clauses.push('t.unread_count > 0')
    }
    if (input.cursor !== undefined) {
      const cursor = decodeThreadCursor(input.cursor)
      clauses.push('(t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))')
      values.push(cursor.lastMessageAt, cursor.lastMessageAt, cursor.id)
    }

    values.push(limit + 1)
    const statement = this.#binding.prepare(`
      WITH matches AS MATERIALIZED (
        SELECT DISTINCT thread_id, mailbox_id FROM message_search WHERE message_search MATCH ?
      )
      SELECT t.id, t.last_message_at AS lastMessageAt
      FROM matches
      CROSS JOIN threads AS t ON t.id = matches.thread_id AND t.mailbox_id = matches.mailbox_id
      INNER JOIN mailbox_members AS mm ON mm.mailbox_id = t.mailbox_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY t.last_message_at DESC, t.id DESC
      LIMIT ?
    `)
    const result = await statement.bind(...values).all<{ id: string; lastMessageAt: number }>()
    if (result.results.length === 0) {
      return { items: [], nextCursor: null }
    }

    // Hydrate all summaries in one second membership-scoped query. Keeping the
    // FTS statement ID-only avoids duplicating the summary projection in raw SQL.
    const hydrated = await this.#db
      .select(threadSummarySelection)
      .from(threads)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, threads.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(
        inArray(
          threads.id,
          result.results.map(({ id }) => id),
        ),
      )
    const byId = new Map(hydrated.map((row) => [row.id, row]))
    const ordered = result.results.flatMap(({ id }) => {
      const row = byId.get(id)
      return row === undefined ? [] : [row]
    })
    return toThreadPage(ordered, limit)
  }

  async getMailboxSettings(mailboxId: string): Promise<MailboxSettings | undefined> {
    const [row] = await this.#db
      .select({
        address: mailboxes.address,
        forwardTo: mailboxes.forwardTo,
        forwardHtml: mailboxes.forwardHtml,
        forwardSent: mailboxes.forwardSent,
        renderHtml: mailboxes.renderHtml,
        whitelisted: mailboxes.whitelisted,
        blocked: this.#blockedMailbox(),
        id: mailboxes.id,
        senderAlias: mailboxes.senderAlias,
        updatedAt: mailboxes.updatedAt,
      })
      .from(mailboxes)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, mailboxes.id),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(eq(mailboxes.id, mailboxId))
      .limit(1)
    return row
  }

  async getThread(threadId: string): Promise<ThreadSummary | undefined> {
    const [row] = await this.#db
      .select(threadSummarySelection)
      .from(threads)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, threads.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(eq(threads.id, threadId))
      .limit(1)
    return row === undefined ? undefined : toThreadSummary(row)
  }

  async listThreadMessages(threadId: string) {
    return this.#db
      .select({
        direction: messages.direction,
        forwardState: messages.forwardState,
        fromAddress: messages.fromAddress,
        fromName: messages.fromName,
        htmlBody: messages.htmlBody,
        htmlPolicy: messages.htmlPolicy,
        id: messages.id,
        inReplyTo: messages.inReplyTo,
        internetMessageId: messages.internetMessageId,
        mailboxId: messages.mailboxId,
        preview: messages.preview,
        inbox: messages.inbox,
        starredAt: messages.starredAt,
        trashedAt: messages.trashedAt,
        spamAt: messages.spamAt,
        spamReason: messages.spamReason,
        lowPriorityAt: messages.lowPriorityAt,
        label: messageLabelSelection,
        readAt: messages.readAt,
        rawAvailable: sql<boolean>`${messages.rawDeletedAt} IS NULL`.mapWith((value) =>
          Boolean(value),
        ),
        rawSize: messages.rawSize,
        receivedAt: messages.receivedAt,
        retryability: messages.retryability,
        safeErrorCode: messages.providerErrorCode,
        sendState: messages.sendState,
        sentAt: messages.sentAt,
        subject: messages.subject,
        textBody: messages.textBody,
        threadId: messages.threadId,
      })
      .from(messages)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .leftJoin(messageLabels, eq(messageLabels.messageId, messages.id))
      .where(eq(messages.threadId, threadId))
      .orderBy(asc(messages.sentAt), asc(messages.id))
  }

  /** Inbound BCC stays hidden; a mailbox's own outbound BCC is part of its sent record. */
  async listVisibleMessageRecipients(messageId: string) {
    return this.#db
      .select({
        address: messageRecipients.address,
        displayName: messageRecipients.displayName,
        kind: messageRecipients.kind,
        messageId: messageRecipients.messageId,
        position: messageRecipients.position,
      })
      .from(messageRecipients)
      .innerJoin(messages, eq(messages.id, messageRecipients.messageId))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(
        and(
          eq(messageRecipients.messageId, messageId),
          or(ne(messageRecipients.kind, 'bcc'), eq(messages.direction, 'outbound')),
        ),
      )
      .orderBy(asc(messageRecipients.kind), asc(messageRecipients.position))
  }

  async listThreadVisibleRecipients(threadId: string): Promise<VisibleMessageRecipient[]> {
    return this.#db
      .select({
        address: messageRecipients.address,
        displayName: messageRecipients.displayName,
        kind: messageRecipients.kind,
        messageId: messageRecipients.messageId,
        position: messageRecipients.position,
      })
      .from(messageRecipients)
      .innerJoin(messages, eq(messages.id, messageRecipients.messageId))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(
        and(
          eq(messages.threadId, threadId),
          or(ne(messageRecipients.kind, 'bcc'), eq(messages.direction, 'outbound')),
        ),
      )
      .orderBy(
        asc(messages.sentAt),
        asc(messages.id),
        asc(messageRecipients.kind),
        asc(messageRecipients.position),
      )
  }

  async listThreadMessageReferences(threadId: string): Promise<MessageReferenceProjection[]> {
    return this.#db
      .select({
        internetMessageId: messageReferences.internetMessageId,
        messageId: messageReferences.messageId,
        position: messageReferences.position,
      })
      .from(messageReferences)
      .innerJoin(messages, eq(messages.id, messageReferences.messageId))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(eq(messages.threadId, threadId))
      .orderBy(asc(messages.sentAt), asc(messages.id), asc(messageReferences.position))
  }

  async listThreadAttachments(threadId: string): Promise<MessageAttachmentMetadata[]> {
    return this.#db
      .select({
        contentId: attachments.contentId,
        disposition: attachments.disposition,
        filename: attachments.displayFilename,
        id: attachments.id,
        mediaType: attachments.mediaType,
        messageId: attachments.messageId,
        ordinal: attachments.mimeOrdinal,
        size: attachments.size,
      })
      .from(attachments)
      .innerJoin(messages, eq(messages.id, attachments.messageId))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(eq(messages.threadId, threadId))
      .orderBy(
        asc(messages.sentAt),
        asc(messages.id),
        asc(attachments.mimeOrdinal),
        asc(attachments.id),
      )
  }

  async getThreadDetail(threadId: string): Promise<ThreadDetailProjection | undefined> {
    const thread = await this.getThread(threadId)
    if (thread === undefined) {
      return undefined
    }
    const [messageRows, recipients, references, attachmentRows] = await Promise.all([
      this.listThreadMessages(threadId),
      this.listThreadVisibleRecipients(threadId),
      this.listThreadMessageReferences(threadId),
      this.listThreadAttachments(threadId),
    ])
    return {
      thread,
      messages: messageRows.map(
        ({ fromAddress, fromName, label, retryability, safeErrorCode, ...message }) => ({
          ...message,
          label: toMessageLabel(label),
          attachments: attachmentRows
            .filter((attachment) => attachment.messageId === message.id)
            .map(({ messageId: _messageId, ...attachment }) => attachment),
          from: { address: fromAddress, displayName: fromName },
          failure:
            safeErrorCode === null
              ? null
              : { retryability: retryability as DeliveryRetryability, safeErrorCode },
          recipients: recipients
            .filter((recipient) => recipient.messageId === message.id)
            .map(({ messageId: _messageId, ...recipient }) => recipient),
          references: references
            .filter((reference) => reference.messageId === message.id)
            .map((reference) => reference.internetMessageId),
        }),
      ),
    }
  }

  async listThreadTags(threadId: string) {
    return this.#db
      .select({ id: tags.id, name: tags.name, normalizedName: tags.normalizedName })
      .from(threadTags)
      .innerJoin(tags, and(eq(tags.id, threadTags.tagId), eq(tags.mailboxId, threadTags.mailboxId)))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, threadTags.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(eq(threadTags.threadId, threadId))
      .orderBy(asc(tags.normalizedName), asc(tags.id))
  }

  async getRawMessage(messageId: string): Promise<AuthorizedRawMessage | undefined> {
    const [row] = await this.#db
      .select({
        id: messages.id,
        mailboxId: messages.mailboxId,
        rawR2Key: messages.rawR2Key,
        rawSha256: messages.rawSha256,
        rawSize: messages.rawSize,
        threadId: messages.threadId,
      })
      .from(messages)
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(and(eq(messages.id, messageId), isNull(messages.rawDeletedAt)))
      .limit(1)
    return row
  }

  async getAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<AuthorizedAttachment | undefined> {
    const [row] = await this.#db
      .select({
        contentId: attachments.contentId,
        displayFilename: attachments.displayFilename,
        disposition: attachments.disposition,
        id: attachments.id,
        mailboxId: messages.mailboxId,
        mediaType: attachments.mediaType,
        messageId: attachments.messageId,
        mimeOrdinal: attachments.mimeOrdinal,
        rawR2Key: messages.rawR2Key,
        rawSha256: messages.rawSha256,
        rawSize: messages.rawSize,
        size: attachments.size,
      })
      .from(attachments)
      .innerJoin(messages, eq(messages.id, attachments.messageId))
      .innerJoin(
        mailboxMembers,
        and(
          eq(mailboxMembers.mailboxId, messages.mailboxId),
          eq(mailboxMembers.userId, this.#actorUserId),
          sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
        ),
      )
      .where(
        and(
          eq(attachments.id, attachmentId),
          eq(attachments.messageId, messageId),
          isNull(messages.rawDeletedAt),
        ),
      )
      .limit(1)
    return row
  }

  async listSortingQueue(input: ListSortingQueueInput): Promise<SortingQueuePage> {
    assertUnixMilliseconds(input.now)
    const limit = clampThreadPageSize(input.limit)
    const from = input.since - QUEUE_SETTLING_MS
    const until = input.now - QUEUE_SETTLING_MS
    const after =
      input.cursor === undefined ? { id: '', lastMessageAt: 0 } : decodeThreadCursor(input.cursor)
    const { results } = await this.#binding
      .prepare(`
        WITH
          readable AS (
            SELECT mm.mailbox_id FROM mailbox_members mm
            WHERE mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)
          ),
          hidden AS (
            SELECT l.message_id, row_number() OVER (
              PARTITION BY (l.created_at - ${FIRST_MONDAY_MS}) / ${WEEK_MS}
              ORDER BY substr(l.message_id, -12), l.message_id
            ) AS place
            FROM message_labels l
            INNER JOIN messages m ON m.id = l.message_id
            WHERE l.decided_by = 'gemini' AND l.tier = 'hide'
              AND l.created_at >= ? AND l.created_at < ?
              AND m.mailbox_id IN (SELECT mailbox_id FROM readable)
          ),
          queued AS (
            SELECT message_id, 'unsure' AS reason FROM message_labels l
            WHERE l.decided_by = 'gemini' AND l.tier = 'check'
              AND l.created_at >= ? AND l.created_at < ?
            UNION ALL
            SELECT message_id, 'sample' FROM hidden WHERE place <= ${WEEKLY_SAMPLE_SIZE}
          )
        SELECT l.message_id AS messageId, queued.reason, m.thread_id AS threadId,
          m.mailbox_id AS mailboxId, l.created_at AS receivedAt, m.from_address AS fromAddress,
          m.from_name AS fromName, m.subject, l.version_id AS versionId, l.label,
          l.decided_by AS decidedBy, l.owner_label AS ownerLabel,
          l.support_probability AS supportProbability,
          l.worth_reading_probability AS worthReadingProbability,
          l.low_priority_probability AS lowPriorityProbability,
          l.spam_probability AS spamProbability
        FROM queued
        CROSS JOIN message_labels l ON l.message_id = queued.message_id
        CROSS JOIN messages m ON m.id = l.message_id
        WHERE m.mailbox_id IN (SELECT mailbox_id FROM readable)
          AND (l.created_at, l.message_id) > (?, ?)
        ORDER BY l.created_at, l.message_id
        LIMIT ?
      `)
      .bind(
        this.#actorUserId,
        this.#scope,
        startOfWeek(from),
        startOfWeek(until),
        Math.max(from, after.lastMessageAt),
        until,
        after.lastMessageAt,
        after.id,
        limit + 1,
      )
      .all<SortingQueueRow>()
    const items = results.slice(0, limit).map(toSortingQueueItem)
    const last = items.at(-1)
    return {
      items,
      nextCursor:
        results.length > limit && last !== undefined
          ? encodeThreadCursor({ id: last.messageId, lastMessageAt: last.receivedAt })
          : null,
    }
  }

  async patchMessageState(
    threadId: string,
    patch: MessageStatePatch,
    now: number,
    movedBy: MoveAuthor = 'agent',
  ): Promise<boolean> {
    assertUnixMilliseconds(now)
    const sets = ['updated_at = max(updated_at, ?)']
    const values: (string | number | null)[] = [now]
    if (patch.read !== undefined) {
      sets.push("read_at = CASE WHEN direction = 'inbound' THEN ? ELSE NULL END")
      values.push(patch.read ? now : null)
    }
    if (patch.starred !== undefined) {
      sets.push('starred_at = ?')
      values.push(patch.starred ? now : null)
    }
    switch (patch.location) {
      case 'archive':
        sets.push('inbox = 0', 'low_priority_at = NULL')
        break
      case 'inbox':
        sets.push(
          'inbox = 1',
          'trashed_at = NULL',
          'spam_at = NULL',
          'spam_reason = NULL',
          'low_priority_at = NULL',
        )
        break
      case 'spam':
        sets.push(
          'spam_at = ?',
          "spam_reason = 'manual'",
          'trashed_at = NULL',
          'low_priority_at = NULL',
        )
        values.push(now)
        break
      case 'trash':
        sets.push('trashed_at = ?')
        values.push(now)
        break
      case 'restore':
        sets.push('trashed_at = NULL')
        break
      case 'not_spam':
        sets.push('spam_at = NULL', 'spam_reason = NULL', 'inbox = 1', 'low_priority_at = NULL')
        break
    }
    if (sets.length === 1) throw new TypeError('Supply a message state change.')
    if (patch.messageIds && (patch.messageIds.length === 0 || patch.messageIds.length > 80))
      throw new TypeError('Invalid message selection.')
    const ids = patch.messageIds ? `AND id IN (${patch.messageIds.map(() => '?').join(',')})` : ''
    const selected = `thread_id = ? AND EXISTS (SELECT 1 FROM mailbox_members mm WHERE mm.mailbox_id = messages.mailbox_id AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)) ${ids}`
    const selection = [threadId, this.#actorUserId, this.#scope, ...(patch.messageIds ?? [])]
    const correction =
      movedBy === 'owner' ? ownerCorrectionSql(patch.location, selected) : undefined
    const results = await this.#binding.batch([
      ...(correction === undefined ? [] : [this.#binding.prepare(correction).bind(...selection)]),
      this.#binding
        .prepare(`UPDATE messages SET ${sets.join(', ')} WHERE ${selected}`)
        .bind(...values, ...selection),
      this.#binding
        .prepare(`UPDATE threads SET
        message_count = (SELECT count(*) FROM messages m WHERE m.thread_id = threads.id),
        unread_count = (SELECT count(*) FROM messages m WHERE m.thread_id = threads.id AND m.direction = 'inbound' AND m.read_at IS NULL),
        archived_at = CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.inbox = 1 AND m.spam_at IS NULL AND m.trashed_at IS NULL) THEN NULL ELSE coalesce(archived_at, ?) END,
        updated_at = max(updated_at, ?)
        WHERE id = ? AND EXISTS (SELECT 1 FROM mailbox_members mm WHERE mm.mailbox_id = threads.mailbox_id AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id))
      `)
        .bind(now, now, threadId, this.#actorUserId, this.#scope),
    ])
    return changed(results.at(-2))
  }

  async markThreadRead(threadId: string, readAt: number): Promise<boolean> {
    assertUnixMilliseconds(readAt)
    const actor = this.#actorUserId
    const statements = [
      this.#binding
        .prepare(`
          UPDATE messages
          SET read_at = ?, updated_at = max(updated_at, ?)
          WHERE thread_id = ? AND direction = 'inbound' AND read_at IS NULL
            AND EXISTS (
              SELECT 1 FROM mailbox_members AS mm
              WHERE mm.mailbox_id = messages.mailbox_id AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)
            )
        `)
        .bind(readAt, readAt, threadId, actor, this.#scope),
      this.#binding
        .prepare(`
          UPDATE threads
          SET unread_count = 0, updated_at = max(updated_at, ?)
          WHERE id = ?
            AND EXISTS (
              SELECT 1 FROM mailbox_members AS mm
              WHERE mm.mailbox_id = threads.mailbox_id AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)
            )
        `)
        .bind(readAt, threadId, actor, this.#scope),
    ]
    const results = await this.#binding.batch(statements)
    return changed(results[1])
  }

  async setThreadArchived(
    threadId: string,
    archivedAt: number | null,
    now: number,
    movedBy: MoveAuthor = 'agent',
  ): Promise<boolean> {
    return this.patchMessageState(
      threadId,
      { location: archivedAt === null ? 'inbox' : 'archive' },
      now,
      movedBy,
    )
  }

  async setThreadWorkflowState(
    threadId: string,
    workflowState: 'needs_reply' | 'resolved' | 'waiting',
    now: number,
  ): Promise<boolean> {
    assertUnixMilliseconds(now)
    const result = await this.#binding
      .prepare(`
        UPDATE threads
        SET workflow_state = ?, updated_at = max(updated_at, ?)
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM mailbox_members AS mm
            WHERE mm.mailbox_id = threads.mailbox_id AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)
          )
      `)
      .bind(workflowState, now, threadId, this.#actorUserId, this.#scope)
      .run()
    return changed(result)
  }

  async updateMailboxSettings(
    mailboxId: string,
    values: {
      forwardTo?: string | null
      senderAlias?: string | null
      forwardHtml?: boolean
      forwardSent?: boolean
      renderHtml?: boolean
      whitelisted?: boolean
    },
    now: number,
  ): Promise<boolean> {
    assertUnixMilliseconds(now)
    if (Object.values(values).every((value) => value === undefined)) {
      throw new TypeError('At least one mailbox setting must be supplied.')
    }
    const result = await this.#binding
      .prepare(`
        UPDATE mailboxes
        SET
          whitelisted = CASE WHEN ? = 1 THEN ? ELSE whitelisted END,
          forward_to = CASE WHEN ? = 1 THEN ? ELSE forward_to END,
          sender_alias = CASE WHEN ? = 1 THEN ? ELSE sender_alias END,
          forward_html = CASE WHEN ? = 1 THEN ? ELSE forward_html END,
          forward_sent = CASE WHEN ? = 1 THEN ? ELSE forward_sent END,
          render_html = CASE WHEN ? = 1 THEN ? ELSE render_html END,
          updated_at = max(updated_at, ?)
        WHERE id = ?
          AND EXISTS (
            SELECT 1 FROM mailbox_members AS mm
            WHERE mm.mailbox_id = mailboxes.id
              AND mm.user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) scope WHERE scope.type = 'null' OR scope.value = mm.mailbox_id)
              AND mm.role = 'owner'
          )
      `)
      .bind(
        values.whitelisted === undefined ? 0 : 1,
        values.whitelisted ? 1 : 0,
        values.forwardTo === undefined ? 0 : 1,
        values.forwardTo ?? null,
        values.senderAlias === undefined ? 0 : 1,
        values.senderAlias ?? null,
        values.forwardHtml === undefined ? 0 : 1,
        values.forwardHtml ? 1 : 0,
        values.forwardSent === undefined ? 0 : 1,
        values.forwardSent ? 1 : 0,
        values.renderHtml === undefined ? 0 : 1,
        values.renderHtml ? 1 : 0,
        now,
        mailboxId,
        this.#actorUserId,
        this.#scope,
      )
      .run()
    return changed(result)
  }

  #memberOf(mailboxId: AnySQLiteColumn): SQL | undefined {
    return and(
      eq(mailboxMembers.mailboxId, mailboxId),
      eq(mailboxMembers.userId, this.#actorUserId),
      sql`EXISTS (SELECT 1 FROM json_each(${this.#scope}) scope WHERE scope.type = 'null' OR scope.value = ${mailboxMembers.mailboxId})`,
    )
  }

  #blockedMailbox(): SQL<boolean> {
    return sql<boolean>`EXISTS (SELECT 1 FROM spam_rules sr WHERE sr.user_id = ${this.#actorUserId} AND sr.kind = 'recipient' AND sr.value = ${mailboxes.address})`.mapWith(
      Boolean,
    )
  }

  #threadPredicates(input: ListThreadsInput): SQL[] {
    const predicates: SQL[] = []
    if (input.mailboxId === 'other') {
      predicates.push(
        sql`EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = ${threads.mailboxId} AND (mb.whitelisted = 0 OR EXISTS (SELECT 1 FROM spam_rules sr WHERE sr.user_id = ${this.#actorUserId} AND sr.kind = 'recipient' AND sr.value = mb.address)))`,
      )
    } else if (input.mailboxId !== undefined) {
      predicates.push(eq(threads.mailboxId, input.mailboxId))
    }

    predicates.push(sql.raw(folderSql(input.folder ?? 'inbox', 'threads')))

    if (input.unreadOnly === true) {
      predicates.push(gt(threads.unreadCount, 0))
    }
    if (input.cursor !== undefined) {
      const cursor = decodeThreadCursor(input.cursor)
      predicates.push(
        sql`(${threads.lastMessageAt}, ${threads.id}) < (${cursor.lastMessageAt}, ${cursor.id})`,
      )
    }
    return predicates
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1_000
const FIRST_MONDAY_MS = Date.UTC(1970, 0, 5)
const QUEUE_SETTLING_MS = 60_000
const WEEKLY_SAMPLE_SIZE = 10

function startOfWeek(time: number): number {
  return Math.floor((time - FIRST_MONDAY_MS) / WEEK_MS) * WEEK_MS + FIRST_MONDAY_MS
}

interface SortingQueueRow
  extends MessageLabelRow, Pick<SortingQueueItem, 'mailboxId' | 'messageId' | 'reason'> {
  fromAddress: string
  fromName: string | null
  receivedAt: number
  subject: string
  threadId: string
}

function toSortingQueueItem(row: SortingQueueRow): SortingQueueItem {
  const label = toMessageLabel(row)
  if (label === null) throw new Error('A queued message has no label.')
  return {
    from: { address: row.fromAddress, displayName: row.fromName },
    label,
    mailboxId: row.mailboxId,
    messageId: row.messageId,
    reason: row.reason,
    receivedAt: row.receivedAt,
    subject: row.subject,
    threadId: row.threadId,
  }
}

function ownerCorrectionSql(
  location: MessageStatePatch['location'],
  selectedMessages: string,
): string | undefined {
  switch (location) {
    case 'spam':
      return `INSERT INTO message_labels (message_id, owner_label, created_at)
        SELECT id, 'spam', received_at FROM messages
        WHERE direction = 'inbound' AND ${selectedMessages}
        ON CONFLICT (message_id) DO UPDATE SET owner_label = excluded.owner_label`
    case 'inbox':
    case 'not_spam':
      return `INSERT INTO message_labels (message_id, owner_label, created_at)
        SELECT id, 'worth_reading', received_at FROM messages
        WHERE direction = 'inbound' AND (spam_at IS NOT NULL OR low_priority_at IS NOT NULL)
          AND ${selectedMessages}
        ON CONFLICT (message_id) DO UPDATE SET owner_label = CASE
          WHEN label IN ('support', 'worth_reading') THEN label
          WHEN support_probability > worth_reading_probability THEN 'support'
          ELSE 'worth_reading'
        END`
    default:
      return undefined
  }
}

const normalMessageSql = 'm.spam_at IS NULL AND m.trashed_at IS NULL'
const messageInFolderSql: Record<ThreadFolder, string> = {
  inbox: `${normalMessageSql} AND m.inbox = 1`,
  all: normalMessageSql,
  archive: `${normalMessageSql} AND m.inbox = 0 AND m.low_priority_at IS NULL`,
  low_priority: `${normalMessageSql} AND m.inbox = 0 AND m.low_priority_at IS NOT NULL`,
  sent: `${normalMessageSql} AND m.direction = 'outbound' AND m.send_state = 'sent'`,
  starred: `${normalMessageSql} AND m.starred_at IS NOT NULL`,
  spam: 'm.spam_at IS NOT NULL AND m.trashed_at IS NULL',
  trash: 'm.trashed_at IS NOT NULL',
}

const attachmentCountProjection = sql<number>`(
  SELECT count(*)
  FROM attachments AS summary_attachment
  INNER JOIN messages AS summary_attachment_message
    ON summary_attachment_message.id = summary_attachment.message_id
  WHERE summary_attachment_message.thread_id = ${threads.id}
    AND summary_attachment_message.mailbox_id = ${threads.mailboxId}
)`

const participantsJsonProjection = sql<string>`coalesce((
  SELECT json_group_array(
    json_object('address', participant.address, 'displayName', participant.display_name)
  )
  FROM (
    SELECT address, max(display_name) AS display_name
    FROM (
      SELECT
        summary_message.from_address AS address,
        summary_message.from_name AS display_name
      FROM messages AS summary_message
      WHERE summary_message.thread_id = ${threads.id}
        AND summary_message.mailbox_id = ${threads.mailboxId}
      UNION ALL
      SELECT summary_recipient.address, summary_recipient.display_name
      FROM messages AS summary_recipient_message
      INNER JOIN message_recipients AS summary_recipient
        ON summary_recipient.message_id = summary_recipient_message.id
      WHERE summary_recipient_message.thread_id = ${threads.id}
        AND summary_recipient_message.mailbox_id = ${threads.mailboxId}
        AND summary_recipient.kind <> 'bcc'
    )
    GROUP BY address
    ORDER BY address
    LIMIT 100
  ) AS participant
), '[]')`

const tagsJsonProjection = sql<string>`coalesce((
  SELECT json_group_array(json_object('name', tag_summary.name))
  FROM (
    SELECT summary_tag.name
    FROM thread_tags AS summary_thread_tag
    INNER JOIN tags AS summary_tag
      ON summary_tag.id = summary_thread_tag.tag_id
      AND summary_tag.mailbox_id = summary_thread_tag.mailbox_id
    WHERE summary_thread_tag.thread_id = ${threads.id}
      AND summary_thread_tag.mailbox_id = ${threads.mailboxId}
    ORDER BY summary_tag.normalized_name, summary_tag.id
    LIMIT 100
  ) AS tag_summary
), '[]')`

const foldersJsonProjection = sql<string>`(
  SELECT json_object(${sql.raw(
    (Object.keys(messageInFolderSql) as ThreadFolder[])
      .map((folder) => `'${folder}', max(${messageInFolderSql[folder]})`)
      .join(', '),
  )})
  FROM messages AS m
  WHERE m.thread_id = ${threads.id} AND m.mailbox_id = ${threads.mailboxId}
)`

const threadSummarySelection = {
  archivedAt: threads.archivedAt,
  attachmentCount: attachmentCountProjection,
  foldersJson: foldersJsonProjection,
  id: threads.id,
  lastMessageAt: threads.lastMessageAt,
  lastMessageDirection: threads.lastMessageDirection,
  lastMessagePreview: threads.lastMessagePreview,
  lastSenderAddress: threads.lastSenderAddress,
  mailboxId: threads.mailboxId,
  messageCount: threads.messageCount,
  normalizedSubject: threads.normalizedSubject,
  participantsJson: participantsJsonProjection,
  subject: threads.subject,
  tagsJson: tagsJsonProjection,
  unreadCount: threads.unreadCount,
  workflowState: threads.workflowState,
}

type ThreadFolderFlags = Pick<
  ThreadSummary,
  'hasInbox' | 'hasLowPriority' | 'hasNormal' | 'hasSent' | 'hasSpam' | 'hasStarred' | 'hasTrash'
>

interface ThreadSummaryRow extends Omit<
  ThreadSummary,
  'participants' | 'tags' | keyof ThreadFolderFlags
> {
  foldersJson: string
  participantsJson: string
  tagsJson: string
}

function toThreadPage(rows: ThreadSummaryRow[], limit: number): ThreadPage {
  const items = rows.slice(0, limit).map(toThreadSummary)
  const lastItem = items.at(-1)
  return {
    items,
    nextCursor:
      rows.length > limit && lastItem !== undefined
        ? encodeThreadCursor({ id: lastItem.id, lastMessageAt: lastItem.lastMessageAt })
        : null,
  }
}

function toThreadSummary(row: ThreadSummaryRow): ThreadSummary {
  const { foldersJson, participantsJson, tagsJson, ...summary } = row
  return {
    ...summary,
    ...parseThreadFolders(foldersJson),
    attachmentCount: Number(summary.attachmentCount),
    participants: parseThreadParticipants(participantsJson),
    tags: parseThreadTags(tagsJson),
  }
}

function parseThreadFolders(value: string): ThreadFolderFlags {
  const folders = JSON.parse(value) as Record<ThreadFolder, number | null>
  return {
    hasInbox: folders.inbox === 1,
    hasLowPriority: folders.low_priority === 1,
    hasNormal: folders.all === 1,
    hasSent: folders.sent === 1,
    hasSpam: folders.spam === 1,
    hasStarred: folders.starred === 1,
    hasTrash: folders.trash === 1,
  }
}

function parseThreadParticipants(value: string): ThreadParticipant[] {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid participant projection returned by D1.')
  }
  return parsed.map((participant) => {
    if (
      typeof participant !== 'object' ||
      participant === null ||
      !('address' in participant) ||
      typeof participant.address !== 'string' ||
      !('displayName' in participant) ||
      (participant.displayName !== null && typeof participant.displayName !== 'string')
    ) {
      throw new Error('Invalid participant projection returned by D1.')
    }
    return { address: participant.address, displayName: participant.displayName }
  })
}

function parseThreadTags(value: string): ThreadTagSummary[] {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid tag projection returned by D1.')
  }
  return parsed.map((tag) => {
    if (
      typeof tag !== 'object' ||
      tag === null ||
      !('name' in tag) ||
      typeof tag.name !== 'string'
    ) {
      throw new Error('Invalid tag projection returned by D1.')
    }
    return { name: tag.name }
  })
}

function folderSql(folder: ThreadFolder, table: 't' | 'threads'): string {
  const matches = `EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = ${table}.id AND m.mailbox_id = ${table}.mailbox_id AND ${messageInFolderSql[folder]})`
  return folder === 'archive' ? `${matches} AND NOT (${folderSql('inbox', table)})` : matches
}

function appendFolderSql(clauses: string[], folder: ThreadFolder): void {
  clauses.push(folderSql(folder, 't'))
}

/** Turns user text into bounded literal-prefix FTS terms, never FTS operators. */
export function normalizeFtsQuery(input: string): string {
  const terms = input
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .match(/[\p{L}\p{N}][\p{L}\p{N}@._+-]{0,63}/gu)
    ?.slice(0, 12)
  if (terms === undefined || terms.length === 0) {
    throw new TypeError('Search must contain at least one letter or number.')
  }
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(' AND ')
}

function assertUnixMilliseconds(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Timestamp must be a non-negative Unix millisecond integer.')
  }
}

function changed(result: D1Result<unknown> | undefined): boolean {
  return (result?.meta.changes ?? 0) > 0
}
