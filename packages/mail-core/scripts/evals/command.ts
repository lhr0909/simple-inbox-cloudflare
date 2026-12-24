import { parseArgs } from 'node:util'

import { checkNewFile, writeNewFile } from './files'
import { readLiveVersion } from './inbox'
import { EvalsError, type EvalsIo } from './io'
import { formatList, makeFirstList } from './list'

export const USAGE = `Usage: pnpm --silent sorting:evals <command>

  list <file>   Make the first evals list from the mail that the owner judged.
  live <file>   Write the live version, as the start of a new one.

Set SIMPLE_INBOX_API_BASE_URL and SIMPLE_INBOX_TOKEN_READ.`

const NO_LIVE_VERSION = 'This Simple Inbox has no live sorting version.'

type ExitCode = 0 | 1

export async function runEvals(args: readonly string[], io: EvalsIo): Promise<ExitCode> {
  try {
    return await runCommand(args, io)
  } catch (error) {
    io.warn(error instanceof EvalsError ? error.message : 'The command failed unexpectedly.')
    return 1
  }
}

async function runCommand(args: readonly string[], io: EvalsIo): Promise<ExitCode> {
  const { positionals } = readArguments(args)
  const [command, file, ...rest] = positionals
  if (rest.length > 0) throw new EvalsError(USAGE)
  if (command === 'list' && file !== undefined) {
    await checkNewFile(file)
    await writeNewFile(file, formatList(await makeFirstList(io)))
    io.print(`Wrote ${file}.`)
    return 0
  }
  if (command === 'live' && file !== undefined) {
    await checkNewFile(file)
    const live = await readLiveVersion(io)
    if (live === undefined) {
      throw new EvalsError(`${NO_LIVE_VERSION} Start from: pnpm --silent sorting default`)
    }
    await writeNewFile(file, `${JSON.stringify(live.document, null, 2)}\n`)
    io.print(`Wrote version ${live.id} to ${file}.`)
    return 0
  }
  throw new EvalsError(USAGE)
}

function readArguments(args: readonly string[]) {
  try {
    return parseArgs({ allowPositionals: true, args: [...args] })
  } catch {
    throw new EvalsError(USAGE)
  }
}
