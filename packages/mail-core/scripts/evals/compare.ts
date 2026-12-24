import type { SortingDocument } from '@cloudflare-inbox/contracts/sorting'

import {
  buildDecisionRequest,
  decideFromProbabilities,
  matchSenderRule,
  requestDecision,
  tierForRule,
  type SortingDecision,
} from '../../src/sorting'
import { createdAt, openInbox, receivedEmails, type Inbox, type ReceivedEmail } from './inbox'
import {
  EvalsError,
  TIME_LIMIT_MS,
  counted,
  mapInParallel,
  setting,
  tryRepeatedly,
  type EvalsIo,
  type Failed,
} from './io'
import { isReal, type ListEntry } from './list'

const GIVE_UP_AFTER = 10

export const NOT_ASKED = 'not_asked'
export const VERSIONS = ['live', 'new'] as const
export type Version = (typeof VERSIONS)[number]

const UNPARSED = { kind: 'unsorted', label: 'no label', tier: 'show' } as const

export type Decided =
  | (SortingDecision & Readonly<{ kind: 'settled'; settledBy: 'conversation' | 'rule' }>)
  | (SortingDecision & Readonly<{ inputTokens: number | null; junk: number; kind: 'answered' }>)
  | typeof UNPARSED
export type Outcome = Decided | Failed

type Selected = Readonly<{
  email: ReceivedEmail
  entry: ListEntry | undefined
  isInPeriod: boolean
}>
export type Compared = Selected & Readonly<{ outcomes: Readonly<Record<Version, Outcome>> }>

export type Period = Readonly<{ after: number; until: number }>

type UnreadableEntry = ListEntry & Readonly<{ failure: string }>

export type Comparison = Readonly<{
  blockedInPeriod: number
  emails: readonly Compared[]
  unreadable: readonly UnreadableEntry[]
}>

export async function compareVersions(
  io: EvalsIo,
  input: Readonly<{
    documents: Readonly<Record<Version, SortingDocument>>
    entries: readonly ListEntry[]
    period: Period
  }>,
): Promise<Comparison> {
  if (!input.entries.some(({ label }) => isReal(label))) {
    throw new EvalsError('The list has no real mail, so this run could not reject anything.')
  }
  const apiKey = setting(io, 'GEMINI_API_KEY')
  const { blockedInPeriod, selected, unreadable } = await selectEmails(io, input)

  io.warn(`Sorting ${counted(selected.length, 'email')} with two versions.`)
  let unanswered = 0
  const decide = async (version: Version, email: ReceivedEmail): Promise<Outcome> => {
    const document = input.documents[version]
    const settled = settle(document, email)
    if (settled !== undefined) return settled
    if (unanswered >= GIVE_UP_AFTER) return { failure: NOT_ASKED, kind: 'failed' }
    const outcome = await ask(io, apiKey, document, email)
    if (outcome.kind === 'failed') unanswered += 1
    return outcome
  }
  const tasks = selected.flatMap(({ email }) => VERSIONS.map((version) => ({ email, version })))
  const outcomes = await mapInParallel(tasks, ({ email, version }) => decide(version, email))
  return {
    blockedInPeriod,
    emails: selected.map((item, index) => ({
      ...item,
      outcomes: { live: outcomes[index * 2]!, new: outcomes[index * 2 + 1]! },
    })),
    unreadable,
  }
}

async function selectEmails(
  io: EvalsIo,
  { entries, period }: Readonly<{ entries: readonly ListEntry[]; period: Period }>,
) {
  const inbox = await openInbox(io)
  const entryById = new Map(entries.map((entry) => [entry.messageId, entry]))
  const { emails: listed, failures } = await readListed(inbox, entries)
  const recent = await readPeriod(io, inbox, period)

  const received = recent.filter(
    ({ receivedAt }) => receivedAt > period.after && receivedAt <= period.until,
  )
  const inPeriod = new Set(
    received.filter(({ blocked }) => !blocked).map(({ messageId }) => messageId),
  )
  const emailById = new Map(
    [...listed, ...received]
      .filter(({ messageId }) => inPeriod.has(messageId) || entryById.has(messageId))
      .map((email) => [email.messageId, email]),
  )
  return {
    blockedInPeriod: received.length - inPeriod.size,
    selected: [...emailById.values()]
      .toSorted((left, right) => (left.messageId < right.messageId ? -1 : 1))
      .map(
        (email): Selected => ({
          email,
          entry: entryById.get(email.messageId),
          isInPeriod: inPeriod.has(email.messageId),
        }),
      ),
    unreadable: entries
      .filter(({ messageId }) => !emailById.has(messageId))
      .map((entry) => ({
        ...entry,
        failure: failures.get(entry.threadId) ?? 'not_in_this_conversation',
      })),
  }
}

async function readListed(inbox: Inbox, entries: readonly ListEntry[]) {
  const failures = new Map<string, string>()
  const ids = [...new Set(entries.map(({ threadId }) => threadId))]
  const emails = await mapInParallel(ids, async (id) => {
    const conversation = await inbox.conversation(id)
    if (!('failure' in conversation)) return receivedEmails(conversation)
    failures.set(id, conversation.failure)
    return []
  })
  return { emails: emails.flat(), failures }
}

async function readPeriod(
  io: EvalsIo,
  inbox: Inbox,
  { after, until }: Period,
): Promise<ReceivedEmail[]> {
  const ids = (await inbox.listConversations())
    .filter(({ id, messageCount }) => {
      const startedAt = createdAt(id)
      return startedAt <= until && (startedAt > after || messageCount > 1)
    })
    .map(({ id }) => id)
  io.warn(`Reading ${counted(ids.length, 'conversation')}.`)
  return (await inbox.conversations(ids)).flatMap(receivedEmails)
}

function settle(document: SortingDocument, email: ReceivedEmail): Decided | undefined {
  if (email.isUnparsed) return UNPARSED
  const ruled = matchSenderRule(document.senderRules, email.content.from.address)
  if (ruled !== undefined) {
    return { kind: 'settled', label: ruled, settledBy: 'rule', tier: tierForRule(ruled) }
  }
  if (email.labelOfConversation === undefined) return undefined
  return {
    kind: 'settled',
    label: email.labelOfConversation,
    settledBy: 'conversation',
    tier: 'show',
  }
}

async function ask(
  io: EvalsIo,
  apiKey: string,
  document: SortingDocument,
  email: ReceivedEmail,
): Promise<Outcome> {
  const request = buildDecisionRequest(document, email.content)
  const outcome = await tryRepeatedly(io, () =>
    requestDecision({
      apiKey,
      fetch: (url, init) => io.fetch(url, init),
      request,
      timeLimitMs: TIME_LIMIT_MS,
    }),
  )
  if (outcome.kind === 'failed') return outcome
  const { inputTokens, probabilities } = outcome
  return {
    ...decideFromProbabilities(probabilities, document.cutoffs),
    inputTokens,
    junk: probabilities.spam + probabilities.low_priority,
    kind: 'answered',
  }
}
