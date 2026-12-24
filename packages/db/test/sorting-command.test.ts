import { DEFAULT_SORTING_DOCUMENT } from '@cloudflare-inbox/contracts/sorting'
import { afterEach, describe, expect, it } from 'vitest'

import { runSortingCommand } from '../scripts/sorting-command'
import { SortingRepository } from '../src/repositories/sorting'
import { TestD1Database } from './support/d1'
import { insertMailbox, NOW } from './support/fixtures'

const databases: TestD1Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

const VALID = {
  ...DEFAULT_SORTING_DOCUMENT,
  products: [
    { match: 'support@example.test', line: `Notewell; it's an "app" -- 100% 'safe' /* 录音 */` },
    { match: 'other.example.test', line: 'A domain needs no mailbox.' },
  ],
}

function setup(files: Record<string, string> = { 'valid.json': JSON.stringify(VALID) }) {
  const db = new TestD1Database()
  databases.push(db)
  insertMailbox(db.sqlite, 'support', 'support@example.test')
  let now = NOW
  const run = async (...args: string[]) => {
    const lines: string[] = []
    await runSortingCommand(args, {
      execute: async (sql) => db.sqlite.prepare(sql).all(),
      now: () => (now += 1),
      print: (line) => void lines.push(line),
      readFile: async (path) => files[path]!,
    })
    return lines.join('\n')
  }
  const live = () => new SortingRepository(db.asD1()).live()
  const settings = () => db.sqlite.prepare('SELECT * FROM sorting_settings').get()
  return { db, live, run, settings }
}

describe('sorting versions from the command line', () => {
  it('prints a default document that can be saved', async () => {
    const { run } = setup()
    const printed = await run('default')
    expect(JSON.parse(printed)).toEqual(DEFAULT_SORTING_DOCUMENT)
    const other = setup({ 'default.json': printed })
    expect(await other.run('save', 'default.json')).toContain('Saved version 1.')
  })

  it('saves without switching, switches, turns on, and goes back a version', async () => {
    const { live, run } = setup()
    expect(await run('status')).toBe('Mode: off. Live version: none.')
    expect(await run('save', 'valid.json', '--note', "Simon's first")).toBe(
      'Saved version 1. It is not live yet. To switch to it: use 1',
    )
    expect(await live()).toEqual({ mode: 'off', version: null })
    expect(await run('use', '1')).toBe('Mode: off. Live version: 1.')
    expect(await run('mode', 'watch')).toBe('Mode: watch. Live version: 1.')
    await run('save', 'valid.json')
    expect(await run('use', '2')).toBe('Mode: watch. Live version: 2.')
    expect(await run('mode', 'on')).toBe('Mode: on. Live version: 2.')
    expect(await run('use', '1')).toBe('Mode: on. Live version: 1.')
    const { mode, version } = await live()
    expect(mode).toBe('on')
    expect(JSON.parse(version!.document)).toEqual(VALID)
    expect(version!.note).toBe("Simon's first")
    expect((await run('status')).split('\n')).toEqual([
      'Mode: on. Live version: 1.',
      `* 1  ${new Date(NOW + 1).toISOString()}  Simon's first`,
      expect.stringMatching(/^ {2}2 {2}\S+$/u),
    ])
    expect(await run('mode', 'off')).toBe('Mode: off. Live version: 1.')
  })

  it('changes nothing when use or mode is repeated', async () => {
    const { run, settings } = setup()
    await run('save', 'valid.json')
    await run('use', '1')
    await run('mode', 'on')
    const before = settings()
    await run('use', '1')
    await run('mode', 'on')
    expect(settings()).toEqual(before)
  })

  it.each([
    ['text that is not JSON', '{', 'is not JSON'],
    ['a document with an unknown field', JSON.stringify({ ...VALID, url: 'x' }), 'document:'],
    [
      'a cut-off out of range',
      JSON.stringify({ ...VALID, cutoffs: { hide: 2, show: 0.6 } }),
      'cutoffs.hide',
    ],
    [
      'a product for an address that is not a mailbox',
      JSON.stringify({ ...VALID, products: [{ match: 'suport@example.test', line: 'x' }] }),
      'suport@example.test',
    ],
    [
      'a document that D1 cannot take in one statement',
      JSON.stringify({
        ...VALID,
        products: Array.from({ length: 250 }, (_, index) => ({
          match: `d${index}.example.test`,
          line: 'x'.repeat(500),
        })),
      }),
      'too large',
    ],
  ])('refuses %s and saves nothing', async (_name, text, message) => {
    const { db, run } = setup({ 'bad.json': text })
    await expect(run('save', 'bad.json')).rejects.toThrow(message)
    expect(db.sqlite.prepare('SELECT * FROM sorting_versions').all()).toEqual([])
  })

  it('refuses to use a missing or unreadable version, or to turn on without one', async () => {
    const { db, live, run } = setup()
    await expect(run('use', '1')).rejects.toThrow('There is no version 1.')
    await expect(run('use', '1; DROP TABLE messages')).rejects.toThrow('not a version number')
    await expect(run('mode', 'on')).rejects.toThrow('There is no live version.')
    await expect(run('mode', 'maybe')).rejects.toThrow('not a mode')
    db.sqlite.exec("INSERT INTO sorting_versions VALUES (1, '{}', '', 1)")
    await expect(run('use', '1')).rejects.toThrow('Version 1 is not a valid document')
    expect(await live()).toEqual({ mode: 'off', version: null })
    db.sqlite.exec("INSERT INTO sorting_settings VALUES (1, 'on', 1, 1)")
    await expect(run('mode', 'watch')).rejects.toThrow('Version 1 is not a valid document')
    expect(await run('mode', 'off')).toBe('Mode: off. Live version: 1.')
  })

  it.each([[], ['save'], ['use'], ['mode'], ['save', 'valid.json', '--not'], ['status', 'x']])(
    'explains itself after %j',
    async (...args) => {
      await expect(setup().run(...args)).rejects.toThrow('Usage:')
    },
  )
})
