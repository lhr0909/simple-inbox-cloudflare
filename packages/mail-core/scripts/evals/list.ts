import { MessageIdSchema, ThreadIdSchema } from '@cloudflare-inbox/contracts/ids'
import { SortingLabelSchema, type SortingLabel } from '@cloudflare-inbox/contracts/sorting'

import { openInbox, type Conversation, type Message } from './inbox'
import { EvalsError, counted, parseJson, type EvalsIo } from './io'

const FIELDS = ['messageId', 'threadId', 'label', 'reason', 'decidedBy'] as const
const JUNK_PER_SENDER = 2
const HELD_BACK_PART = 3

const FREE_MAIL_DOMAINS = new Set([
  '126.com',
  '163.com',
  'aol.com',
  'fastmail.com',
  'foxmail.com',
  'gmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'googlemail.com',
  'hanmail.net',
  'hey.com',
  'hotmail.co.uk',
  'hotmail.com',
  'hotmail.fr',
  'icloud.com',
  'laposte.net',
  'libero.it',
  'live.com',
  'mac.com',
  'mail.com',
  'mail.ru',
  'me.com',
  'msn.com',
  'naver.com',
  'orange.fr',
  'outlook.com',
  'pm.me',
  'proton.me',
  'protonmail.com',
  'qq.com',
  'rocketmail.com',
  'sina.com',
  't-online.de',
  'tutanota.com',
  'web.de',
  'yahoo.co.in',
  'yahoo.co.jp',
  'yahoo.co.uk',
  'yahoo.com',
  'yandex.com',
  'yandex.ru',
  'yeah.net',
  'ymail.com',
  'zoho.com',
])
const SHARED_SECOND_LEVELS = new Set([
  'ac',
  'co',
  'com',
  'edu',
  'go',
  'gov',
  'ne',
  'net',
  'or',
  'org',
])

export type RightLabel = SortingLabel | 'real'
export type Decider = 'agent' | 'owner'

export type ListEntry = Readonly<{
  messageId: string
  threadId: string
  label: RightLabel
  reason: string
  decidedBy: Decider
}>

type Candidate = Readonly<{ entry: ListEntry; isUnparsed: boolean; sender: string }>
type Judgement = Pick<ListEntry, 'decidedBy' | 'label' | 'reason'>

export async function makeFirstList(io: EvalsIo): Promise<ListEntry[]> {
  const inbox = await openInbox(io)
  const summaries = await inbox.listConversations()
  io.warn(`Reading ${counted(summaries.length, 'conversation')}.`)
  const conversations = await inbox.conversations(summaries.map(({ id }) => id))
  const own = new Set(inbox.mailboxes.map(({ address }) => address))
  const judged = conversations.flatMap((conversation) => findJudged(conversation, own))
  const found = judged.filter(({ isUnparsed }) => !isUnparsed)
  const entries = capJunk(found)
    .map(({ entry }) => entry)
    .toSorted((left, right) => (left.messageId < right.messageId ? -1 : 1))
  printCounts(
    io,
    found.map(({ entry }) => entry),
    entries,
  )
  io.print(
    `Left out, because the Worker could not parse them: ${counted(judged.length - found.length, 'email')}`,
  )
  return entries
}

export function formatList(entries: readonly ListEntry[]): string {
  return entries.map((entry) => `${JSON.stringify(entry, [...FIELDS])}\n`).join('')
}

export function parseList(text: string, path: string): ListEntry[] {
  const lineOf = new Map<string, number>()
  return text.split('\n').flatMap((line, index) => {
    if (line.trim() === '') return []
    const place = `${path}, line ${index + 1}`
    const entry = parseEntry(line, place)
    const earlier = lineOf.get(entry.messageId)
    if (earlier !== undefined) {
      throw new EvalsError(`${place}: this message is on line ${earlier} already.`)
    }
    lineOf.set(entry.messageId, index + 1)
    return [entry]
  })
}

export function isReal(label: RightLabel): boolean {
  return label !== 'low_priority' && label !== 'spam'
}

export function isHeldBack(messageId: string): boolean {
  return Number.parseInt(randomTail(messageId), 16) % HELD_BACK_PART === 0
}

function findJudged(
  { id, mailbox, messages }: Conversation,
  own: ReadonlySet<string>,
): Candidate[] {
  if (mailbox.blocked) return []
  const firstAnswer = messages.findIndex(({ direction }) => direction === 'outbound')
  const beforeAnswer = messages.slice(0, Math.max(0, firstAnswer))
  const answeredSender = beforeAnswer.at(-1)?.content.from.address
  return messages.flatMap((message, index) => {
    const sender = message.content.from.address
    const isAnswered = index < firstAnswer && sender === answeredSender && !own.has(sender)
    const judgement = message.direction === 'inbound' ? judge(message, isAnswered) : undefined
    return judgement === undefined
      ? []
      : [
          {
            entry: { messageId: message.id, threadId: id, ...judgement },
            isUnparsed: message.isUnparsed,
            sender: senderOf(sender),
          },
        ]
  })
}

function judge({ label, spamReason }: Message, isAnswered: boolean): Judgement | undefined {
  if (spamReason === 'blacklist_recipient') return undefined
  const byHand = { decidedBy: 'owner', label: 'spam', reason: 'marked as spam by hand' } as const
  if (label?.decidedBy === 'owner') {
    return label.value === 'spam' && spamReason === 'manual'
      ? byHand
      : { decidedBy: 'owner', label: label.value, reason: 'moved by hand' }
  }
  switch (spamReason) {
    case 'manual':
      return label === null
        ? byHand
        : { decidedBy: 'agent', label: 'spam', reason: 'marked as spam with an API token' }
    case 'blacklist_sender':
      return { decidedBy: 'owner', label: 'spam', reason: 'caught by a sender rule' }
    case 'blacklist_domain':
      return { decidedBy: 'owner', label: 'spam', reason: 'caught by a domain rule' }
    default:
      return isAnswered ? { decidedBy: 'owner', label: 'real', reason: 'answered' } : undefined
  }
}

function capJunk(candidates: readonly Candidate[]): Candidate[] {
  const kept = new Map<string, number>()
  return candidates
    .toSorted((left, right) =>
      randomTail(left.entry.messageId) < randomTail(right.entry.messageId) ? -1 : 1,
    )
    .filter(({ entry, sender }) => {
      if (isReal(entry.label)) return true
      const count = (kept.get(sender) ?? 0) + 1
      kept.set(sender, count)
      return count <= JUNK_PER_SENDER
    })
}

function senderOf(address: string): string {
  const domain = address.slice(address.lastIndexOf('@') + 1)
  if (FREE_MAIL_DOMAINS.has(domain)) return address
  const parts = domain.split('.')
  const isShared = parts.at(-1)?.length === 2 && SHARED_SECOND_LEVELS.has(parts.at(-2) ?? '')
  return parts.slice(isShared ? -3 : -2).join('.')
}

function printCounts(io: EvalsIo, found: readonly ListEntry[], kept: readonly ListEntry[]): void {
  const describe = ({ decidedBy, label, reason }: ListEntry) => `${decidedBy}, ${label}, ${reason}`
  const count = (entries: readonly ListEntry[], kind: string) =>
    entries.filter((entry) => describe(entry) === kind).length
  for (const kind of [...new Set(found.map(describe))].toSorted()) {
    io.print(`${kind}: ${count(found, kind)} found, ${count(kept, kind)} kept`)
  }
  const real = kept.filter(({ label }) => isReal(label)).length
  const heldBack = kept.filter(({ messageId }) => isHeldBack(messageId)).length
  io.print(
    `Total: ${counted(kept.length, 'email')}, ${real} real and ${kept.length - real} junk. ${heldBack} are held back.`,
  )
}

function parseEntry(line: string, place: string): ListEntry {
  const refuse = (problem: string) => new EvalsError(`${place}: ${problem}`)
  const value = parseJson(line)
  if (typeof value !== 'object' || value === null) throw refuse('this is not a JSON object.')
  if (Object.keys(value).some((name) => !FIELDS.some((field) => field === name))) {
    throw refuse(`only these fields are allowed: ${FIELDS.join(', ')}.`)
  }
  const field = (name: (typeof FIELDS)[number]): unknown => Reflect.get(value, name)

  const messageId = MessageIdSchema.safeParse(field('messageId'))
  if (!messageId.success) throw refuse('messageId is not a message ID.')
  const threadId = ThreadIdSchema.safeParse(field('threadId'))
  if (!threadId.success) throw refuse('threadId is not a conversation ID.')
  const label =
    field('label') === 'real' ? 'real' : SortingLabelSchema.safeParse(field('label')).data
  if (label === undefined) {
    throw refuse('label must be support, worth_reading, low_priority, spam, or real.')
  }
  const reason = field('reason')
  if (typeof reason !== 'string' || !/^[^@\p{Cc}\p{Zl}\p{Zp}]{1,200}$/u.test(reason)) {
    throw refuse('reason must be one line of 1 to 200 characters without @.')
  }
  const decidedBy = field('decidedBy')
  if (decidedBy !== 'owner' && decidedBy !== 'agent') {
    throw refuse('decidedBy must be owner or agent.')
  }
  return { decidedBy, label, messageId: messageId.data, reason, threadId: threadId.data }
}

function randomTail(messageId: string): string {
  return messageId.slice(-12)
}
