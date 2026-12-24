import {
  SORTING_LABELS,
  SortingProbabilitiesSchema,
  type SortingDocument,
  type SortingLabel,
  type SortingProbabilities,
  type SortingTier,
} from '@cloudflare-inbox/contracts/sorting'

export const DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions'
export const DECISION_TIME_LIMIT_MS = 3_000
export const MAX_SORTED_BODY_LENGTH = 8_000

const NO_PRODUCT = 'none. This mailbox belongs to the owner and has no product.'
const FLOAT_ERROR = 1e-9
const SUM_TOLERANCE = 0.02

export type SortingDecision = Readonly<{ label: SortingLabel; tier: SortingTier }>

export type SortableEmail = Readonly<{
  attachments: readonly Readonly<{ filename: string | null; mediaType: string }>[]
  from: Readonly<{ address: string; displayName: string | null }>
  mailbox: string
  replyTo: readonly string[]
  subject: string
  text: string
}>

export type DecisionRequest = Readonly<{
  model: string
  input: string
  questions: Readonly<{
    label: Readonly<{
      type: 'choice'
      instructions: string
      criteria: SortingDocument['criteria']
    }>
  }>
}>
export function buildDecisionRequest(
  document: SortingDocument,
  email: SortableEmail,
): DecisionRequest {
  const { support, worth_reading, low_priority, spam } = document.criteria
  return {
    model: document.model,
    input: JSON.stringify({
      mailbox: email.mailbox,
      product: productLine(document.products, email.mailbox),
      email: {
        from:
          email.from.displayName === null
            ? `<${email.from.address}>`
            : `${email.from.displayName.trim()} <${email.from.address}>`,
        replyTo: email.replyTo,
        subject: email.subject,
        attachments: email.attachments.map(
          ({ filename, mediaType }) => filename?.trim() || mediaType,
        ),
        body: cutText(email.text, MAX_SORTED_BODY_LENGTH),
      },
    }),
    questions: {
      label: {
        type: 'choice',
        instructions: document.instructions,
        criteria: { support, worth_reading, low_priority, spam },
      },
    },
  }
}

export function matchSenderRule(
  rules: SortingDocument['senderRules'],
  senderAddress: string,
): SortingLabel | undefined {
  const sender = senderAddress.toLowerCase()
  const exact = rules.find(({ kind, value }) => kind === 'sender' && value === sender)
  if (exact !== undefined) return exact.label
  const domain = domainOf(sender)
  return rules
    .filter(({ kind, value }) => kind === 'domain' && isSameOrSubdomain(domain, value))
    .toSorted((left, right) => right.value.length - left.value.length)[0]?.label
}

export function tierForRule(label: SortingLabel): SortingTier {
  return label === 'spam' || label === 'low_priority' ? 'hide' : 'show'
}

export function decideFromProbabilities(
  probabilities: SortingProbabilities,
  cutoffs: SortingDocument['cutoffs'],
): SortingDecision {
  const { support, worth_reading, low_priority, spam } = probabilities
  if (reaches(spam + low_priority, cutoffs.hide)) {
    return { label: spam > low_priority ? 'spam' : 'low_priority', tier: 'hide' }
  }
  const wanted = worth_reading > support ? 'worth_reading' : 'support'
  if (reaches(probabilities[wanted], cutoffs.show)) return { label: wanted, tier: 'show' }
  const label = SORTING_LABELS.reduce((likeliest, candidate) =>
    probabilities[candidate] > probabilities[likeliest] ? candidate : likeliest,
  )
  return { label, tier: 'check' }
}

export type DecisionOutcome =
  | Readonly<{
      kind: 'answered'
      inputTokens: number | null
      probabilities: SortingProbabilities
    }>
  | Readonly<{ kind: 'failed'; failure: string }>
export async function requestDecision(input: {
  apiKey: string
  fetch: (url: string, init: RequestInit) => Promise<Response>
  request: DecisionRequest
  timeLimitMs?: number
}): Promise<DecisionOutcome> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<DecisionOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: 'failed', failure: 'timeout' })
      abort.abort()
    }, input.timeLimitMs ?? DECISION_TIME_LIMIT_MS)
  })
  try {
    return await Promise.race([exchange(input, abort.signal), limit])
  } finally {
    clearTimeout(timer)
  }
}

async function exchange(
  input: Parameters<typeof requestDecision>[0],
  signal: AbortSignal,
): Promise<DecisionOutcome> {
  let answer: unknown
  try {
    const response = await input.fetch(DECISIONS_URL, {
      body: JSON.stringify(input.request),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': input.apiKey },
      method: 'POST',
      redirect: 'manual',
      signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      return { kind: 'failed', failure: `http_${response.status}` }
    }
    const text = await response.text()
    try {
      answer = JSON.parse(text)
    } catch {
      return { kind: 'failed', failure: 'invalid_answer' }
    }
  } catch {
    return { kind: 'failed', failure: 'network_error' }
  }
  return parseDecisionAnswer(answer) ?? { kind: 'failed', failure: 'invalid_answer' }
}

export function parseDecisionAnswer(
  answer: unknown,
): Extract<DecisionOutcome, { kind: 'answered' }> | undefined {
  const parsed = SortingProbabilitiesSchema.safeParse(
    property(property(property(answer, 'answers'), 'label'), 'probabilities'),
  )
  if (!parsed.success) return undefined
  const sum = SORTING_LABELS.reduce((total, label) => total + parsed.data[label], 0)
  if (Math.abs(sum - 1) > SUM_TOLERANCE) return undefined
  const tokens = property(property(answer, 'usage'), 'total_input_tokens')
  return {
    kind: 'answered',
    inputTokens:
      typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
    probabilities: parsed.data,
  }
}

function productLine(products: SortingDocument['products'], mailbox: string): string {
  const address = mailbox.toLowerCase()
  const match =
    products.find((product) => product.match === address) ??
    products.find((product) => product.match === domainOf(address))
  return match?.line ?? NO_PRODUCT
}

function cutText(text: string, maximum: number): string {
  const cut = text.slice(0, maximum)
  return text.length > maximum && /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut
}

function reaches(value: number, cutoff: number): boolean {
  return value >= cutoff - FLOAT_ERROR
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1)
}

function isSameOrSubdomain(domain: string, parent: string): boolean {
  return domain === parent || domain.endsWith(`.${parent}`)
}

function property(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}
