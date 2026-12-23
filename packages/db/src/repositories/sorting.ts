import type {
  MessageLabel,
  SortingLabel,
  SortingMode,
  SortingProbabilities,
  SortingTier,
} from '@cloudflare-inbox/contracts/sorting'
import { and, eq, or, sql } from 'drizzle-orm'

import { createInboxDatabase, type InboxDatabase } from '../database'
import { messageLabels, messages, sortingSettings, sortingVersions } from '../schema'

export type SortingResult = Readonly<{ versionId: number }> &
  (
    | Readonly<{
        decidedBy: 'conversation' | 'rule'
        kind: 'settled'
        label: SortingLabel
        tier: SortingTier
      }>
    | Readonly<{
        decidedBy: 'gemini'
        durationMs: number
        inputTokens: number | null
        kind: 'answered'
        label: SortingLabel
        probabilities: SortingProbabilities
        tier: SortingTier
      }>
    | Readonly<{ durationMs: number | null; failure: string; kind: 'failed' }>
  )

export interface LiveSorting {
  mode: SortingMode
  version: { createdAt: number; document: string; id: number; note: string } | null
}

export class SortingRepository {
  readonly #binding: D1Database
  readonly #db: InboxDatabase

  constructor(binding: D1Database) {
    this.#binding = binding
    this.#db = createInboxDatabase(binding)
  }

  async live(): Promise<LiveSorting> {
    const [row] = await this.#db
      .select({ mode: sortingSettings.mode, version: sortingVersions })
      .from(sortingSettings)
      .leftJoin(sortingVersions, eq(sortingVersions.id, sortingSettings.versionId))
      .where(eq(sortingSettings.id, 1))
      .limit(1)
    return row ?? { mode: 'off', version: null }
  }

  async conversation(
    mailboxId: string,
    threadId: string,
  ): Promise<{ hasSupport: boolean; ownerHasWritten: boolean }> {
    const inThread = and(eq(messages.mailboxId, mailboxId), eq(messages.threadId, threadId))
    const [written] = await this.#db
      .select({ id: messages.id })
      .from(messages)
      .where(and(inThread, eq(messages.direction, 'outbound')))
      .limit(1)
    if (written === undefined) return { hasSupport: false, ownerHasWritten: false }
    const [support] = await this.#db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(messageLabels, eq(messageLabels.messageId, messages.id))
      .where(
        and(
          inThread,
          or(
            eq(messageLabels.ownerLabel, 'support'),
            and(sql`${messageLabels.ownerLabel} IS NULL`, eq(messageLabels.label, 'support')),
          ),
        ),
      )
      .limit(1)
    return { hasSupport: support !== undefined, ownerHasWritten: true }
  }

  async markPendingForwardAsSpam(messageId: string, reason: string, now: number): Promise<void> {
    await this.#binding.batch([
      this.#binding
        .prepare(`
          UPDATE message_labels
          SET label = 'spam', decided_by = 'rule', tier = 'hide', support_probability = NULL,
            worth_reading_probability = NULL, low_priority_probability = NULL,
            spam_probability = NULL
          WHERE message_id = ? AND version_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM messages
            WHERE messages.id = message_labels.message_id
              AND messages.forward_state = 'pending' AND messages.forward_attempted_at IS NULL
          )
        `)
        .bind(messageId),
      this.#binding
        .prepare(`
          UPDATE messages
          SET spam_at = ?, spam_reason = ?, inbox = 0, low_priority_at = NULL,
            forward_state = 'not_applicable', retryability = 'not_retryable', updated_at = ?
          WHERE id = ? AND forward_state = 'pending' AND forward_attempted_at IS NULL
        `)
        .bind(now, reason, now, messageId),
    ])
  }
}

export function prepareSortingResultInsert(
  binding: D1Database,
  messageId: string,
  receivedAt: number,
  result: SortingResult,
): D1PreparedStatement {
  const decision = result.kind === 'failed' ? undefined : result
  const answer = result.kind === 'answered' ? result : undefined
  return binding
    .prepare(`
      INSERT INTO message_labels (
        message_id, version_id, label, decided_by, tier, support_probability,
        worth_reading_probability, low_priority_probability, spam_probability, failure,
        duration_ms, input_tokens, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      messageId,
      result.versionId,
      decision?.label ?? null,
      decision?.decidedBy ?? null,
      decision?.tier ?? null,
      answer?.probabilities.support ?? null,
      answer?.probabilities.worth_reading ?? null,
      answer?.probabilities.low_priority ?? null,
      answer?.probabilities.spam ?? null,
      result.kind === 'failed' ? result.failure : null,
      result.kind === 'settled' ? null : result.durationMs,
      answer?.inputTokens ?? null,
      receivedAt,
    )
}

export const messageLabelSelection = {
  messageId: messageLabels.messageId,
  decidedBy: messageLabels.decidedBy,
  label: messageLabels.label,
  lowPriorityProbability: messageLabels.lowPriorityProbability,
  ownerLabel: messageLabels.ownerLabel,
  spamProbability: messageLabels.spamProbability,
  supportProbability: messageLabels.supportProbability,
  versionId: messageLabels.versionId,
  worthReadingProbability: messageLabels.worthReadingProbability,
}

export type MessageLabelRow = Pick<
  typeof messageLabels.$inferSelect,
  keyof typeof messageLabelSelection
>

export function toMessageLabel(row: MessageLabelRow | null): MessageLabel | null {
  const value = row?.ownerLabel ?? row?.label
  if (row === null || value == null) return null
  const { lowPriorityProbability, spamProbability, supportProbability, worthReadingProbability } =
    row
  return {
    decidedBy: row.ownerLabel === null && row.decidedBy !== null ? row.decidedBy : 'owner',
    probabilities:
      supportProbability === null ||
      worthReadingProbability === null ||
      lowPriorityProbability === null ||
      spamProbability === null
        ? null
        : {
            low_priority: lowPriorityProbability,
            spam: spamProbability,
            support: supportProbability,
            worth_reading: worthReadingProbability,
          },
    value,
    versionId: row.versionId,
  }
}
