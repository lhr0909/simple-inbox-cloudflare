import {
  SortingDocumentSchema,
  type SortingDocument,
  type SortingMode,
} from '@cloudflare-inbox/contracts/sorting'
import type { SortingResult } from '@cloudflare-inbox/db'
import {
  buildDecisionRequest,
  decideFromProbabilities,
  matchSenderRule,
  requestDecision,
  tierForRule,
} from '@cloudflare-inbox/mail-core/sorting'

import { logEvent } from '../logging'
import type {
  MailBindings,
  MailDependencies,
  MailStore,
  MailboxRecord,
  NormalizedInboundMessage,
} from '../types'

export type InboundSorting = Readonly<{
  hideAs?: 'low_priority' | 'spam'
  result?: SortingResult
  threadId: string | undefined
}>

type SortingInput = Readonly<{
  blocked: boolean
  dependencies: MailDependencies
  env: MailBindings
  findThread(): Promise<string | undefined>
  mailbox: MailboxRecord
  parsed: NormalizedInboundMessage | undefined
  requestId: string
  store: MailStore
}>

export async function sortInboundEmail(input: SortingInput): Promise<InboundSorting> {
  const threadId = await input.findThread()
  const live = await readLiveSorting(input)
  if (live === undefined) return { threadId }

  const { mode, versionId } = live
  if (input.blocked) {
    return finish(input, mode, threadId, {
      decidedBy: 'rule',
      kind: 'settled',
      label: 'spam',
      tier: 'hide',
      versionId,
    })
  }
  if (input.parsed === undefined) return { threadId }
  if (live.document === undefined) {
    return finish(input, mode, threadId, failed(versionId, 'version_invalid'))
  }
  let decided: Readonly<{ result: SortingResult; threadId: string | undefined }>
  try {
    decided = await decide(input, input.parsed, live.document, versionId, threadId)
  } catch {
    decided = { result: failed(versionId, 'internal_error'), threadId }
  }
  return finish(input, mode, decided.threadId, decided.result)
}

async function decide(
  input: SortingInput,
  parsed: NormalizedInboundMessage,
  document: SortingDocument,
  versionId: number,
  threadId: string | undefined,
): Promise<{ result: SortingResult; threadId: string | undefined }> {
  const label = matchSenderRule(document.senderRules, parsed.from.address)
  if (label !== undefined) {
    return {
      result: {
        decidedBy: 'rule',
        kind: 'settled',
        label,
        tier: tierForRule(label),
        versionId,
      },
      threadId,
    }
  }
  const conversation = await decideByConversation(input, threadId, versionId)
  if (conversation !== undefined) return { result: conversation, threadId }

  const apiKey = input.env.GEMINI_API_KEY?.trim()
  if (!apiKey) return { result: failed(versionId, 'no_key'), threadId }

  const startedAt = input.dependencies.now()
  const outcome = await requestDecision({
    apiKey,
    fetch: input.dependencies.fetch,
    request: buildDecisionRequest(document, {
      attachments: parsed.attachments,
      from: parsed.from,
      mailbox: input.mailbox.address,
      replyTo: parsed.replyTo.map(({ address }) => address),
      subject: parsed.subject,
      text: parsed.text,
    }),
  })
  const durationMs = Math.max(0, input.dependencies.now() - startedAt)

  const latestThreadId = threadId ?? (await input.findThread())
  if (latestThreadId !== threadId) {
    const started = await decideByConversation(input, latestThreadId, versionId)
    if (started !== undefined) return { result: started, threadId: latestThreadId }
  }
  return {
    result:
      outcome.kind === 'failed'
        ? failed(versionId, outcome.failure, durationMs)
        : {
            ...decideFromProbabilities(outcome.probabilities, document.cutoffs),
            decidedBy: 'gemini',
            durationMs,
            inputTokens: outcome.inputTokens,
            kind: 'answered',
            probabilities: outcome.probabilities,
            versionId,
          },
    threadId: latestThreadId,
  }
}

async function decideByConversation(
  input: SortingInput,
  threadId: string | undefined,
  versionId: number,
): Promise<SortingResult | undefined> {
  if (threadId === undefined) return undefined
  const conversation = await input.store.getConversationForSorting(input.mailbox.id, threadId)
  if (!conversation.ownerHasWritten) return undefined
  return {
    decidedBy: 'conversation',
    kind: 'settled',
    label: conversation.hasSupport ? 'support' : 'worth_reading',
    tier: 'show',
    versionId,
  }
}

async function readLiveSorting(input: SortingInput): Promise<
  | Readonly<{
      document: SortingDocument | undefined
      mode: Exclude<SortingMode, 'off'>
      versionId: number
    }>
  | undefined
> {
  try {
    const { mode, version } = await input.store.getLiveSorting()
    if (mode === 'off' || version === null) return undefined
    return { document: parseDocument(version.document), mode, versionId: version.id }
  } catch {
    logFailure(input, 'settings_unreadable')
    return undefined
  }
}

function parseDocument(document: string): SortingDocument | undefined {
  try {
    return SortingDocumentSchema.parse(JSON.parse(document))
  } catch {
    return undefined
  }
}

function finish(
  input: SortingInput,
  mode: Exclude<SortingMode, 'off'>,
  threadId: string | undefined,
  result: SortingResult,
): InboundSorting {
  if (result.kind === 'failed') {
    logFailure(input, result.failure, {
      durationMs: result.durationMs,
      versionId: result.versionId,
    })
    return { result, threadId }
  }
  logEvent(
    'info',
    'mail.sorting.completed',
    { environment: input.env.ENVIRONMENT, outcome: 'completed', requestId: input.requestId },
    {
      decidedBy: result.decidedBy,
      durationMs: result.kind === 'answered' ? result.durationMs : undefined,
      versionId: result.versionId,
    },
  )
  if (mode === 'watch' || result.tier !== 'hide') return { result, threadId }
  return { hideAs: result.label === 'spam' ? 'spam' : 'low_priority', result, threadId }
}

function failed(
  versionId: number,
  failure: string,
  durationMs: number | null = null,
): SortingResult {
  return { durationMs, failure, kind: 'failed', versionId }
}

function logFailure(
  input: SortingInput,
  code: string,
  fields: Readonly<Record<string, number | null>> = {},
): void {
  logEvent(
    'warn',
    'mail.sorting.failed',
    { environment: input.env.ENVIRONMENT, outcome: 'failed', requestId: input.requestId },
    { ...fields, code },
  )
}
