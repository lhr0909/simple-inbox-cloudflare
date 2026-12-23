import { setTimeout as wait } from 'node:timers/promises'

import { runModelCheck } from './model-check'

const apiKey = process.env['GEMINI_API_KEY']?.trim()
if (!apiKey) {
  process.stderr.write('Set GEMINI_API_KEY. The check sends 45 made-up emails to Google.\n')
  process.exitCode = 1
} else {
  const passed = await runModelCheck({
    apiKey,
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    print: (line) => void process.stdout.write(`${line}\n`),
    wait: (milliseconds) => wait(milliseconds),
  })
  if (!passed) process.exitCode = 1
}
