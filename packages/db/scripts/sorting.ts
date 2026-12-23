import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { runSortingCommand, SortingCommandError } from './sorting-command'

const wrangler = fileURLToPath(new URL('../node_modules/.bin/wrangler', import.meta.url))
const config = fileURLToPath(new URL('../../../wrangler.jsonc', import.meta.url))

const args = process.argv.slice(2).filter((argument) => argument !== '--remote')
const target = args.length < process.argv.length - 2 ? '--remote' : '--local'

function execute(sql: string): Promise<Record<string, unknown>[]> {
  const result = spawnSync(
    wrangler,
    ['d1', 'execute', 'DB', target, '--json', '--config', config, `--command=${sql}`],
    {
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
      maxBuffer: 64 * 1_024 * 1_024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (result.status !== 0) {
    return Promise.reject(
      new SortingCommandError(`Wrangler failed.\n${result.stdout}${result.stderr}`.trim()),
    )
  }
  const [answer] = JSON.parse(result.stdout) as { results: Record<string, unknown>[] }[]
  return Promise.resolve(answer?.results ?? [])
}

try {
  await runSortingCommand(args, {
    execute,
    now: Date.now,
    print: (line) => void process.stdout.write(`${line}\n`),
    readFile: (path) =>
      readFile(path, 'utf8').catch(() => {
        throw new SortingCommandError(`${path} cannot be read.`)
      }),
  })
} catch (error) {
  if (!(error instanceof SortingCommandError)) throw error
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
