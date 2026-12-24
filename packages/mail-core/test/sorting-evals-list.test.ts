import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  DAY,
  FakeInbox,
  LIVE,
  MINUTE,
  NOW,
  label,
  makeList,
  run,
  temporaryFolder,
  type NewEmail,
} from './support/evals'

const FREE_MAIL = 'gmail.com'
const MANUAL = { spamReason: 'manual' } as const
const repository = fileURLToPath(new URL('../../..', import.meta.url))

async function judge(email: NewEmail) {
  const inbox = new FakeInbox()
  const ids = inbox.receive(email)
  const { entries } = await makeList(inbox)
  expect(entries.every((entry) => entry.messageId === ids.messageId)).toBe(true)
  expect(entries.every((entry) => entry.threadId === ids.threadId)).toBe(true)
  return entries.map((entry) => `${entry.decidedBy}: ${entry.label}, ${entry.reason}`)
}

describe('the first evals list', () => {
  it.each<[string, NewEmail, string[]]>([
    ['a spam mark', MANUAL, ['owner: spam, marked as spam by hand']],
    ['a sender rule', { spamReason: 'blacklist_sender' }, ['owner: spam, caught by a sender rule']],
    ['a domain rule', { spamReason: 'blacklist_domain' }, ['owner: spam, caught by a domain rule']],
    ['spam in Trash', { ...MANUAL, isTrashed: true }, ['owner: spam, marked as spam by hand']],
    ['a blocked mailbox', { spamReason: 'blacklist_recipient' }, []],
    ['mail that nobody judged', {}, []],
    ['mail that sorting hid', { label: label('spam', 'gemini'), spamReason: 'sorting' }, []],
    [
      'a move by the owner',
      { label: label('worth_reading', 'owner') },
      ['owner: worth_reading, moved by hand'],
    ],
    [
      'a spam mark by the owner on sorted mail',
      { ...MANUAL, label: label('spam', 'owner') },
      ['owner: spam, marked as spam by hand'],
    ],
    [
      'a spam mark by a token on sorted mail',
      { ...MANUAL, label: label('support', 'gemini') },
      ['agent: spam, marked as spam with an API token'],
    ],
    [
      'a spam mark by a token after a move by the owner',
      { ...MANUAL, label: label('support', 'owner') },
      ['owner: support, moved by hand'],
    ],
  ])('judges %s', async (_name, email, expected) => {
    expect(await judge(email)).toEqual(expected)
  })

  it('takes the emails that the first answer was for, and nothing after it', async () => {
    const inbox = new FakeInbox()
    const at = NOW - 10 * DAY
    const from = 'ann@customer.test'
    const first = inbox.receive({ at, from })
    const thread = first.threadId
    inbox.receive({ at: at + MINUTE, from: 'ben@colleague.test', thread })
    const second = inbox.receive({ at: at + 2 * MINUTE, from, thread, sentAt: 0 })
    inbox.answer(thread, at + 3 * MINUTE)
    inbox.receive({ at: at + 4 * MINUTE, from, thread })
    inbox.answer(thread, at + 5 * MINUTE)

    const { entries } = await makeList(inbox)
    expect(entries).toEqual(
      [first, second].map((ids) => ({
        ...ids,
        decidedBy: 'owner',
        label: 'real',
        reason: 'answered',
      })),
    )
  })

  it('takes an answered email that sorting had hidden', async () => {
    const inbox = new FakeInbox()
    const { threadId } = inbox.receive({ label: label('spam', 'gemini'), spamReason: 'sorting' })
    inbox.answer(threadId, NOW)
    expect((await makeList(inbox)).entries).toMatchObject([{ label: 'real', reason: 'answered' }])
  })

  it('follows a spam mark on an answered email', async () => {
    const inbox = new FakeInbox()
    const { threadId } = inbox.receive(MANUAL)
    inbox.answer(threadId, NOW)
    expect((await makeList(inbox)).entries).toMatchObject([{ label: 'spam' }])
  })

  it('takes nothing from a conversation that the owner started', async () => {
    const inbox = new FakeInbox()
    const thread = inbox.startConversation(NOW - 3 * DAY)
    inbox.receive({ at: NOW - 2 * DAY, thread })
    inbox.answer(thread, NOW - DAY)
    expect((await makeList(inbox)).entries).toEqual([])
  })

  it('takes no mail between two inboxes of the owner', async () => {
    const inbox = new FakeInbox()
    inbox.addMailbox('sales@example.test')
    const { threadId } = inbox.receive({ from: 'sales@example.test' })
    inbox.answer(threadId, NOW)
    expect((await makeList(inbox)).entries).toEqual([])
  })

  it('takes nothing from a mailbox that is blocked now', async () => {
    const inbox = new FakeInbox()
    inbox.addMailbox('old@example.test', true)
    inbox.receive({ ...MANUAL, mailbox: 'old@example.test' })
    inbox.answer(inbox.receive({ mailbox: 'old@example.test' }).threadId, NOW)
    expect((await makeList(inbox)).entries).toEqual([])
  })

  it('takes no answered mail that was blocked for its mailbox', async () => {
    const inbox = new FakeInbox()
    inbox.answer(inbox.receive({ spamReason: 'blacklist_recipient' }).threadId, NOW)
    expect((await makeList(inbox)).entries).toEqual([])
  })

  it('leaves out mail that the Worker could not parse, and counts it', async () => {
    const inbox = new FakeInbox()
    const from = 'ann@pitch.test'
    for (let count = 0; count < 2; count += 1) inbox.receive({ ...MANUAL, from, isUnparsed: true })
    inbox.receive({ ...MANUAL, from })
    inbox.receive({ ...MANUAL, from })
    inbox.answer(inbox.receive({ isUnparsed: true }).threadId, NOW)
    inbox.receive({ isUnparsed: true })
    const { entries, out } = await makeList(inbox)
    expect(entries.map(({ reason }) => reason)).toEqual([
      'marked as spam by hand',
      'marked as spam by hand',
    ])
    expect(out).toContain('Left out, because the Worker could not parse them: 3 emails')
  })

  it('keeps two junk emails of one organisation, and all its answered mail', async () => {
    const inbox = new FakeInbox()
    for (const from of ['a@pitch.test', 'b@mail.pitch.test', 'c@news.pitch.test']) {
      inbox.receive({ ...MANUAL, from })
      inbox.answer(inbox.receive({ from }).threadId, NOW)
    }
    for (const from of ['a@one.co.uk', 'b@two.co.uk', 'c@three.co.uk']) {
      inbox.receive({ from, spamReason: 'blacklist_sender' })
    }
    const { entries, out } = await makeList(inbox)
    expect(entries.map(({ label: value, reason }) => `${value}, ${reason}`).toSorted()).toEqual([
      'real, answered',
      'real, answered',
      'real, answered',
      'spam, caught by a sender rule',
      'spam, caught by a sender rule',
      'spam, caught by a sender rule',
      'spam, marked as spam by hand',
      'spam, marked as spam by hand',
    ])
    expect(out).toContain('owner, spam, marked as spam by hand: 3 found, 2 kept')
    expect(out).toContain('owner, real, answered: 3 found, 3 kept')
    expect(out).toContain('Total: 8 emails, 3 real and 5 junk. 0 are held back.')
  })

  it('counts two people at one free mail provider apart', async () => {
    const inbox = new FakeInbox()
    for (const name of ['ann.example', 'ben.example']) {
      for (let count = 0; count < 3; count += 1) {
        inbox.receive({ ...MANUAL, from: `${name}@${FREE_MAIL}` })
      }
    }
    expect((await makeList(inbox)).entries).toHaveLength(4)
  })

  it('reads every page and gives the same list again, also from an older Worker', async () => {
    const inbox = new FakeInbox()
    for (let count = 0; count < 120; count += 1) {
      inbox.receive({ ...MANUAL, at: NOW - count * MINUTE })
    }
    const first = await makeList(inbox)
    expect(first.entries).toHaveLength(120)
    const ids = first.entries.map(({ messageId }) => messageId)
    expect(ids).toEqual(ids.toSorted())
    expect((await makeList(inbox)).text).toBe(first.text)
    inbox.messages.reverse()
    inbox.isBefore0011 = true
    expect((await makeList(inbox)).text).toBe(first.text)
  })

  it('only reads, and never asks Google', async () => {
    const inbox = new FakeInbox()
    inbox.receive(MANUAL)
    const { asked } = await makeList(inbox)
    expect(asked).toEqual([])
    expect(new Set(inbox.requests.map(({ method }) => method))).toEqual(new Set(['GET']))
  })
})

describe('the live version', () => {
  it('is written as a document that can be changed', async () => {
    const file = join(await temporaryFolder(), 'new.json')
    const { exitCode, out } = await run(['live', file])
    expect(exitCode).toBe(0)
    expect(out).toContain('Wrote version 7')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(LIVE)
  })

  it.each([
    ['before 0011', (inbox: FakeInbox) => void (inbox.isBefore0011 = true)],
    ['without a version', (inbox: FakeInbox) => void (inbox.live = null)],
  ])('is missing on a Worker %s', async (_name, change) => {
    const inbox = new FakeInbox()
    change(inbox)
    const folder = await temporaryFolder()
    const { err, exitCode } = await run(['live', join(folder, 'new.json')], { inbox })
    expect(exitCode).toBe(1)
    expect(err).toContain('no live sorting version')
  })

  it('needs a token for all inboxes', async () => {
    const inbox = new FakeInbox()
    inbox.respond = () => new Response(null, { status: 403 })
    const { err, exitCode } = await run(['live', join(await temporaryFolder(), 'new.json')], {
      inbox,
    })
    expect(exitCode).toBe(1)
    expect(err).toContain('Use a read token for all inboxes')
  })
})

describe.each(['list', 'live'])('the file that %s writes', (command) => {
  it('can be read by its owner only', async () => {
    const file = join(await temporaryFolder(), 'out')
    expect((await run([command, file])).exitCode).toBe(0)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('never replaces a file or a link', async () => {
    const folder = await temporaryFolder()
    await writeFile(join(folder, 'file'), 'keep')
    await symlink(join(folder, 'nowhere'), join(folder, 'link'))
    for (const name of ['file', 'link']) {
      const inbox = new FakeInbox()
      const { err, exitCode } = await run([command, join(folder, name)], { inbox })
      expect(exitCode).toBe(1)
      expect(err).toContain('exists already')
      expect(inbox.requests).toEqual([])
    }
    expect(await readFile(join(folder, 'file'), 'utf8')).toBe('keep')
  })

  it('is never in a copy of this repository, also through a link', async () => {
    const folder = await temporaryFolder()
    await symlink(join(repository, 'packages'), join(folder, 'link'))
    await mkdir(join(folder, 'copy', 'docs'), { recursive: true })
    await writeFile(join(folder, 'copy', 'package.json'), '{"name":"simple-inbox-cf"}')
    for (const place of [
      join(repository, 'docs'),
      join(folder, 'link'),
      join(folder, 'copy/docs'),
    ]) {
      const file = join(place, 'synthetic-output')
      const { err, exitCode } = await run([command, file])
      expect(exitCode).toBe(1)
      expect(err).toContain('inside a copy of this public repository')
      await expect(stat(file)).rejects.toThrow('ENOENT')
    }
  })
})
