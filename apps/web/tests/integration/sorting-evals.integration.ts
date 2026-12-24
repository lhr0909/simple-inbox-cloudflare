import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_SORTING_DOCUMENT,
  type ApiTokenCreatedResponse,
  type SortingDocument,
  type SortingProbabilities,
  type ThreadListResponse,
} from '@cloudflare-inbox/contracts'
import {
  migrateAndSeedHarness,
  sameOriginHeaders,
  sessionCookie,
  setHarnessSorting,
  startInboxTestHarness,
  TEST_IDS,
  TEST_MAGIC_TOKEN,
  type InboxTestHarness,
} from '@cloudflare-inbox/test-harness'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runEvals } from '../../../../packages/mail-core/scripts/evals/command'

const LIVE: SortingDocument = {
  ...DEFAULT_SORTING_DOCUMENT,
  products: [{ line: 'Notewell, an iPhone app.', match: 'inbox@example.test' }],
}
const NEW: SortingDocument = {
  ...LIVE,
  criteria: { ...LIVE.criteria, spam: 'Any email.' },
}
const WANTED = { support: 1, worth_reading: 0, low_priority: 0, spam: 0 }
const SPAM = { support: 0, worth_reading: 0, low_priority: 0, spam: 1 }

describe('evals for mail sorting against the built Worker', () => {
  let harness: InboxTestHarness
  let cookie: string
  let folder: string
  let token: string

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'sorting-evals-'))
    harness = await startInboxTestHarness()
    await migrateAndSeedHarness(harness)
    cookie = sessionCookie(
      await request('/auth/magic-links/verify', { token: TEST_MAGIC_TOKEN }, {}),
    )
    const created = await request('/auth/api-tokens', {
      expiresAt: null,
      mailboxIds: null,
      name: 'Read only',
      scopes: ['read'],
    })
    token = ((await created.json()) as ApiTokenCreatedResponse).token
  })

  afterAll(async () => {
    await harness.close()
    await rm(folder, { force: true, recursive: true })
  })

  function request(
    path: string,
    body: unknown,
    headers = sameOriginHeaders(harness.origin, cookie),
    method = 'POST',
  ) {
    return fetch(`${harness.origin}/api/v1${path}`, {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
      method,
    })
  }

  async function deliver(subject: string): Promise<string> {
    const name = subject.replaceAll(' ', '-')
    await harness.worker.email({
      from: `${name}@${name}.test`,
      raw: [
        `From: ${name}@${name}.test`,
        'To: inbox@example.test',
        `Subject: ${subject}`,
        `Message-ID: <${name}@example.test>`,
        'Date: Sat, 01 Jan 2000 00:00:00 +0000',
        '',
        `Body of ${subject}`,
      ].join('\r\n'),
      to: 'inbox@example.test',
    })
    const response = await fetch(
      `${harness.origin}/api/v1/threads?mailboxId=${TEST_IDS.mailbox}&folder=all`,
      { headers: { authorization: `Bearer ${token}` } },
    )
    const { items } = (await response.json()) as ThreadListResponse
    return items.find((item) => item.subject === subject)!.id
  }

  async function reply(threadId: string) {
    const form = new FormData()
    form.append('to', 'question@question.test')
    form.append('subject', 'Re: question')
    form.append('body', 'An answer.')
    form.append('format', 'plain')
    const response = await fetch(`${harness.origin}/api/v1/threads/${threadId}/messages`, {
      body: form,
      headers: {
        ...sameOriginHeaders(harness.origin, cookie),
        'idempotency-key': crypto.randomUUID(),
      },
      method: 'POST',
    })
    expect(response.status).toBe(201)
  }

  async function run(
    args: readonly string[],
    decide: (subject: string, isNew: boolean) => SortingProbabilities = () => WANTED,
  ) {
    const printed: string[] = []
    const asked: string[] = []
    const exitCode = await runEvals(args, {
      env: {
        GEMINI_API_KEY: 'synthetic-gemini-key',
        SIMPLE_INBOX_API_BASE_URL: `${harness.origin}/api`,
        SIMPLE_INBOX_TOKEN_READ: token,
      },
      fetch: async (url, init) => {
        if (url.startsWith(harness.origin)) return fetch(url, init)
        const body = JSON.parse(init.body as string)
        const { email, product } = JSON.parse(body.input)
        expect(product).toBe('Notewell, an iPhone app.')
        const isNew = body.questions.label.criteria.spam === NEW.criteria.spam
        asked.push(email.subject)
        return Response.json({
          answers: { label: { probabilities: decide(email.subject, isNew) } },
          usage: { total_input_tokens: 10 },
        })
      },
      now: Date.now,
      print: (line) => void printed.push(line),
      wait: async () => undefined,
      warn: (line) => void printed.push(line),
    })
    return { asked, exitCode, output: printed.join('\n') }
  }

  it('makes the list and compares two versions with a read-only token', async () => {
    const question = await deliver('question')
    const junk = await deliver('junk')
    await deliver('newsletter')
    await reply(question)
    expect(
      (
        await request(
          `/threads/${junk}/state`,
          { location: 'spam' },
          sameOriginHeaders(harness.origin, cookie),
          'PATCH',
        )
      ).status,
    ).toBe(204)

    const live = join(folder, 'live.json')
    expect(await run(['live', live])).toMatchObject({
      exitCode: 1,
      output: expect.stringContaining('no live sorting version'),
    })
    const versionId = await setHarnessSorting(harness, { document: LIVE, mode: 'watch' })
    expect((await run(['live', live])).output).toContain(`Wrote version ${versionId}`)
    expect(JSON.parse(await readFile(live, 'utf8'))).toEqual(LIVE)

    const list = join(folder, 'list.jsonl')
    expect((await run(['list', list])).exitCode).toBe(0)
    const entries = (await readFile(list, 'utf8')).trim().split('\n')
    expect(entries.map((line) => JSON.parse(line))).toEqual([
      {
        decidedBy: 'owner',
        label: 'real',
        messageId: expect.any(String),
        reason: 'answered',
        threadId: question,
      },
      {
        decidedBy: 'owner',
        label: 'spam',
        messageId: expect.any(String),
        reason: 'marked as spam by hand',
        threadId: junk,
      },
    ])

    const next = join(folder, 'new.json')
    await writeFile(next, JSON.stringify(NEW))
    const compare = ['compare', '--list', list, '--new', next]
    const rejected = await run(compare, (subject, isNew) =>
      isNew || subject === 'junk' ? SPAM : WANTED,
    )
    expect(rejected.exitCode).toBe(2)
    expect(rejected.output).toContain(`Live: version ${versionId}.`)
    expect(rejected.output).toMatch(/\nREJECT: .* 1 instead of 0 judged by the owner\.$/u)
    expect(rejected.asked.toSorted()).toEqual([
      'junk',
      'junk',
      'newsletter',
      'newsletter',
      'question',
      'question',
    ])
    const accepted = await run(compare, (subject) => (subject === 'junk' ? SPAM : WANTED))
    expect(accepted.exitCode).toBe(0)
    expect(accepted.output).toContain('CHANGES: 0 emails')
  })
})
