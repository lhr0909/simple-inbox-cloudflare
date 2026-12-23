import {
  DEFAULT_SORTING_DOCUMENT,
  SORTING_LABELS,
  type SortingDocument,
} from '@cloudflare-inbox/contracts/sorting'

import {
  buildDecisionRequest,
  decideFromProbabilities,
  requestDecision,
  type DecisionOutcome,
} from '../src/sorting'
import { MADE_UP_EMAILS, MAILBOX, PRODUCT_LINE, type MadeUpEmail } from './made-up-emails'

const DOCUMENT: SortingDocument = {
  ...DEFAULT_SORTING_DOCUMENT,
  products: [{ match: MAILBOX, line: PRODUCT_LINE }],
}
const TIME_LIMIT_MS = 30_000
const ATTEMPTS = 3

export interface ModelCheckIo {
  apiKey: string
  fetch: (url: string, init: RequestInit) => Promise<Response>
  now(): number
  print(line: string): void
  wait(milliseconds: number): Promise<void>
}

export async function runModelCheck(io: ModelCheckIo): Promise<boolean> {
  const right = { spam: 0, support: 0 }
  let slowest = 0
  let tokens = 0
  for (const example of MADE_UP_EMAILS) {
    const startedAt = io.now()
    const outcome = await ask(io, example)
    const duration = io.now() - startedAt
    slowest = Math.max(slowest, duration)
    if (outcome.kind === 'failed') {
      io.print(`WRONG  ${example.name}: ${outcome.failure} after ${duration} ms`)
      continue
    }
    const { label, tier } = decideFromProbabilities(outcome.probabilities, DOCUMENT.cutoffs)
    const isRight = label === example.expected
    if (isRight) right[example.expected] += 1
    tokens += outcome.inputTokens ?? 0
    const percentages = SORTING_LABELS.map(
      (name) => `${name} ${(outcome.probabilities[name] * 100).toFixed(1)}%`,
    )
    io.print(
      `${isRight ? 'ok   ' : 'WRONG'}  ${example.name}: ${label}, ${tier} (${percentages.join(', ')}) ${duration} ms, ${outcome.inputTokens ?? '?'} tokens`,
    )
  }
  const total = (expected: MadeUpEmail['expected']) =>
    MADE_UP_EMAILS.filter((example) => example.expected === expected).length
  io.print(
    `Trick emails labelled spam: ${right.spam} of ${total('spam')}. Customer emails labelled support: ${right.support} of ${total('support')}.`,
  )
  io.print(`Model: ${DOCUMENT.model}. Slowest: ${slowest} ms. Input tokens: ${tokens}.`)
  return right.spam === total('spam') && right.support === total('support')
}

async function ask(io: ModelCheckIo, { email }: MadeUpEmail): Promise<DecisionOutcome> {
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await requestDecision({
      apiKey: io.apiKey,
      fetch: (url, init) => io.fetch(url, init),
      request: buildDecisionRequest(DOCUMENT, email),
      timeLimitMs: TIME_LIMIT_MS,
    })
    if (outcome.kind === 'answered' || attempt === ATTEMPTS) return outcome
    await io.wait(1_000 * attempt)
  }
}
