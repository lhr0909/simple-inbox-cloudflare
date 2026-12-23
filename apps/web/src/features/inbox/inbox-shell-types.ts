import type { MailboxSettings, PatchMailboxRequest } from '@cloudflare-inbox/contracts/mailboxes'
import type { SendResponse } from '@cloudflare-inbox/contracts/send'
import type { CreateSpamRule } from '@cloudflare-inbox/contracts/spam'
import type { ThreadSummary } from '@cloudflare-inbox/contracts/threads'

import type { InboxData, InboxQuery, NewMessageDraft, ReplyDraft } from './inbox-types'

export type BulkMoveLocation = 'inbox' | 'trash' | 'spam' | 'restore' | 'not_spam'

export type BulkMoveResult = Readonly<{ succeeded: readonly string[]; failed: readonly string[] }>

type QueryChangeOptions = Readonly<{ replace?: boolean }>

export type InboxShellProps = Readonly<{
  data: InboxData
  query: InboxQuery
  busy?: boolean
  refreshing?: boolean
  loadingMore?: boolean
  detailLoading?: boolean
  detailError?: string | null
  onRetryThread?: () => void
  error?: string | null
  onQueryChange?: (
    update: Partial<InboxQuery>,
    options?: QueryChangeOptions,
  ) => Promise<void> | void
  onSelectThread?: (threadId: string) => Promise<void> | void
  onBack?: () => Promise<void> | void
  onRefresh?: () => Promise<boolean> | boolean
  onLoadMore?: () => Promise<void> | void
  onMessageState?: (
    threadId: string,
    patch: import('@cloudflare-inbox/contracts/threads').PatchMessageState,
  ) => Promise<void>
  onBulkMove?: (
    threadIds: readonly string[],
    location: BulkMoveLocation,
    restore?: readonly ThreadSummary[],
  ) => Promise<BulkMoveResult>
  onArchiveThread?: (threadId: string, archived: boolean) => Promise<void> | void
  onBlockMailbox?: (address: string) => Promise<void>
  onSpamRulesChange?: () => Promise<void>
  onSpam?: (threadId: string, rule: CreateSpamRule) => Promise<void>
  onReply?: (threadId: string, draft: ReplyDraft) => Promise<SendResponse>
  onCompose?: (mailboxId: string, draft: NewMessageDraft) => Promise<SendResponse>
  onSignOut?: () => Promise<void> | void
  onCreateMailbox?: (address: string, forwardTo: string | null) => Promise<MailboxSettings>
  onUpdateMailbox?: (mailboxId: string, patch: PatchMailboxRequest) => Promise<MailboxSettings>
}>
