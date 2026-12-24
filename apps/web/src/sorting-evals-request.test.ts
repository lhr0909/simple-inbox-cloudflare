import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApiApp, type ApiBindings } from '@cloudflare-inbox/api'
import { DEFAULT_SORTING_DOCUMENT, type SortingDocument } from '@cloudflare-inbox/contracts/sorting'
import {
  AuthRepository,
  createInboxDatabase,
  digestOpaqueToken,
  messages,
} from '@cloudflare-inbox/db'
import { seedSyntheticInbox, useSyntheticSorting } from '@cloudflare-inbox/db/testing'
import { openLocalD1 } from '@cloudflare-inbox/db/testing-d1'
import { receiveEmailWithDependencies, type MailBindings } from '@cloudflare-inbox/mail'
import { DECISIONS_URL } from '@cloudflare-inbox/mail-core/sorting'
import { expect, it, onTestFinished, vi } from 'vitest'

import { runEvals } from '../../../packages/mail-core/scripts/evals/command'

const API_TOKEN = `synthetic-read-token-${'0'.repeat(30)}`
const PEPPER = 'synthetic-pepper-000000000000000000000000'
const OWNER = 'owner@example.test'
const NOW = Date.now()
const DOCUMENT: SortingDocument = {
  ...DEFAULT_SORTING_DOCUMENT,
  products: [
    { line: 'Every product of Example.', match: 'example.test' },
    { line: 'Notewell, an iPhone app.', match: 'support@example.test' },
  ],
}

const EMOJI_ON_THE_CUT = `${'a'.repeat(7_999)}😀 and more text`

const CUT_AT_A_SPACE = {
  displayName: `${'n'.repeat(255)} n`,
  filename: `${'f'.repeat(175)} f.txt`,
  filenameWithoutExtension: `${'g'.repeat(179)} g`,
  subject: `${'s'.repeat(997)} s`,
}

const EMAILS: readonly Readonly<{ headers: string[]; body: string; to: string }>[] = [
  {
    body: 'Hello,\r\n\r\n  indented text \r\n',
    headers: ['From: "Sam, Example" <Sam@Sender.Example.Test>', 'Subject: Refund?'],
    to: 'support@example.test',
  },
  {
    body: '<html><style>p{color:red}</style><p>Only &amp; HTML</p><p>Two&nbsp;lines</p></html>',
    headers: [
      'From: ann@customer.example.test',
      'Subject: =?utf-8?B?5a+85Ye656m655m9?=',
      'Reply-To: Zoe <zoe@customer.example.test>, ann@customer.example.test, Ben <ben@customer.example.test>',
      'Cc: carol@customer.example.test',
      'Content-Type: text/html; charset=utf-8',
    ],
    to: 'sales@example.test',
  },
  {
    body: EMOJI_ON_THE_CUT,
    headers: [
      'From: long@sender.example.test',
      'Subject: Long',
      'Content-Type: text/plain; charset=utf-8',
    ],
    to: 'support@example.test',
  },
  {
    body: [
      '--part',
      'Content-Type: text/plain',
      '',
      'See the files.',
      '--part',
      'Content-Type: image/png; name="z-screen.png"',
      'Content-Disposition: attachment; filename="z-screen.png"',
      'Content-Transfer-Encoding: base64',
      '',
      'AAAA',
      '--part',
      'Content-Type: application/pdf',
      'Content-Disposition: attachment',
      'Content-Transfer-Encoding: base64',
      '',
      'AAAA',
      '--part',
      'Content-Type: text/csv; name="a/b.csv"',
      'Content-Disposition: attachment; filename="a/b.csv"',
      '',
      'private,content',
      '--part--',
    ].join('\r\n'),
    headers: [
      'From: =?utf-8?Q?J=C3=BCrgen?= <files@sender.example.test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=part',
    ],
    to: 'other@elsewhere.example.test',
  },
  {
    body: [
      '--part',
      'Content-Type: text/plain',
      '',
      '\ufeff\t A text with odd spaces \u00a0',
      ...[CUT_AT_A_SPACE.filename, CUT_AT_A_SPACE.filenameWithoutExtension].flatMap((name) => [
        '--part',
        'Content-Type: Text/CSV',
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        'content',
      ]),
      '--part--',
    ].join('\r\n'),
    headers: [
      `From: "${CUT_AT_A_SPACE.displayName}" <Cut@Sender.Example.Test>`,
      `Subject: ${CUT_AT_A_SPACE.subject}`,
      'Reply-To: "A  name" <Reply@Sender.Example.Test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=part',
    ],
    to: 'Support@Example.Test',
  },
]
const UNPARSED = ['support@example.test', 'nobody@elsewhere.example.test'].map((to) => ({
  body: 'An email without a From header.',
  headers: ['Subject: Unparsed'],
  to,
}))

function rawEmail({ body, headers, to }: (typeof EMAILS)[number], index: number): Uint8Array {
  return new TextEncoder().encode(
    [...headers, `To: ${to}`, `Message-ID: <${index}@example.test>`, '', body].join('\r\n'),
  )
}

async function installation() {
  const database = await openLocalD1()
  onTestFinished(() => database.close())
  const { binding } = database
  const { userId } = await new AuthRepository(binding).bootstrapOwner({
    mailboxAddress: 'support@example.test',
    mailboxId: '01996f7a-7bcd-7000-8000-000000000001',
    now: NOW,
    ownerEmail: OWNER,
    userId: '01996f7a-7bcd-7000-8000-000000000002',
  })
  await seedSyntheticInbox(binding, {
    apiTokens: [
      {
        createdAt: NOW,
        id: '01996f7a-7bcd-7000-8000-000000000003',
        name: 'Read only',
        scopes: 1,
        tokenDigest: await digestOpaqueToken(API_TOKEN, PEPPER),
        userId,
      },
    ],
    mailboxes: [],
    now: NOW,
    users: [],
  })
  await useSyntheticSorting(binding, { document: DOCUMENT, mode: 'watch', now: NOW })
  return {
    APP_ORIGIN: 'https://inbox.example.test',
    APPLICATION_RECORD_RETENTION_DAYS: '365',
    AUTH_TOKEN_PEPPER: PEPPER,
    DB: binding,
    EMAIL: { send: async () => ({ messageId: '<sent@example.test>' }) },
    ENVIRONMENT: 'test',
    GEMINI_API_KEY: 'synthetic-gemini-key',
    MAIL_DOMAIN: 'example.test',
    OWNER_EMAIL: OWNER,
    RAW_EMAIL_RETENTION_DAYS: '365',
    RETENTION_BATCH_SIZE: '100',
    STORAGE: { put: async () => ({}) },
  } as unknown as ApiBindings & MailBindings
}

function answer(): Response {
  return Response.json({
    answers: {
      label: { probabilities: { low_priority: 0, spam: 0, support: 1, worth_reading: 0 } },
    },
    usage: { total_input_tokens: 10 },
  })
}

it('sends Google the same request for a stored email as the Worker sent on arrival', async () => {
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined)
  }
  const bindings = await installation()
  const fromWorker: string[] = []
  for (const [index, email] of [...EMAILS, ...UNPARSED].entries()) {
    const raw = rawEmail(email, index)
    await receiveEmailWithDependencies(
      {
        from: 'envelope@sender.example.test',
        raw: new Response(raw as BodyInit).body,
        rawSize: raw.byteLength,
        setReject: (reason: string) => {
          throw new Error(reason)
        },
        to: email.to,
      } as unknown as ForwardableEmailMessage,
      bindings,
      {} as ExecutionContext,
      {
        fetch: async (_url, init) => {
          fromWorker.push(init.body as string)
          return answer()
        },
      },
    )
  }
  expect(fromWorker).toHaveLength(EMAILS.length)
  const stored = await createInboxDatabase(bindings.DB)
    .select({
      failure: messages.providerErrorCode,
      messageId: messages.id,
      subject: messages.subject,
      threadId: messages.threadId,
    })
    .from(messages)
  const unparsed = stored.filter(({ subject }) => subject === 'No subject')
  expect(new Set(unparsed.map(({ failure }) => failure))).toEqual(
    new Set([null, 'mime_parse_failed']),
  )
  const sent = fromWorker.map((body) => JSON.parse(JSON.parse(body).input))
  expect(sent.map(({ product }) => product)).toEqual([
    'Notewell, an iPhone app.',
    'Every product of Example.',
    'Notewell, an iPhone app.',
    'none. This mailbox belongs to the owner and has no product.',
    'Notewell, an iPhone app.',
  ])
  expect(sent[1].email.replyTo).toHaveLength(3)
  expect(sent[2].email.body).toBe('a'.repeat(7_999))
  expect(sent[3].email.attachments).toHaveLength(3)
  expect(sent[4].email.from).toBe(`${'n'.repeat(255)} <cut@sender.example.test>`)
  expect(sent[4].email.subject).toBe(`${'s'.repeat(997)} `)
  expect(sent[4].email.attachments).toHaveLength(2)

  const folder = await mkdtemp(join(tmpdir(), 'sorting-evals-'))
  onTestFinished(() => rm(folder, { force: true, recursive: true }))
  const api = createApiApp()
  const list = join(folder, 'list.jsonl')
  const version = join(folder, 'new.json')
  await writeFile(version, JSON.stringify(DOCUMENT))
  const { messageId, threadId } = stored[0]!
  await writeFile(
    list,
    JSON.stringify({ decidedBy: 'owner', label: 'real', messageId, reason: 'made up', threadId }),
  )
  const fromTool: string[] = []
  const printed: string[] = []
  const exitCode = await runEvals(['compare', '--list', list, '--new', version], {
    env: {
      GEMINI_API_KEY: 'synthetic-gemini-key',
      SIMPLE_INBOX_API_BASE_URL: 'https://inbox.example.test/api',
      SIMPLE_INBOX_TOKEN_READ: API_TOKEN,
    },
    fetch: async (url, init) => {
      if (url === DECISIONS_URL) {
        fromTool.push(init.body as string)
        return answer()
      }
      return api.fetch(new Request(url.replace('/api/v1/', '/v1/'), init), bindings)
    },
    now: Date.now,
    print: (line) => void printed.push(line),
    wait: async () => undefined,
    warn: (line) => void printed.push(line),
  })
  expect(printed.join('\n')).toContain('CHANGES: 0 emails')
  expect(printed.join('\n')).toMatch(/^live +7 +0 +0 +0 +7 +5 /mu)
  expect(exitCode).toBe(0)
  expect(fromTool.toSorted()).toEqual([...fromWorker, ...fromWorker].toSorted())
}, 60_000)
