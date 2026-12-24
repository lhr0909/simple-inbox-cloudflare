import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_SORTING_DOCUMENT,
  type MessageLabel,
  type SortingDocument,
  type SortingProbabilities,
} from '@cloudflare-inbox/contracts/sorting'
import { onTestFinished } from 'vitest'

import { runEvals } from '../../scripts/evals/command'
import type { ListEntry } from '../../scripts/evals/list'
import { DECISIONS_URL } from '../../src/sorting'

export const NOW = Date.parse('2026-12-20T12:00:00.000Z')
export const MINUTE = 60_000
export const DAY = 24 * 60 * MINUTE
export const API_TOKEN = 'synthetic-read-token'
export const GEMINI_KEY = 'synthetic-gemini-key'
const BASE_URL = 'https://inbox.example.test/api'

export const LIVE: SortingDocument = DEFAULT_SORTING_DOCUMENT
export const NEW: SortingDocument = {
  ...LIVE,
  criteria: { ...LIVE.criteria, spam: `${LIVE.criteria.spam} Event invitations too.` },
}

export type AskedEmail = Readonly<{ body: string; from: string; subject: string }>
export type Gemini = (email: AskedEmail, version: 'live' | 'new') => Response | SortingProbabilities

export const junk = (percent: number): SortingProbabilities => ({
  support: 0,
  worth_reading: (100 - percent) / 100,
  low_priority: (percent - 1) / 100,
  spam: 0.01,
})
export const WANTED = junk(5)
export const UNSURE = junk(50)
export const HIDDEN = junk(95)

interface StoredMessage {
  arrivedAt: number
  direction: 'inbound' | 'outbound'
  from: string
  id: string
  isTrashed: boolean
  isUnparsed: boolean
  label: MessageLabel | null
  mailboxId: string
  sentAt: number
  spamReason: string | null
  subject: string
  text: string
  threadId: string
}

export interface NewEmail {
  at?: number
  from?: string
  isHeldBack?: boolean
  isTrashed?: boolean
  isUnparsed?: boolean
  label?: MessageLabel | null
  mailbox?: string
  sentAt?: number
  spamReason?: string | null
  subject?: string
  text?: string
  thread?: string
}

export function label(
  value: MessageLabel['value'],
  decidedBy: MessageLabel['decidedBy'],
): MessageLabel {
  return { decidedBy, probabilities: null, value, versionId: 3 }
}

export class FakeInbox {
  readonly mailboxes: { address: string; blocked: boolean; id: string }[] = []
  readonly messages: StoredMessage[] = []
  readonly requests: { method: string; path: string }[] = []
  isBefore0011 = false
  live: unknown = { document: LIVE, id: 7 }
  respond: (path: string) => Response | undefined = () => undefined
  #count = 0

  constructor() {
    this.addMailbox('support@example.test')
  }

  addMailbox(address: string, blocked = false): void {
    this.mailboxes.push({ address, blocked, id: this.#id(NOW - 900 * DAY) })
  }

  receive(email: NewEmail = {}): { messageId: string; threadId: string } {
    const arrivedAt = email.at ?? NOW - 40 * DAY
    const mailbox = this.mailboxes.find(
      ({ address }) => address === (email.mailbox ?? 'support@example.test'),
    )!
    const id = this.#id(arrivedAt, email.isHeldBack)
    const threadId = email.thread ?? this.#id(arrivedAt)
    this.messages.push({
      arrivedAt,
      direction: 'inbound',
      from: email.from ?? `sam@sender-${this.#count}.test`,
      id,
      isTrashed: email.isTrashed ?? false,
      isUnparsed: email.isUnparsed ?? false,
      label: email.label ?? null,
      mailboxId: mailbox.id,
      sentAt: email.sentAt ?? arrivedAt,
      spamReason: email.spamReason ?? null,
      subject: email.isUnparsed ? 'No subject' : (email.subject ?? 'Subject'),
      text: email.isUnparsed
        ? 'This message was captured, but its MIME content could not be parsed.'
        : (email.text ?? 'Text'),
      threadId,
    })
    return { messageId: id, threadId }
  }

  answer(threadId: string, at: number): void {
    const first = this.messages.find((message) => message.threadId === threadId)!
    this.messages.push({
      ...first,
      arrivedAt: at,
      direction: 'outbound',
      from: this.mailboxes.find(({ id }) => id === first.mailboxId)!.address,
      id: this.#id(at),
      label: null,
      sentAt: at,
      spamReason: null,
    })
  }

  startConversation(at: number, mailbox = 'support@example.test'): string {
    const threadId = this.#id(at)
    this.messages.push({
      arrivedAt: at,
      direction: 'outbound',
      from: mailbox,
      id: this.#id(at),
      isTrashed: false,
      isUnparsed: false,
      label: null,
      mailboxId: this.mailboxes.find(({ address }) => address === mailbox)!.id,
      sentAt: at,
      spamReason: null,
      subject: 'Subject',
      text: 'Text',
      threadId,
    })
    return threadId
  }

  fetch(url: string, init: RequestInit): Response {
    const { origin, pathname, searchParams } = new URL(url)
    const path = pathname.replace(/^\/api/u, '')
    this.requests.push({ method: init.method!, path })
    if (`${origin}/api` !== BASE_URL) throw new Error(`Unexpected address: ${url}`)
    if (init.redirect !== 'manual') throw new Error('A redirect would be followed.')
    if (new Headers(init.headers).get('authorization') !== `Bearer ${API_TOKEN}`) {
      return new Response(null, { status: 401 })
    }
    const special = this.respond(path)
    if (special !== undefined) return special
    if (path === '/v1/mailboxes') return Response.json({ mailboxes: this.mailboxes })
    if (path === '/v1/sorting' && !this.isBefore0011) {
      return Response.json({ mode: 'watch', version: this.live })
    }
    if (path === '/v1/threads') return this.#threads(searchParams)
    const threadId = /^\/v1\/threads\/([^/]+)$/u.exec(path)?.[1]
    const messages = this.messages.filter((message) => message.threadId === threadId)
    if (messages.length === 0) return new Response('{"code":"not_found"}', { status: 404 })
    return Response.json({
      messages: messages
        .toSorted((left, right) => left.sentAt - right.sentAt)
        .map((message) => this.#message(message)),
      thread: this.#summary(threadId!),
    })
  }

  #threads(query: URLSearchParams): Response {
    const inFolder = {
      all: (message: StoredMessage) => message.spamReason === null && !message.isTrashed,
      spam: (message: StoredMessage) => message.spamReason !== null && !message.isTrashed,
      trash: (message: StoredMessage) => message.isTrashed,
    }[query.get('folder') as 'all' | 'spam' | 'trash']
    const ids = new Set(
      this.messages
        .filter((message) => message.mailboxId === query.get('mailboxId') && inFolder(message))
        .map(({ threadId }) => threadId),
    )
    const items = [...ids]
      .map((id) => this.#summary(id))
      .toSorted((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
    const start = Number((query.get('cursor') ?? 'synthetic-cursor-0').split('-').at(-1))
    const end = start + Number(query.get('limit'))
    return Response.json({
      items: items.slice(start, end),
      nextCursor: end < items.length ? `synthetic-cursor-${end}` : null,
    })
  }

  #summary(id: string) {
    const messages = this.messages.filter(({ threadId }) => threadId === id)
    return {
      id,
      lastMessageAt: new Date(Math.max(...messages.map(({ sentAt }) => sentAt))).toISOString(),
      mailboxId: messages[0]!.mailboxId,
      messageCount: messages.length,
      preview: messages[0]!.text,
      subject: messages[0]!.subject,
      ...(this.isBefore0011 ? {} : { hasLowPriority: false }),
    }
  }

  #message(message: StoredMessage) {
    return {
      attachments: [],
      direction: message.direction,
      from: { address: message.from, displayName: null },
      id: message.id,
      internetMessageId: message.isUnparsed ? null : `<${message.id}@example.test>`,
      preview: message.text,
      receivedAt:
        message.direction === 'inbound' ? new Date(message.arrivedAt).toISOString() : null,
      recipients: [],
      sentAt: new Date(message.sentAt).toISOString(),
      spamReason: message.spamReason,
      subject: message.subject,
      textBody: message.text,
      ...(this.isBefore0011 ? {} : { label: message.label, lowPriorityAt: null }),
    }
  }

  #id(time: number, isHeldBack = false): string {
    this.#count += 1
    const tail = (this.#count * 3 + (isHeldBack ? 0 : 1)).toString(16).padStart(12, '0')
    const clock = time.toString(16).padStart(12, '0')
    return `${clock.slice(0, 8)}-${clock.slice(8)}-7abc-8def-${tail}`
  }
}

export async function temporaryFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'sorting-evals-'))
  onTestFinished(() => rm(folder, { force: true, recursive: true }))
  return folder
}

export async function filesIn(folder: string): Promise<string> {
  const names = await readdir(folder)
  return (await Promise.all(names.map((name) => readFile(join(folder, name), 'utf8')))).join('\n')
}

export async function run(
  args: readonly string[],
  options: {
    env?: Record<string, string>
    gemini?: Gemini
    inbox?: FakeInbox
    now?: number
  } = {},
) {
  const inbox = options.inbox ?? new FakeInbox()
  const asked: { subject: string; version: 'live' | 'new' }[] = []
  const out: string[] = []
  const err: string[] = []
  const waits: number[] = []
  const exitCode = await runEvals(args, {
    env: options.env ?? {
      GEMINI_API_KEY: GEMINI_KEY,
      SIMPLE_INBOX_API_BASE_URL: BASE_URL,
      SIMPLE_INBOX_TOKEN_READ: API_TOKEN,
    },
    fetch: async (url, init) => {
      if (url !== DECISIONS_URL) return inbox.fetch(url, init)
      const request = JSON.parse(init.body as string)
      const { email } = JSON.parse(request.input) as { email: AskedEmail }
      const version =
        request.questions.label.criteria.spam === NEW.criteria.spam ? 'new' : ('live' as const)
      asked.push({ subject: email.subject, version })
      const answer = (options.gemini ?? (() => WANTED))(email, version)
      return answer instanceof Response
        ? answer
        : Response.json({
            answers: { label: { probabilities: answer } },
            usage: { total_input_tokens: 1_000 },
          })
    },
    now: () => options.now ?? NOW,
    print: (line) => void out.push(line),
    wait: async (milliseconds) => void waits.push(milliseconds),
    warn: (line) => void err.push(line),
  })
  return { asked, err: err.join('\n'), exitCode, out: out.join('\n'), waits }
}

export async function makeList(inbox: FakeInbox) {
  const file = join(await temporaryFolder(), 'list.jsonl')
  const result = await run(['list', file], { inbox })
  const text = await readFile(file, 'utf8').catch(() => '')
  const entries = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ListEntry)
  return { ...result, entries, file, text }
}

export async function compare(
  inbox: FakeInbox,
  options: {
    entries?: readonly object[]
    gemini?: Gemini
    live?: unknown
    list?: string
    new?: unknown
    args?: readonly string[]
    now?: number
  } = {},
) {
  const folder = await temporaryFolder()
  const list = join(folder, 'list.jsonl')
  const next = join(folder, 'new.json')
  const live = join(folder, 'live.json')
  await writeFile(
    list,
    options.list ?? (options.entries ?? []).map((entry) => `${JSON.stringify(entry)}\n`).join(''),
  )
  await writeFile(next, JSON.stringify(options.new ?? NEW))
  if (options.live !== undefined) await writeFile(live, JSON.stringify(options.live))
  const result = await run(
    [
      'compare',
      '--list',
      list,
      '--new',
      next,
      ...(options.live === undefined ? [] : ['--live', live]),
      ...(options.args ?? []),
    ],
    {
      inbox,
      ...(options.gemini === undefined ? {} : { gemini: options.gemini }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  )
  return { ...result, folder, lines: result.out.replaceAll(folder, '').split('\n') }
}

export function judged(
  ids: { messageId: string; threadId: string },
  right: ListEntry['label'] = 'real',
  decidedBy: ListEntry['decidedBy'] = 'owner',
): ListEntry {
  return { ...ids, decidedBy, label: right, reason: 'synthetic' }
}
