import type { SortingTier } from '@cloudflare-inbox/contracts/sorting'

import {
  NOT_ASKED,
  VERSIONS,
  type Compared,
  type Comparison,
  type Decided,
  type Outcome,
  type Version,
} from './compare'
import { counted } from './io'
import { isHeldBack, isReal, type Decider } from './list'

const USD_PER_MILLION_TOKENS = 0.1
const PLACES = {
  check: 'to check',
  hide: 'hidden',
  show: 'shown',
} as const satisfies Record<SortingTier, string>
const TIERS = ['hide', 'check', 'show'] as const

export type Report = Readonly<{ exitCode: 0 | 1 | 2; lines: readonly string[] }>

type Change = Compared & Readonly<{ outcomes: Readonly<{ live: Decided; new: Decided }> }>

export function writeReport(comparison: Comparison): Report {
  const listed = comparison.emails.filter(isListed)
  const heldBack = comparison.emails.filter((email) => !isListed(email))
  const changes = listed.filter(isChange)
  const verdict = decideVerdict(comparison, changes.length)
  return {
    exitCode: verdict.exitCode,
    lines: [
      ...judgedMail(comparison.emails),
      '',
      ...mailOfPeriod(comparison),
      '',
      ...changedEmails(changes, heldBack.filter(isChange)),
      '',
      ...missing(comparison),
      verdict.line,
    ],
  }
}

function judgedMail(emails: readonly Compared[]): string[] {
  const lines = [
    row('JUDGED MAIL', ['real mail', '', '', 'junk', '', '']),
    row(
      '',
      [...TIERS, ...TIERS].map((tier) => PLACES[tier]),
    ),
  ]
  for (const decider of ['owner', 'agent'] as const) {
    for (const part of ['open', 'held back'] as const) {
      const judged = emails.filter(
        ({ email, entry }) =>
          entry?.decidedBy === decider && isHeldBack(email.messageId) === (part === 'held back'),
      )
      for (const version of VERSIONS) {
        const cells = [true, false].flatMap((real) =>
          TIERS.map(
            (tier) =>
              judged.filter(
                ({ entry, outcomes }) =>
                  entry !== undefined &&
                  isReal(entry.label) === real &&
                  tierOf(outcomes[version]) === tier,
              ).length,
          ),
        )
        lines.push(row(`${decider}, ${part}, ${version}`, cells))
      }
    }
  }
  return lines
}

function mailOfPeriod({ blockedInPeriod, emails }: Comparison): string[] {
  const inPeriod = emails.filter(({ isInPeriod }) => isInPeriod)
  const everyCall = VERSIONS.flatMap((version) => callsOf(emails, version))
  const withoutTokens = everyCall.filter(({ inputTokens }) => inputTokens === null).length
  return [
    row('ALL MAIL OF THE PERIOD', [
      'emails',
      'blocked',
      ...TIERS.map((tier) => PLACES[tier]),
      'calls',
      'USD',
    ]),
    ...VERSIONS.map((version) => {
      const calls = callsOf(inPeriod, version)
      return row(version, [
        inPeriod.length + blockedInPeriod,
        blockedInPeriod,
        ...TIERS.map(
          (tier) => inPeriod.filter(({ outcomes }) => tierOf(outcomes[version]) === tier).length,
        ),
        calls.length,
        dollars(calls),
      ])
    }),
    `This run, with the list: ${counted(everyCall.length, 'answer')} from Gemini, ${dollars(everyCall)} USD.`,
    ...(withoutTokens === 0
      ? []
      : [
          `${counted(withoutTokens, 'answer')} came without a token count and cost more than shown.`,
        ]),
  ]
}

function changedEmails(changes: readonly Change[], heldBack: readonly Change[]): string[] {
  const groups = [
    {
      changes: changes.filter(hidesRealMail),
      title: 'Real mail that only the new version hides',
    },
    {
      changes: changes.filter((change) => !hidesRealMail(change) && isNewlyHidden(change)),
      title: 'Other mail that only the new version hides',
    },
    {
      changes: changes.filter((change) => !isNewlyHidden(change)),
      title: 'Other changes',
    },
  ]
  return [
    `CHANGES: ${counted(changes.length, 'email')}`,
    ...groups.flatMap((group) => [
      `${group.title}: ${group.changes.length}`,
      ...group.changes.map(describeChange),
    ]),
    `Held back, not listed: ${counted(heldBack.length, 'email')}, ${heldBack.filter(hidesRealMail).length} of them real mail that only the new version hides`,
  ]
}

function describeChange({ email, entry, outcomes }: Change): string {
  const judged = entry === undefined ? 'not judged' : `${entry.label} by ${entry.decidedBy}`
  return `  message ${email.messageId}  conversation ${email.threadId}  ${judged}  live: ${describe(outcomes.live)}  new: ${describe(outcomes.new)}`
}

function describe(outcome: Decided): string {
  if (outcome.kind === 'unsorted') return `${outcome.label}, ${PLACES[outcome.tier]}`
  const how =
    outcome.kind === 'settled'
      ? `by ${outcome.settledBy}`
      : `${(outcome.junk * 100).toFixed(1)}% junk`
  return `${outcome.label}, ${PLACES[outcome.tier]}, ${how}`
}

function missing({ emails, unreadable }: Comparison): string[] {
  const unanswered = emails.filter(({ outcomes }) => failuresOf(outcomes).length > 0)
  const asked = unanswered.filter(({ outcomes }) =>
    failuresOf(outcomes).some((failure) => failure !== NOT_ASKED),
  )
  return [
    ...missingGroup(
      'NO ANSWER FROM GEMINI',
      asked.map(({ email, outcomes }) => ({
        ...email,
        why: [...new Set(failuresOf(outcomes))].join(', '),
      })),
    ),
    ...(unanswered.length === asked.length
      ? []
      : [`Not asked after that: ${counted(unanswered.length - asked.length, 'email')}`, '']),
    ...missingGroup(
      'LIST ENTRIES THAT CANNOT BE READ',
      unreadable.map((entry) => ({ ...entry, why: entry.failure })),
    ),
  ]
}

function missingGroup(
  title: string,
  items: readonly Readonly<{ messageId: string; threadId: string; why: string }>[],
): string[] {
  if (items.length === 0) return []
  const open = items.filter(({ messageId }) => !isHeldBack(messageId))
  return [
    `${title}: ${items.length}`,
    ...open.map(
      ({ messageId, threadId, why }) => `  message ${messageId}  conversation ${threadId}  ${why}`,
    ),
    `Held back, not listed: ${items.length - open.length}`,
    '',
  ]
}

function decideVerdict({ emails, unreadable }: Comparison, listedChanges: number) {
  const unanswered = emails.filter(({ outcomes }) => failuresOf(outcomes).length > 0).length
  if (unanswered + unreadable.length > 0) {
    return {
      exitCode: 1,
      line: `NO VERDICT: ${counted(unanswered, 'email')} got no answer and ${counted(unreadable.length, 'list entry', 'list entries')} cannot be read.`,
    } as const
  }
  const worse = (['owner', 'agent'] as const).flatMap((decider) => {
    const live = hiddenReal(emails, decider, 'live')
    const next = hiddenReal(emails, decider, 'new')
    return next > live ? [`${next} instead of ${live} judged by the ${decider}`] : []
  })
  if (worse.length > 0) {
    return {
      exitCode: 2,
      line: `REJECT: the new version hides more real mail than the live one, ${worse.join(' and ')}.`,
    } as const
  }
  return {
    exitCode: 0,
    line: `NOT REJECTED: the new version does not hide more real mail than the live one. This is not a go. ${listedChanges === 0 ? 'No listed email changes.' : `The owner must first see the ${counted(listedChanges, 'listed email')}.`}`,
  } as const
}

function hiddenReal(emails: readonly Compared[], decider: Decider, version: Version): number {
  return emails.filter(
    ({ entry, outcomes }) =>
      entry?.decidedBy === decider && isReal(entry.label) && tierOf(outcomes[version]) === 'hide',
  ).length
}

function hidesRealMail(change: Change): boolean {
  return change.entry !== undefined && isReal(change.entry.label) && isNewlyHidden(change)
}

function isNewlyHidden({ outcomes }: Change): boolean {
  return outcomes.new.tier === 'hide' && outcomes.live.tier !== 'hide'
}

function isChange(item: Compared): item is Change {
  const { live, new: next } = item.outcomes
  return (
    live.kind !== 'failed' &&
    next.kind !== 'failed' &&
    (live.label !== next.label || live.tier !== next.tier)
  )
}

function isListed({ email, entry }: Compared): boolean {
  return entry === undefined || !isHeldBack(email.messageId)
}

function tierOf(outcome: Outcome): SortingTier | undefined {
  return outcome.kind === 'failed' ? undefined : outcome.tier
}

function failuresOf(outcomes: Compared['outcomes']): string[] {
  return VERSIONS.flatMap((version) => {
    const outcome = outcomes[version]
    return outcome.kind === 'failed' ? [outcome.failure] : []
  })
}

function callsOf(emails: readonly Compared[], version: Version) {
  return emails.flatMap(({ outcomes }) => {
    const outcome = outcomes[version]
    return outcome.kind === 'answered' ? [outcome] : []
  })
}

function dollars(calls: readonly Readonly<{ inputTokens: number | null }>[]): string {
  const tokens = calls.reduce((total, { inputTokens }) => total + (inputTokens ?? 0), 0)
  return ((tokens / 1_000_000) * USD_PER_MILLION_TOKENS).toFixed(4)
}

function row(name: string, cells: readonly (number | string)[]): string {
  return `${name.padEnd(24)}${cells.map((cell) => String(cell).padStart(10)).join('')}`.trimEnd()
}
