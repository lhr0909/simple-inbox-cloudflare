import { parseArgs } from 'node:util'

import { IsoDateTimeSchema } from '@cloudflare-inbox/contracts/primitives'
import type { SortingDocument } from '@cloudflare-inbox/contracts/sorting'

import { compareVersions, type Period } from './compare'
import { checkNewFile, readDocument, readText, writeNewFile } from './files'
import { readLiveVersion } from './inbox'
import { EvalsError, type EvalsIo } from './io'
import { formatList, makeFirstList, parseList } from './list'
import { writeReport } from './report'

export const USAGE = `Usage: pnpm --silent sorting:evals <command>

  list <file>   Make the first evals list from the mail that the owner judged.
  live <file>   Write the live version, as the start of a new one.
  compare --list <file> --new <file> [--live <file>] [--days 30] [--until <ISO time>]
                Compare a new version with the live one. It sends the mail to Google.

Set SIMPLE_INBOX_API_BASE_URL and SIMPLE_INBOX_TOKEN_READ, and GEMINI_API_KEY for compare.
Exit codes of compare: 0 not rejected, 1 no verdict, 2 reject.`

const DAY_MS = 24 * 60 * 60 * 1_000
const NO_LIVE_VERSION = 'This Simple Inbox has no live sorting version.'

type ExitCode = 0 | 1 | 2

export async function runEvals(args: readonly string[], io: EvalsIo): Promise<ExitCode> {
  try {
    return await runCommand(args, io)
  } catch (error) {
    io.warn(error instanceof EvalsError ? error.message : 'The command failed unexpectedly.')
    return 1
  }
}

async function runCommand(args: readonly string[], io: EvalsIo): Promise<ExitCode> {
  const { positionals, values } = readArguments(args)
  const [command, file, ...rest] = positionals
  const hasOptions = Object.keys(values).length > 0
  if (rest.length > 0) throw new EvalsError(USAGE)
  if (command === 'list' && file !== undefined && !hasOptions) {
    await checkNewFile(file)
    await writeNewFile(file, formatList(await makeFirstList(io)))
    io.print(`Wrote ${file}.`)
    return 0
  }
  if (command === 'live' && file !== undefined && !hasOptions) {
    await checkNewFile(file)
    const live = await readLiveVersion(io)
    if (live === undefined) {
      throw new EvalsError(`${NO_LIVE_VERSION} Start from: pnpm --silent sorting default`)
    }
    await writeNewFile(file, `${JSON.stringify(live.document, null, 2)}\n`)
    io.print(`Wrote version ${live.id} to ${file}.`)
    return 0
  }
  if (command === 'compare' && file === undefined && values.list && values.new) {
    const period = readPeriod(io, values.days ?? '30', values.until)
    const entries = parseList(await readText(values.list), values.list)
    const next = await readDocument(values.new)
    const live = await readLive(io, values.live)
    const comparison = await compareVersions(io, {
      documents: { live: live.document, new: next },
      entries,
      period,
    })
    const { exitCode, lines } = writeReport(comparison)
    io.print(`Live: ${live.name}. New: ${values.new}. List: ${values.list}.`)
    io.print(`Period: after ${isoTime(period.after)}, until ${isoTime(period.until)}.`)
    io.print('')
    for (const line of lines) io.print(line)
    return exitCode
  }
  throw new EvalsError(USAGE)
}

function readArguments(args: readonly string[]) {
  const text = { type: 'string' } as const
  try {
    return parseArgs({
      allowPositionals: true,
      args: [...args],
      options: { days: text, list: text, live: text, new: text, until: text },
    })
  } catch {
    throw new EvalsError(USAGE)
  }
}

async function readLive(
  io: EvalsIo,
  file: string | undefined,
): Promise<{ document: SortingDocument; name: string }> {
  if (file !== undefined) return { document: await readDocument(file), name: file }
  const live = await readLiveVersion(io)
  if (live === undefined) {
    throw new EvalsError(`${NO_LIVE_VERSION} Pass one with --live <file>.`)
  }
  return { document: live.document, name: `version ${live.id}` }
}

function readPeriod(io: EvalsIo, days: string, until: string | undefined): Period {
  if (!/^[1-9]\d{0,2}$/u.test(days)) throw new EvalsError('--days must be a number from 1 to 999.')
  const now = io.now()
  if (until !== undefined && !IsoDateTimeSchema.safeParse(until).success) {
    throw new EvalsError('--until must be a time such as 2026-08-01T00:00:00Z.')
  }
  const end = until === undefined ? now : Date.parse(until)
  if (end > now) throw new EvalsError('--until must not be in the future.')
  return { after: end - Number(days) * DAY_MS, until: end }
}

function isoTime(time: number): string {
  return new Date(time).toISOString()
}
