import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  API_TOKEN,
  DAY,
  FakeInbox,
  GEMINI_KEY,
  HIDDEN,
  LIVE,
  MINUTE,
  NEW,
  NOW,
  UNSURE,
  WANTED,
  compare,
  filesIn,
  judged,
  junk,
  label,
  makeList,
  run,
  temporaryFolder,
  type Gemini,
} from './support/evals'

const REJECT = /^REJECT: the new version hides more real mail/u
const NOT_REJECTED = /^NOT REJECTED: .* This is not a go\./u
const NO_VERDICT = /^NO VERDICT: /u

const hides =
  (subject: string): Gemini =>
  (email, version) =>
    email.subject === subject && version === 'new' ? HIDDEN : WANTED

function changesIn(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith('  message '))
}

function rowOf(lines: readonly string[], name: string, section = 0): string[] {
  const rows = lines.filter((line) => new RegExp(`^${name} +\\d`, 'u').test(line))
  return rows[section]!.slice(name.length).trim().split(/ +/u)
}

describe('the verdict', () => {
  it('rejects an answered email that goes from 89 to 90 percent junk, and lists it first', async () => {
    const inbox = new FakeInbox()
    const other = inbox.receive({ subject: 'other' })
    const answered = inbox.receive({ subject: 'invitation' })
    const spam = inbox.receive({ subject: 'pitch' })
    const { exitCode, lines } = await compare(inbox, {
      entries: [judged(other), judged(answered), judged(spam, 'spam')],
      gemini: ({ subject }, version) => {
        if (subject === 'invitation') return junk(version === 'new' ? 90 : 89)
        if (subject === 'pitch') return version === 'new' ? HIDDEN : UNSURE
        return version === 'new' ? UNSURE : WANTED
      },
    })
    expect(exitCode).toBe(2)
    expect(lines.at(-1)).toMatch(REJECT)
    expect(lines.at(-1)).toContain('1 instead of 0 judged by the owner')
    const changes = changesIn(lines)
    expect(changes).toHaveLength(3)
    expect(changes[0]).toBe(
      `  message ${answered.messageId}  conversation ${answered.threadId}  real by owner  live: low_priority, to check, 89.0% junk  new: low_priority, hidden, 90.0% junk`,
    )
    expect(rowOf(lines, 'owner, open, live')).toEqual(['0', '1', '1', '0', '1', '0'])
    expect(rowOf(lines, 'owner, open, new')).toEqual(['1', '1', '0', '1', '0', '0'])
  })

  it('rejects for a held-back email without naming it, also when it is in the period', async () => {
    const inbox = new FakeInbox()
    const heldBack = inbox.receive({ at: NOW - DAY, isHeldBack: true, subject: 'invitation' })
    const { err, exitCode, lines, out } = await compare(inbox, {
      entries: [judged(heldBack)],
      gemini: hides('invitation'),
    })
    expect(exitCode).toBe(2)
    expect(lines.at(-1)).toMatch(REJECT)
    expect(lines).toContain(
      'Held back, not listed: 1 email, 1 of them real mail that only the new version hides',
    )
    expect(`${out}${err}`).not.toContain(heldBack.messageId)
    expect(rowOf(lines, 'owner, held back, new')).toEqual(['1', '0', '0', '0', '0', '0'])
  })

  it('rejects for the labels of agents alone', async () => {
    const inbox = new FakeInbox()
    const owners = inbox.receive({ subject: 'owner' })
    const agents = inbox.receive({ subject: 'agent' })
    const { exitCode, lines } = await compare(inbox, {
      entries: [judged(owners), judged(agents, 'support', 'agent')],
      gemini: ({ subject }, version) =>
        (subject === 'owner') === (version === 'live') ? HIDDEN : WANTED,
    })
    expect(exitCode).toBe(2)
    expect(lines.at(-1)).toContain('1 instead of 0 judged by the agent.')
    expect(rowOf(lines, 'agent, open, new')).toEqual(['1', '0', '0', '0', '0', '0'])
  })

  it('lists every changed email of a version that is too strict and passes the counts', async () => {
    const inbox = new FakeInbox()
    const answered = inbox.receive({ subject: 'answered' })
    const company = [1, 2, 3].map((day) =>
      inbox.receive({ at: NOW - day * DAY, subject: 'company' }),
    )
    const { exitCode, lines } = await compare(inbox, {
      entries: [judged(answered)],
      gemini: hides('company'),
    })
    expect(exitCode).toBe(0)
    expect(lines.at(-1)).toMatch(NOT_REJECTED)
    expect(lines.at(-1)).toContain('The owner must first see the 3 listed emails.')
    expect(lines).toContain('Other mail that only the new version hides: 3')
    for (const { messageId, threadId } of company) {
      expect(
        changesIn(lines).filter((line) => line.includes(messageId) && line.includes(threadId)),
      ).toHaveLength(1)
    }
  })

  it('lists a change of the label alone', async () => {
    const inbox = new FakeInbox()
    const { messageId } = inbox.receive({ at: NOW - DAY })
    const { lines } = await compare(inbox, {
      entries: [judged(inbox.receive())],
      gemini: (_email, version) =>
        version === 'live'
          ? { support: 0.7, worth_reading: 0.3, low_priority: 0, spam: 0 }
          : { support: 0.3, worth_reading: 0.7, low_priority: 0, spam: 0 },
    })
    expect(changesIn(lines).some((line) => line.includes(messageId))).toBe(true)
  })

  it('finds no change between the live version and itself, and prints the same twice', async () => {
    const inbox = new FakeInbox()
    const entries = [judged(inbox.receive({ subject: 'a' })), judged(inbox.receive(), 'spam')]
    inbox.receive({ at: NOW - DAY })
    const args = ['--until', new Date(NOW).toISOString()]
    const options = { args, entries, gemini: () => UNSURE, new: LIVE }
    const first = await compare(inbox, options)
    inbox.receive({ at: NOW + MINUTE })
    const second = await compare(inbox, { ...options, now: NOW + DAY })
    expect(first.exitCode).toBe(0)
    expect(first.lines).toContain('CHANGES: 0 emails')
    expect(first.asked).toHaveLength(6)
    expect(second.lines).toEqual(first.lines)
  })

  it('uses the cut-offs of each version', async () => {
    const inbox = new FakeInbox()
    const { exitCode, lines } = await compare(inbox, {
      entries: [judged(inbox.receive())],
      gemini: () => junk(85),
      new: { ...LIVE, cutoffs: { hide: 0.8, show: 0.6 } },
    })
    expect(exitCode).toBe(2)
    expect(changesIn(lines)[0]).toContain(
      'live: low_priority, to check, 85.0% junk  new: low_priority, hidden, 85.0% junk',
    )
  })

  it.each([[], [{ right: 'spam' as const }]])(
    'refuses a list without real mail (%#)',
    async (...rights) => {
      const inbox = new FakeInbox()
      const { asked, err, exitCode } = await compare(inbox, {
        entries: rights.map(({ right }) => judged(inbox.receive(), right)),
      })
      expect(exitCode).toBe(1)
      expect(err).toContain('The list has no real mail')
      expect(asked).toEqual([])
    },
  )
})

describe('what decides before Gemini', () => {
  it('rejects a sender rule that hides a real email', async () => {
    const inbox = new FakeInbox()
    const email = inbox.receive({ from: 'ann@mail.customer.test' })
    const { asked, exitCode, lines } = await compare(inbox, {
      entries: [judged(email)],
      new: { ...NEW, senderRules: [{ kind: 'domain', label: 'spam', value: 'customer.test' }] },
    })
    expect(exitCode).toBe(2)
    expect(asked.map(({ version }) => version)).toEqual(['live'])
    expect(changesIn(lines)[0]).toContain('new: spam, hidden, by rule')
  })

  it('never asks about mail in a conversation that the owner has written in', async () => {
    const inbox = new FakeInbox()
    const { threadId } = inbox.receive({ at: NOW - 60 * DAY, label: label('support', 'gemini') })
    inbox.answer(threadId, NOW - 50 * DAY)
    inbox.receive({ at: NOW - DAY, subject: 'reply', thread: threadId })
    const { asked, lines } = await compare(inbox, {
      entries: [judged(inbox.receive({ subject: 'listed' }))],
      gemini: hides('reply'),
    })
    expect(asked.map(({ subject }) => subject)).toEqual(['listed', 'listed'])
    expect(rowOf(lines, 'new')).toEqual(['1', '0', '0', '0', '1', '0', '0.0000'])
  })

  it('shows an email that the Worker could not parse, without a rule or a call', async () => {
    const inbox = new FakeInbox()
    const unparsed = inbox.receive({ at: NOW - DAY, from: 'ann@customer.test', isUnparsed: true })
    const parsed = inbox.receive({ subject: 'parsed' })
    const { asked, exitCode, lines } = await compare(inbox, {
      entries: [judged(unparsed), judged(parsed)],
      gemini: ({ subject }, version) =>
        (subject === 'parsed') === (version === 'new') ? HIDDEN : WANTED,
      new: { ...NEW, senderRules: [{ kind: 'domain', label: 'spam', value: 'customer.test' }] },
    })
    expect(asked.map(({ subject }) => subject)).toEqual(['parsed', 'parsed'])
    expect(rowOf(lines, 'live')).toEqual(['1', '0', '0', '0', '1', '0', '0.0000'])
    expect(rowOf(lines, 'new')).toEqual(['1', '0', '0', '0', '1', '0', '0.0000'])
    expect(changesIn(lines)).toHaveLength(1)
    expect(exitCode).toBe(2)
  })

  it.each([
    ['another subject', { subject: 'Subject' }],
    ['another text', { subject: 'No subject', text: 'Text' }],
    [
      'a message ID',
      {
        subject: 'No subject',
        text: 'This message was captured, but its MIME content could not be parsed.',
      },
    ],
  ])('asks about a parsed email with %s', async (_name, email) => {
    const inbox = new FakeInbox()
    const { asked } = await compare(inbox, { entries: [judged(inbox.receive(email))] })
    expect(asked).toHaveLength(2)
  })

  it('counts blocked mail of the period, and asks about it only when it is on the list', async () => {
    const inbox = new FakeInbox()
    inbox.addMailbox('old@example.test', true)
    const at = NOW - DAY
    inbox.receive({ at, spamReason: 'blacklist_sender', subject: 'blocked' })
    inbox.receive({ at, mailbox: 'old@example.test', subject: 'blocked' })
    const listed = inbox.receive({ at, spamReason: 'blacklist_domain', subject: 'listed' })
    inbox.receive({ at, subject: 'open' })
    const { asked, lines } = await compare(inbox, {
      entries: [judged(listed, 'spam'), judged(inbox.receive({ subject: 'real' }))],
      gemini: () => UNSURE,
    })
    expect(new Set(asked.map(({ subject }) => subject))).toEqual(
      new Set(['listed', 'open', 'real']),
    )
    expect(rowOf(lines, 'live')).toEqual(['4', '3', '0', '1', '0', '1', '0.0001'])
    expect(lines).toContain('This run, with the list: 6 answers from Gemini, 0.0006 USD.')
  })
})

describe('the period', () => {
  it('follows the time of arrival, not the Date header', async () => {
    const inbox = new FakeInbox()
    const recent = { at: NOW - DAY, subject: 'recent' }
    inbox.receive({ ...recent, sentAt: 0 })
    const { threadId } = inbox.receive({ at: NOW - 90 * DAY, subject: 'old', sentAt: NOW })
    inbox.receive({ ...recent, sentAt: 0, thread: threadId })
    for (let count = 0; count < 60; count += 1) {
      inbox.receive({ at: NOW - 40 * DAY, subject: 'old' })
    }
    const { asked, lines } = await compare(inbox, {
      entries: [judged(inbox.receive({ subject: 'listed' }))],
    })
    expect(new Set(asked.map(({ subject }) => subject))).toEqual(new Set(['listed', 'recent']))
    expect(rowOf(lines, 'live')).toEqual(['2', '0', '0', '0', '2', '2', '0.0002'])
  })

  it('has the length and the end that were asked for', async () => {
    const inbox = new FakeInbox()
    for (const [subject, days] of [
      ['too new', 1],
      ['inside', 3],
      ['too old', 5],
    ] as const) {
      const { threadId } = inbox.receive({ at: NOW - days * DAY, subject })
      inbox.receive({ at: NOW - DAY, subject: 'too new', thread: threadId })
    }
    const { asked, out } = await compare(inbox, {
      args: ['--days', '2', '--until', new Date(NOW - 2 * DAY).toISOString()],
      entries: [judged(inbox.receive({ subject: 'listed' }))],
    })
    expect(new Set(asked.map(({ subject }) => subject))).toEqual(new Set(['listed', 'inside']))
    expect(out).toContain('Period: after 2026-12-16T12:00:00.000Z, until 2026-12-18T12:00:00.000Z.')
  })
})

describe('a Worker from before 0011', () => {
  it('works with --live, and says so without it', async () => {
    const inbox = new FakeInbox()
    inbox.isBefore0011 = true
    const entries = [judged(inbox.receive({ subject: 'a' }))]
    const gemini = hides('a')
    const without = await compare(inbox, { entries, gemini })
    expect(without.exitCode).toBe(1)
    expect(without.err).toContain('Pass one with --live <file>.')
    expect(without.asked).toEqual([])
    expect((await compare(inbox, { entries, gemini, live: LIVE })).exitCode).toBe(2)
  })
})

describe('failures', () => {
  it('asks again after a temporary failure, and waits longer each time', async () => {
    const inbox = new FakeInbox()
    const answers = [429, 500, 503].map((status) => new Response(null, { status }))
    const { asked, exitCode, waits } = await compare(inbox, {
      entries: [judged(inbox.receive())],
      gemini: (_email, version) => (version === 'live' && answers.shift()) || WANTED,
    })
    expect(exitCode).toBe(0)
    expect(asked).toHaveLength(5)
    expect(waits).toEqual([1_000, 2_000, 4_000])
  })

  it('reads mail again after a temporary failure', async () => {
    const inbox = new FakeInbox()
    const { threadId } = inbox.receive({ spamReason: 'manual' })
    const failures = [503, 429]
    inbox.respond = (path) => {
      const status = path.endsWith(threadId) ? failures.shift() : undefined
      return status === undefined ? undefined : new Response(null, { status })
    }
    expect((await makeList(inbox)).entries).toHaveLength(1)
  })

  it('gives no verdict when an email gets no answer, and names it unless it is held back', async () => {
    const inbox = new FakeInbox()
    const open = inbox.receive({ subject: 'unlucky' })
    const heldBack = inbox.receive({ isHeldBack: true, subject: 'unlucky' })
    const { asked, exitCode, lines, out } = await compare(inbox, {
      entries: [judged(open), judged(heldBack), judged(inbox.receive({ subject: 'hidden' }))],
      gemini: ({ subject }, version) => {
        if (version === 'live') return WANTED
        return subject === 'unlucky' ? new Response(null, { status: 503 }) : HIDDEN
      },
    })
    expect(exitCode).toBe(1)
    expect(lines.at(-1)).toMatch(NO_VERDICT)
    expect(lines.at(-1)).toContain('2 emails got no answer')
    expect(lines).toContain(`  message ${open.messageId}  conversation ${open.threadId}  http_503`)
    expect(out).not.toContain(heldBack.messageId)
    expect(asked.filter(({ subject }) => subject === 'unlucky')).toHaveLength(2 + 2 * 5)
  })

  it('stops asking when Google answers nothing, and still counts every email', async () => {
    const inbox = new FakeInbox()
    const entries = Array.from({ length: 60 }, () => judged(inbox.receive()))
    const { asked, exitCode, lines } = await compare(inbox, {
      entries,
      gemini: () => new Response(null, { status: 403 }),
    })
    expect(exitCode).toBe(1)
    expect(asked.length).toBeLessThan(20)
    expect(lines.at(-1)).toContain('60 emails got no answer')
  })

  it.each([
    ['an unknown conversation', 'http_404'],
    ['another conversation', 'not_in_this_conversation'],
  ])('gives no verdict when a list entry points to %s', async (name, failure) => {
    const inbox = new FakeInbox()
    const email = inbox.receive({ subject: 'lost' })
    const other = inbox.receive({ subject: 'found' })
    if (name === 'an unknown conversation') inbox.messages.shift()
    const { exitCode, lines } = await compare(inbox, {
      entries: [
        judged({ ...email, threadId: name.startsWith('an ') ? email.threadId : other.threadId }),
        judged(other),
      ],
    })
    expect(exitCode).toBe(1)
    expect(lines.at(-1)).toContain('1 list entry cannot be read')
    expect(changesIn(lines)).toHaveLength(1)
    expect(changesIn(lines)[0]).toContain(email.messageId)
    expect(changesIn(lines)[0]).toContain(failure)
  })

  it.each([
    ['http_403', () => new Response(null, { status: 403 })],
    ['http_500', () => new Response(null, { status: 500 })],
    ['invalid_answer', () => new Response('{')],
  ])(
    'fails without an ID when a conversation of the period cannot be read (%s)',
    async (failure, respond) => {
      const inbox = new FakeInbox()
      const heldBack = inbox.receive({ at: NOW - DAY, isHeldBack: true })
      const entries = [judged(heldBack), judged(inbox.receive())]
      inbox.respond = (path) => (path.endsWith(heldBack.threadId) ? respond() : undefined)
      for (const result of [await compare(inbox, { entries }), await makeList(inbox)]) {
        expect(result.exitCode).toBe(1)
        expect(result.asked).toEqual([])
        expect(result.err).toContain(`A conversation cannot be read: ${failure}.`)
        for (const id of [heldBack.threadId, heldBack.messageId]) {
          expect(`${result.out}${result.err}`).not.toContain(id)
        }
      }
    },
  )

  it.each([
    ['an unknown field', { size: 3 }, 'only these fields are allowed'],
    ['a subject', { subject: 'Private' }, 'only these fields are allowed'],
    ['an address in the reason', { reason: 'from sam@sender.test' }, 'without @'],
    ['two lines in the reason', { reason: 'one\ntwo' }, 'one line'],
    ['a long reason', { reason: 'a'.repeat(201) }, '1 to 200'],
    ['no reason', { reason: undefined }, '1 to 200'],
    ['another label', { label: 'good' }, 'label must be'],
    ['another decider', { decidedBy: 'gemini' }, 'decidedBy must be'],
    ['another message ID', { messageId: '7' }, 'messageId is not'],
    ['another conversation ID', { threadId: '../mailboxes' }, 'threadId is not'],
  ])('refuses a list entry with %s', async (_name, change, message) => {
    const inbox = new FakeInbox()
    const good = judged(inbox.receive())
    const { err, exitCode } = await compare(inbox, {
      entries: [good, { ...judged(inbox.receive()), ...change }],
    })
    expect(exitCode).toBe(1)
    expect(err).toContain('list.jsonl, line 2: ')
    expect(err).toContain(message)
    expect(err).not.toContain('Private')
    expect(inbox.requests).toEqual([])
  })

  it('refuses the same message twice', async () => {
    const entry = judged(new FakeInbox().receive())
    const { err, exitCode } = await compare(new FakeInbox(), {
      entries: [entry, { ...entry, label: 'spam' }],
    })
    expect(exitCode).toBe(1)
    expect(err).toContain('line 2: this message is on line 1 already')
  })

  it.each([
    [[]],
    [['compare']],
    [['list']],
    [['list', 'a', 'b']],
    [['list', 'a', '--days', '3']],
    [['compare', '--list', 'a', '--new', 'b', '--remote']],
  ])('shows the usage for %j', async (args) => {
    const { err, exitCode } = await run(args)
    expect(exitCode).toBe(1)
    expect(err).toContain('Usage: ')
  })

  it.each([
    [['--days', '0'], '--days must be'],
    [['--until', 'yesterday'], '--until must be a time'],
    [['--until', '2027-01-01T00:00:00Z'], 'must not be in the future'],
  ])('refuses %j', async (args, message) => {
    const { err, exitCode } = await compare(new FakeInbox(), { args })
    expect(exitCode).toBe(1)
    expect(err).toContain(message)
  })

  it.each([
    'http://inbox.example.test/api',
    'https://inbox.example.test',
    'https://name:secret@inbox.example.test/api',
    'https://inbox.example.test/api?x=1',
    'inbox.example.test/api',
  ])('sends the token to no address such as %s', async (address) => {
    const inbox = new FakeInbox()
    const { err, exitCode } = await run(['live', join(await temporaryFolder(), 'out')], {
      env: { SIMPLE_INBOX_API_BASE_URL: address, SIMPLE_INBOX_TOKEN_READ: API_TOKEN },
      inbox,
    })
    expect(exitCode).toBe(1)
    expect(err).toBe('SIMPLE_INBOX_API_BASE_URL must be an https address that ends in /api.')
    expect(inbox.requests).toEqual([])
  })
})

describe('mail text, the token, and the key', () => {
  const MARKER = 'zebra'

  function markedInbox() {
    const inbox = new FakeInbox()
    const text = { subject: `${MARKER} subject`, text: `${MARKER} text` }
    const answered = inbox.receive({ ...text, from: `${MARKER}@customer.test` })
    inbox.answer(answered.threadId, NOW - 39 * DAY)
    inbox.receive({ ...text, from: `${MARKER}@pitch.test`, spamReason: 'manual' })
    inbox.receive({ ...text, at: NOW - DAY, from: `${MARKER}@news.test` })
    return { answered, inbox }
  }

  const brokenJson = () => new Response(`{"${MARKER}": ${MARKER}`)
  const otherShape = () => Response.json({ [MARKER]: MARKER, mailboxes: [{ address: MARKER }] })

  async function runEverything(
    inbox: FakeInbox,
    answered: { messageId: string; threadId: string },
    gemini: Gemini,
  ) {
    const folder = await temporaryFolder()
    const list = await makeList(inbox)
    const results = [
      list,
      await run(['live', join(folder, 'live.json')], { gemini, inbox }),
      await compare(inbox, { entries: [judged(answered)], gemini }),
    ]
    const printed = results.map(({ err, out }) => `${out}\n${err}`).join('\n')
    return `${printed}\n${list.text}\n${await filesIn(folder)}`
  }

  it.each<[string, Gemini, ((path: string) => Response | undefined) | undefined]>([
    ['good answers', hides(`${MARKER} subject`), undefined],
    ['broken JSON from Google', brokenJson, undefined],
    ['another shape from Google', otherShape, undefined],
    ['an error from Google', () => new Response(MARKER, { status: 400 }), undefined],
    ['broken JSON from Simple Inbox', () => WANTED, brokenJson],
    ['another shape from Simple Inbox', () => WANTED, otherShape],
    ['an error from Simple Inbox', () => WANTED, () => new Response(MARKER, { status: 500 })],
    [
      'a broken conversation',
      () => WANTED,
      (path) => (path.startsWith('/v1/threads/') ? brokenJson() : undefined),
    ],
    [
      'a conversation of another shape',
      () => WANTED,
      (path) => (path.startsWith('/v1/threads/') ? otherShape() : undefined),
    ],
    [
      'a redirect',
      () => WANTED,
      () => new Response(null, { headers: { location: `https://${MARKER}.test` }, status: 302 }),
    ],
  ])('are in no output and no file with %s', async (_name, gemini, respond) => {
    const { answered, inbox } = markedInbox()
    if (respond !== undefined) inbox.respond = respond
    const everything = await runEverything(inbox, answered, gemini)
    expect(everything).not.toContain(MARKER)
    expect(everything).not.toContain(API_TOKEN)
    expect(everything).not.toContain(GEMINI_KEY)
    expect(everything).not.toContain('unexpectedly')
  })

  it.each([
    ['a list', { list: `{"messageId": "${MARKER}"` }, 'not a JSON object'],
    ['a list with another field', { list: `{"${MARKER}": 1}` }, 'only these fields'],
    ['a new version', { new: { [MARKER]: MARKER } }, 'not a valid sorting document'],
    ['a live version', { live: { ...LIVE, model: MARKER.toUpperCase() } }, 'Check: model.'],
  ])('are in no error about %s', async (_name, options, message) => {
    const { answered, inbox } = markedInbox()
    const { err, exitCode } = await compare(inbox, { entries: [judged(answered)], ...options })
    expect(exitCode).toBe(1)
    expect(err).toContain(message)
    expect(err).not.toMatch(new RegExp(MARKER, 'iu'))
  })

  it('are in no error about a file that is not JSON', async () => {
    const file = join(await temporaryFolder(), 'new.json')
    await writeFile(file, `${MARKER} is not JSON`)
    const list = join(await temporaryFolder(), 'list.jsonl')
    await writeFile(list, '')
    const { err } = await run(['compare', '--list', list, '--new', file])
    expect(err).toBe(`${file} is not JSON.`)
  })

  it('go to Google by POST and to Simple Inbox by GET', async () => {
    const { answered, inbox } = markedInbox()
    const { asked } = await compare(inbox, { entries: [judged(answered)] })
    expect(asked).toHaveLength(4)
    expect(new Set(inbox.requests.map(({ method }) => method))).toEqual(new Set(['GET']))
  })
})
