import { MailboxSummarySchema } from '@cloudflare-inbox/contracts/mailboxes'
import {
  AddressSchema,
  AttachmentMetadataSchema,
  MessageRecipientSchema,
  MessageSchema,
} from '@cloudflare-inbox/contracts/messages'
import {
  MessageLabelSchema,
  SortingVersionSchema,
  type MessageLabel,
  type SortingDocument,
  type SortingLabel,
} from '@cloudflare-inbox/contracts/sorting'
import { ThreadListResponseSchema, ThreadSummarySchema } from '@cloudflare-inbox/contracts/threads'

import type { SortableEmail } from '../../src/sorting'
import { isUnparsedEmail } from '../../src/unparsed'
import {
  EvalsError,
  mapInParallel,
  parseJson,
  setting,
  TIME_LIMIT_MS,
  tryRepeatedly,
  type EvalsIo,
  type Failed,
} from './io'

const FOLDERS = ['all', 'spam', 'trash'] as const
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost'])

type Mailbox = Readonly<{ address: string; blocked: boolean; id: string }>

export type Message = Readonly<{
  arrivedAt: number
  content: SortableEmail
  direction: 'inbound' | 'outbound'
  id: string
  isUnparsed: boolean
  label: MessageLabel | null
  spamReason: string | null
}>

export type Conversation = Readonly<{ id: string; mailbox: Mailbox; messages: readonly Message[] }>

export type ReceivedEmail = Readonly<{
  blocked: boolean
  content: SortableEmail
  isUnparsed: boolean
  labelOfConversation: SortingLabel | undefined
  messageId: string
  receivedAt: number
  threadId: string
}>

type ConversationSummary = Readonly<{ id: string; messageCount: number }>
type ThreadPage = Readonly<{ items: readonly ConversationSummary[]; nextCursor: string | null }>
type LiveVersion = Readonly<{ document: SortingDocument; id: number }>

export interface Inbox {
  conversation(id: string): Promise<Conversation | Failed>
  conversations(ids: readonly string[]): Promise<Conversation[]>
  listConversations(): Promise<ConversationSummary[]>
  mailboxes: readonly Mailbox[]
}

const anyObject = AddressSchema.pick({}).strip()
const field = MessageSchema.shape
const messageView = anyObject.extend({
  attachments: AttachmentMetadataSchema.pick({ filename: true, mediaType: true, ordinal: true })
    .strip()
    .array(),
  direction: field.direction,
  from: AddressSchema.strip(),
  id: field.id,
  internetMessageId: field.internetMessageId,
  label: MessageLabelSchema.strip().nullable().default(null),
  receivedAt: field.receivedAt,
  recipients: MessageRecipientSchema.strip().array(),
  sentAt: field.sentAt,
  spamReason: field.spamReason,
  subject: field.subject,
  textBody: field.textBody,
})
const mailboxListView = anyObject.extend({
  mailboxes: MailboxSummarySchema.pick({ address: true, blocked: true, id: true }).strip().array(),
})
const threadListView = anyObject.extend({
  items: anyObject
    .extend({
      id: ThreadSummarySchema.shape.id,
      messageCount: ThreadSummarySchema.shape.messageCount,
    })
    .array(),
  nextCursor: ThreadListResponseSchema.shape.nextCursor,
})
const threadDetailView = anyObject.extend({
  messages: messageView.array(),
  thread: anyObject.extend({ mailboxId: ThreadSummarySchema.shape.mailboxId }),
})
const liveVersionView = anyObject.extend({
  version: SortingVersionSchema.pick({ document: true, id: true }).strip().nullable(),
})

export async function openInbox(io: EvalsIo): Promise<Inbox> {
  const api = connect(io)
  const { mailboxes } = await api.read('/v1/mailboxes', mailboxListView)
  const mailboxById = new Map<string, Mailbox>(mailboxes.map((mailbox) => [mailbox.id, mailbox]))

  const conversation = async (id: string): Promise<Conversation | Failed> => {
    const outcome = await api.get(`/v1/threads/${id}`, threadDetailView)
    if (outcome.kind === 'failed') return outcome
    const mailbox = mailboxById.get(outcome.value.thread.mailboxId)
    if (mailbox === undefined) return { failure: 'unknown_mailbox', kind: 'failed' }
    const messages = outcome.value.messages
      .map((message) => toMessage(message, mailbox))
      .toSorted((left, right) => left.arrivedAt - right.arrivedAt)
    return { id, mailbox, messages }
  }

  return {
    conversation,
    conversations: (ids) =>
      mapInParallel(ids, async (id) => {
        const found = await conversation(id)
        if ('failure' in found) {
          throw new EvalsError(`A conversation cannot be read: ${found.failure}.`)
        }
        return found
      }),
    listConversations: async () => {
      const views = mailboxes.flatMap(({ id }) => FOLDERS.map((folder) => ({ folder, id })))
      const pages = await mapInParallel(views, async ({ folder, id }) => {
        const items: ConversationSummary[] = []
        let cursor: string | null = null
        do {
          const page: ThreadPage = await api.read(
            `/v1/threads?mailboxId=${id}&folder=${folder}&limit=50${cursor === null ? '' : `&cursor=${cursor}`}`,
            threadListView,
          )
          items.push(...page.items)
          cursor = page.nextCursor
        } while (cursor !== null)
        return items
      })
      return [...new Map(pages.flat().map((summary) => [summary.id, summary])).values()]
    },
    mailboxes,
  }
}

export async function readLiveVersion(io: EvalsIo): Promise<LiveVersion | undefined> {
  const outcome = await connect(io).get('/v1/sorting', liveVersionView)
  if (outcome.kind === 'answered') return outcome.value.version ?? undefined
  if (outcome.failure === 'http_404') return undefined
  throw new EvalsError(
    outcome.failure === 'http_403'
      ? 'GET /v1/sorting failed: http_403. Use a read token for all inboxes.'
      : `GET /v1/sorting failed: ${outcome.failure}.`,
  )
}

export function receivedEmails({ id, mailbox, messages }: Conversation): ReceivedEmail[] {
  return messages
    .filter(({ direction }) => direction === 'inbound')
    .map((message) => {
      const earlier = messages.filter(({ arrivedAt }) => arrivedAt < message.arrivedAt)
      const ownerHadWritten = earlier.some(({ direction }) => direction === 'outbound')
      const hadSupport = earlier.some(({ label }) => label?.value === 'support')
      return {
        blocked: mailbox.blocked || (message.spamReason?.startsWith('blacklist_') ?? false),
        content: message.content,
        isUnparsed: message.isUnparsed,
        labelOfConversation: ownerHadWritten
          ? hadSupport
            ? 'support'
            : 'worth_reading'
          : undefined,
        messageId: message.id,
        receivedAt: message.arrivedAt,
        threadId: id,
      }
    })
}

export function createdAt(id: string): number {
  return Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
}

function toMessage(message: ReturnType<typeof messageView.parse>, mailbox: Mailbox): Message {
  return {
    arrivedAt: Date.parse(message.receivedAt ?? message.sentAt),
    content: {
      attachments: message.attachments.toSorted((left, right) => left.ordinal - right.ordinal),
      from: message.from,
      mailbox: mailbox.address,
      replyTo: message.recipients
        .filter(({ kind }) => kind === 'reply_to')
        .toSorted((left, right) => left.position - right.position)
        .map(({ address }) => address),
      subject: message.subject,
      text: message.textBody,
    },
    direction: message.direction,
    id: message.id,
    isUnparsed: isUnparsedEmail({
      internetMessageId: message.internetMessageId,
      subject: message.subject,
      text: message.textBody,
    }),
    label: message.label,
    spamReason: message.spamReason,
  }
}

interface View<T> {
  safeParse(value: unknown): { data: T; success: true } | { success: false }
}

function connect(io: EvalsIo) {
  const base = apiBase(setting(io, 'SIMPLE_INBOX_API_BASE_URL'))
  const token = setting(io, 'SIMPLE_INBOX_TOKEN_READ')

  const request = async (path: string): Promise<Failed | { kind: 'answered'; value: unknown }> => {
    try {
      const response = await io.fetch(`${base}${path}`, {
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIME_LIMIT_MS),
      })
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        return { failure: `http_${response.status}`, kind: 'failed' }
      }
      const value = parseJson(await response.text())
      return value === undefined
        ? { failure: 'invalid_answer', kind: 'failed' }
        : { kind: 'answered', value }
    } catch {
      return { failure: 'network_error', kind: 'failed' }
    }
  }
  const get = async <T>(
    path: string,
    view: View<T>,
  ): Promise<Failed | { kind: 'answered'; value: T }> => {
    const outcome = await tryRepeatedly(io, () => request(path))
    if (outcome.kind === 'failed') return outcome
    const parsed = view.safeParse(outcome.value)
    return parsed.success
      ? { kind: 'answered', value: parsed.data }
      : { failure: 'invalid_answer', kind: 'failed' }
  }
  return {
    get,
    read: async <T>(path: string, view: View<T>): Promise<T> => {
      const outcome = await get(path, view)
      if (outcome.kind === 'answered') return outcome.value
      throw new EvalsError(`GET ${path.split('?')[0]} failed: ${outcome.failure}.`)
    },
  }
}

function apiBase(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined
  const path = url?.pathname.replace(/\/$/u, '')
  if (
    url === undefined ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) ||
    path?.endsWith('/api') !== true ||
    `${url.username}${url.password}${url.search}${url.hash}` !== ''
  ) {
    throw new EvalsError('SIMPLE_INBOX_API_BASE_URL must be an https address that ends in /api.')
  }
  return `${url.origin}${path}`
}
