import {
  MailboxSettingsSchema,
  MailboxSummarySchema,
  MessageSchema,
  SortingDocumentSchema,
  SortingQueueItemSchema,
  ThreadDetailResponseSchema,
  ThreadSummarySchema,
  type MailboxSettings,
  type MailboxSummary,
  type Message,
  type SortingQueueItem,
  type SortingResponse,
  type ThreadDetailResponse,
  type ThreadFolder,
  type ThreadSummary,
} from '@cloudflare-inbox/contracts'
import type {
  LiveSorting,
  MailboxSettings as DatabaseMailboxSettings,
  MailboxSummary as DatabaseMailboxSummary,
  SortingQueueItem as DatabaseSortingQueueItem,
  ThreadDetailProjection,
  ThreadFolder as DatabaseThreadFolder,
  ThreadSummary as DatabaseThreadSummary,
} from '@cloudflare-inbox/db'

import { isoDate } from './http'

export function projectMailboxSummary(mailbox: DatabaseMailboxSummary): MailboxSummary {
  return MailboxSummarySchema.parse({
    address: mailbox.address,
    counts: {
      all: mailbox.activeCount,
      archive: mailbox.archiveCount,
      inbox: mailbox.inboxCount,
      starred: mailbox.starredCount,
      low_priority: mailbox.lowPriorityCount,
      spam: mailbox.spamCount,
      trash: mailbox.trashCount,
      sent: mailbox.sentCount,
      unread: mailbox.unreadCount,
    },
    createdAt: isoDate(mailbox.createdAt),
    forwardTo: mailbox.forwardTo,
    forwardHtml: mailbox.forwardHtml,
    forwardSent: mailbox.forwardSent,
    renderHtml: mailbox.renderHtml,
    whitelisted: mailbox.whitelisted,
    blocked: mailbox.blocked,
    id: mailbox.id,
    senderAlias: mailbox.senderAlias,
    updatedAt: isoDate(mailbox.updatedAt),
  })
}

export function projectMailboxSettings(mailbox: DatabaseMailboxSettings): MailboxSettings {
  return MailboxSettingsSchema.parse({
    address: mailbox.address,
    forwardTo: mailbox.forwardTo,
    forwardHtml: mailbox.forwardHtml,
    forwardSent: mailbox.forwardSent,
    renderHtml: mailbox.renderHtml,
    whitelisted: mailbox.whitelisted,
    blocked: mailbox.blocked,
    id: mailbox.id,
    senderAlias: mailbox.senderAlias,
    updatedAt: isoDate(mailbox.updatedAt),
  })
}

export function projectThreadSummary(thread: DatabaseThreadSummary): ThreadSummary {
  return ThreadSummarySchema.parse({
    archivedAt: thread.archivedAt === null ? null : isoDate(thread.archivedAt),
    attachmentCount: thread.attachmentCount,
    id: thread.id,
    lastMessageAt: isoDate(thread.lastMessageAt),
    lastMessageDirection: thread.lastMessageDirection,
    mailboxId: thread.mailboxId,
    messageCount: thread.messageCount,
    participants: thread.participants,
    preview: thread.lastMessagePreview,
    subject: thread.subject,
    tags: thread.tags,
    unreadCount: thread.unreadCount,
    hasInbox: thread.hasInbox,
    hasSent: thread.hasSent,
    hasStarred: thread.hasStarred,
    hasLowPriority: thread.hasLowPriority,
    hasSpam: thread.hasSpam,
    hasTrash: thread.hasTrash,
    hasNormal: thread.hasNormal,
  })
}

export function projectThreadDetail(detail: ThreadDetailProjection): ThreadDetailResponse {
  const messages = detail.messages.map(projectMessage)
  return ThreadDetailResponseSchema.parse({
    messages,
    thread: projectThreadSummary(detail.thread),
  })
}

export function projectMessage(message: ThreadDetailProjection['messages'][number]): Message {
  return MessageSchema.parse({
    attachments: message.attachments,
    direction: message.direction,
    failure: message.failure,
    forwardState: message.forwardState,
    from: message.from,
    htmlBody: message.htmlBody,
    htmlPolicy: message.htmlPolicy,
    id: message.id,
    inReplyTo: message.inReplyTo,
    internetMessageId: message.internetMessageId,
    mailboxId: message.mailboxId,
    preview: message.preview,
    rawAvailable: message.rawAvailable,
    rawSize: message.rawSize,
    inbox: message.inbox,
    starredAt: message.starredAt === null ? null : isoDate(message.starredAt),
    trashedAt: message.trashedAt === null ? null : isoDate(message.trashedAt),
    spamAt: message.spamAt === null ? null : isoDate(message.spamAt),
    spamReason: message.spamReason,
    lowPriorityAt: message.lowPriorityAt === null ? null : isoDate(message.lowPriorityAt),
    label: message.label,
    readAt: message.readAt === null ? null : isoDate(message.readAt),
    receivedAt: message.receivedAt === null ? null : isoDate(message.receivedAt),
    recipients: message.recipients,
    references: message.references,
    sendState: message.sendState,
    sentAt: isoDate(message.sentAt),
    subject: message.subject,
    textBody: message.textBody ?? '',
    threadId: message.threadId,
  })
}

export function projectSorting(live: LiveSorting): SortingResponse {
  return {
    mode: live.mode,
    version:
      live.version === null
        ? null
        : {
            createdAt: isoDate(live.version.createdAt),
            document: SortingDocumentSchema.parse(JSON.parse(live.version.document)),
            id: live.version.id,
            note: live.version.note,
          },
  }
}

export function projectSortingQueueItem(item: DatabaseSortingQueueItem): SortingQueueItem {
  return SortingQueueItemSchema.parse({ ...item, receivedAt: isoDate(item.receivedAt) })
}

export function databaseFolder(folder: ThreadFolder): DatabaseThreadFolder {
  return folder
}
