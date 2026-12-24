import { setTimeout as wait } from 'node:timers/promises'

import { runEvals } from './evals/command'

process.exitCode = await runEvals(process.argv.slice(2), {
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  now: Date.now,
  print: (line) => void process.stdout.write(`${line}\n`),
  wait: (milliseconds) => wait(milliseconds),
  warn: (line) => void process.stderr.write(`${line}\n`),
})
