import { describe, expect, it } from 'vitest'

import { ThreadListResponseSchema } from '@cloudflare-inbox/contracts/threads'

import { createPreviewInboxData } from './preview-data'
import {
  applyBulkMove,
  applyOptimisticThreadStates,
  appendThreadPage,
  clampPaneSize,
  filterThreads,
  inboundReplyTargets,
  initials,
  messageDeliveryPresentation,
  replySubject,
  threadMatchesFolder,
} from './inbox-model'

const data = createPreviewInboxData()

describe('inbox presentation model', () => {
  it('keeps archived state independent from unread state', () => {
    const archived = data.threads.find((thread) => thread.archivedAt !== null)
    expect(archived).toBeDefined()
    expect(archived && threadMatchesFolder(archived, 'archive')).toBe(true)
  })

  it('filters inbox without including archived threads', () => {
    const results = filterThreads(data.threads, 'inbox', false, '')
    expect(results).toHaveLength(5)
    expect(results.every((thread) => thread.archivedAt === null)).toBe(true)
  })

  it('searches subject, preview, address, and display name case-insensitively', () => {
    expect(filterThreads(data.threads, 'all', false, 'MAYA')).toHaveLength(1)
    expect(filterThreads(data.threads, 'all', false, 'routing@example.test')).toHaveLength(1)
    expect(filterThreads(data.threads, 'all', false, 'production checks')).toHaveLength(1)
  })

  it('applies unread filtering after folder filtering', () => {
    const results = filterThreads(data.threads, 'all', true, '')
    expect(results).toHaveLength(2)
    expect(results.every((thread) => thread.unreadCount > 0)).toBe(true)
  })

  it('builds stable two-character fallbacks', () => {
    expect(initials('Maya Chen')).toBe('MC')
    expect(initials('routing@example.test')).toBe('R')
    expect(initials('')).toBe('?')
  })

  it('projects reversible read and archive state without mutating server data', () => {
    const selected = data.selectedThread
    expect(selected).not.toBeNull()
    if (selected === null) return

    const readAt = '2026-08-01T06:30:00.000Z'
    const projected = applyOptimisticThreadStates(data, {
      [selected.thread.id]: { archivedAt: readAt, readAt, unreadCount: 0 },
    })

    expect(projected.selectedThread?.thread).toMatchObject({ archivedAt: readAt, unreadCount: 0 })
    expect(
      projected.selectedThread?.messages
        .filter((message) => message.direction === 'inbound')
        .every((message) => message.readAt !== null),
    ).toBe(true)
    expect(projected.mailboxes[0]?.counts).toMatchObject({
      all: 18,
      inbox: 17,
      archive: 8,
      unread: 2,
    })
    expect(selected.thread).toMatchObject({ archivedAt: null, unreadCount: 1 })
  })

  it('uses unread-message totals and reapplies active list membership optimistically', () => {
    const thread = data.threads.find((item) => item.unreadCount === 2)
    expect(thread).toBeDefined()
    if (thread === undefined) return

    const projected = applyOptimisticThreadStates(
      data,
      { [thread.id]: { unreadCount: 0 } },
      { folder: 'all', unreadOnly: true },
    )

    expect(projected.threads.some((item) => item.id === thread.id)).toBe(false)
    expect(projected.mailboxes[0]?.counts.unread).toBe(data.mailboxes[0]!.counts.unread - 2)
  })

  it('reads an unread email outside the Inbox without lowering the Inbox unread count', () => {
    const [summary] = data.threads.filter((thread) => thread.unreadCount === 2)
    for (const hidden of [{ hasLowPriority: true }, { hasNormal: false, hasSpam: true }]) {
      const thread = { ...summary!, archivedAt: null, hasInbox: false, ...hidden }
      const projected = applyOptimisticThreadStates(
        { ...data, threads: [thread] },
        { [thread.id]: { unreadCount: 0 } },
      )
      expect(projected.threads[0]?.unreadCount).toBe(0)
      expect(projected.mailboxes[0]?.counts).toEqual(data.mailboxes[0]!.counts)
    }
  })

  it('moves a Low priority conversation to the Inbox with its counts and its mark', () => {
    const { messages, thread } = data.selectedThread!
    const hidden = { ...thread, hasInbox: false, hasLowPriority: true }
    const before = {
      ...data,
      mailboxes: data.mailboxes.map((mailbox) => ({
        ...mailbox,
        counts: { ...mailbox.counts, low_priority: 1 },
      })),
      selectedThread: {
        messages: messages.map((message) => ({
          ...message,
          lowPriorityAt: message.direction === 'inbound' ? message.sentAt : null,
        })),
        thread: hidden,
      },
      threads: [hidden],
    }
    const projected = applyOptimisticThreadStates(
      before,
      { [thread.id]: { archivedAt: null, unreadCount: 1 } },
      { folder: 'low_priority', unreadOnly: false },
    )
    expect(projected.threads).toEqual([])
    expect(projected.selectedThread?.thread).toMatchObject({
      hasInbox: true,
      hasLowPriority: false,
    })
    expect(
      projected.selectedThread?.messages.every(({ lowPriorityAt }) => lowPriorityAt === null),
    ).toBe(true)
    const { counts } = data.mailboxes[0]!
    expect(projected.mailboxes[0]?.counts).toMatchObject({
      all: counts.all,
      inbox: counts.inbox + 1,
      low_priority: 0,
      unread: counts.unread + 1,
    })
  })

  describe('moving a conversation with sorted spam and a Low priority reply', () => {
    const { messages, thread } = data.selectedThread!
    const at = '2026-08-01T02:00:00.000Z'
    const hidden = {
      ...thread,
      hasInbox: false,
      hasLowPriority: true,
      hasNormal: true,
      hasSpam: true,
      hasTrash: true,
    }
    const mixed = messages.map((message, index) => ({
      ...message,
      inbox: false,
      lowPriorityAt: index === 2 ? at : null,
      spamAt: index === 0 ? at : null,
      spamReason: index === 0 ? 'sorting' : null,
      trashedAt: index === 1 ? at : null,
    }))
    const counts = { ...data.mailboxes[0]!.counts, low_priority: 1, spam: 1, trash: 1 }
    const before = {
      ...data,
      mailboxes: data.mailboxes.map((mailbox) => ({ ...mailbox, counts })),
      selectedThread: { messages: mixed, thread: hidden },
      threads: [hidden],
    }

    it('to the Inbox clears every mark, as the server does', () => {
      const projected = applyOptimisticThreadStates(before, { [thread.id]: { archivedAt: null } })
      const flags = {
        archivedAt: null,
        hasInbox: true,
        hasLowPriority: false,
        hasNormal: true,
        hasSpam: false,
        hasTrash: false,
      }
      expect(projected.threads[0]).toMatchObject(flags)
      expect(projected.selectedThread?.thread).toMatchObject(flags)
      expect(projected.selectedThread?.messages).toEqual(
        mixed.map((message) => ({
          ...message,
          inbox: true,
          lowPriorityAt: null,
          spamAt: null,
          spamReason: null,
          trashedAt: null,
        })),
      )
      expect(projected.mailboxes[0]?.counts).toMatchObject({
        all: counts.all,
        inbox: counts.inbox + 1,
        low_priority: 0,
        spam: 0,
        trash: 0,
      })
    })

    it('to the archive clears Low priority and keeps Spam and Trash', () => {
      const projected = applyOptimisticThreadStates(before, { [thread.id]: { archivedAt: at } })
      expect(projected.selectedThread?.thread).toMatchObject({
        archivedAt: at,
        hasInbox: false,
        hasLowPriority: false,
        hasNormal: true,
        hasSpam: true,
        hasTrash: true,
      })
      expect(projected.selectedThread?.messages).toEqual(
        mixed.map((message) => ({ ...message, inbox: false, lowPriorityAt: null })),
      )
      expect(projected.mailboxes[0]?.counts).toMatchObject({
        inbox: counts.inbox,
        low_priority: 0,
        spam: 1,
        trash: 1,
      })
    })

    it('from Spam alone counts it in All Mail again', () => {
      const spam = { ...hidden, hasLowPriority: false, hasNormal: false, hasTrash: false }
      const projected = applyOptimisticThreadStates(
        { ...before, selectedThread: null, threads: [spam] },
        { [thread.id]: { archivedAt: null } },
        { folder: 'spam', unreadOnly: false },
      )
      expect(projected.threads).toEqual([])
      expect(projected.mailboxes[0]?.counts).toMatchObject({
        all: counts.all + 1,
        inbox: counts.inbox + 1,
        spam: 0,
      })
    })
  })

  it('lists every inbound message as an explicit reply target', () => {
    expect(
      inboundReplyTargets(data.selectedThread?.messages ?? []).map((message) => message.id),
    ).toEqual(['019b08e0-3000-7000-8000-000000000001', '019b08e0-3000-7000-8000-000000000003'])
  })

  it('clamps keyboard and pointer resizing to usable pane bounds', () => {
    expect(clampPaneSize(100, 220, 360)).toBe(220)
    expect(clampPaneSize(280, 220, 360)).toBe(280)
    expect(clampPaneSize(900, 220, 360)).toBe(360)
  })

  it('appends cursor pages without duplicating overlapping summaries', () => {
    const page = ThreadListResponseSchema.parse({
      items: [data.threads[0]!, { ...data.threads[1]!, id: data.threads[5]!.id }],
      nextCursor: 'next_cursor_value_1234',
    })
    const projected = appendThreadPage(
      { ...data, threads: data.threads.slice(0, 1), nextCursor: 'prior_cursor_value_1234' },
      page,
    )

    expect(projected.threads.map((thread) => thread.id)).toEqual([
      data.threads[0]!.id,
      data.threads[5]!.id,
    ])
    expect(projected.nextCursor).toBe('next_cursor_value_1234')
  })

  it('never presents unknown delivery as sent and surfaces forwarding failures safely', () => {
    expect(
      messageDeliveryPresentation({
        direction: 'outbound',
        failure: {
          retryability: 'manual_confirmation_required',
          safeErrorCode: 'provider_outcome_unknown',
        },
        forwardState: 'not_applicable',
        sendState: 'unknown',
      }),
    ).toMatchObject({
      label: 'Delivery unknown',
      notice:
        'Delivery could not be confirmed. Do not retry automatically; confirm the outcome with the recipient or provider first. Reference: provider_outcome_unknown.',
      variant: 'destructive',
    })
    expect(
      messageDeliveryPresentation({
        direction: 'inbound',
        failure: { retryability: 'not_retryable', safeErrorCode: 'forward_rejected' },
        forwardState: 'failed',
        sendState: 'not_applicable',
      }),
    ).toMatchObject({
      label: 'Forward failed',
      notice:
        'Forwarding failed. The message remains safely available in this inbox. Reference: forward_rejected.',
    })
  })

  it('bounds reply subjects', () => {
    expect(replySubject('RE: Existing subject')).toBe('RE: Existing subject')
    expect(replySubject('x'.repeat(998))).toHaveLength(998)
  })
})

describe('bulk move reconciliation', () => {
  it('drops only moved rows and keeps every loaded page and the cursor', () => {
    const [first, second, third] = data.threads
    const loaded = { ...data, nextCursor: 'next-page-cursor' }
    const result = applyBulkMove(loaded, new Set([second!.id]), [])
    expect(result.threads.map((thread) => thread.id)).toEqual(
      data.threads.filter((thread) => thread.id !== second!.id).map((thread) => thread.id),
    )
    expect(result.threads).toContain(first)
    expect(result.threads).toContain(third)
    expect(result.nextCursor).toBe('next-page-cursor')
  })

  it('reinserts undone rows in list order without duplicating visible ones', () => {
    const ordered = applyBulkMove(data, new Set(), [])
    const [first, second] = ordered.threads
    const moved = applyBulkMove(ordered, new Set([first!.id, second!.id]), [])
    const undone = applyBulkMove(moved, new Set(), [second!, first!, ordered.threads[2]!])
    expect(undone.threads.map((thread) => thread.id)).toEqual(
      ordered.threads.map((thread) => thread.id),
    )
  })
})
