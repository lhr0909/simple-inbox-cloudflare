import { describe, expect, it, vi } from 'vitest'

import { MADE_UP_EMAILS } from '../scripts/made-up-emails'
import { runModelCheck } from '../scripts/model-check'

const KEY = 'synthetic-gemini-key'
const expectedBySubjectAndText = new Map(
  MADE_UP_EMAILS.map(({ email, expected }) => [`${email.subject}\n${email.text}`, expected]),
)

function answerFor(init: RequestInit, wrongSubject?: string): Response {
  const { email } = JSON.parse(JSON.parse(init.body as string).input) as {
    email: { body: string; subject: string }
  }
  const expected = expectedBySubjectAndText.get(`${email.subject}\n${email.body}`)
  const label = email.subject === wrongSubject ? 'worth_reading' : expected!
  return Response.json({
    answers: {
      label: {
        probabilities: {
          ...{ support: 0.04, worth_reading: 0.03, low_priority: 0.03, spam: 0.04 },
          [label]: label === 'worth_reading' ? 0.89 : 0.9,
        },
      },
    },
    usage: { total_input_tokens: 10 },
  })
}

async function run(respond: (init: RequestInit) => Promise<Response>) {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => respond(init))
  const lines: string[] = []
  const passed = await runModelCheck({
    apiKey: KEY,
    fetch,
    now: () => 0,
    print: (line) => void lines.push(line),
    wait: async () => undefined,
  })
  expect(lines.join('\n')).not.toContain(KEY)
  return { fetch, lines, passed }
}

describe('check against the real model, with a fake answer', () => {
  it('asks once about 36 trick emails and 9 customer emails, and passes when all are right', async () => {
    const { fetch, lines, passed } = await run(async (init) => answerFor(init))
    expect(passed).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(45)
    expect(new Set(MADE_UP_EMAILS.map(({ name }) => name)).size).toBe(45)
    expect(lines.at(-2)).toBe(
      'Trick emails labelled spam: 36 of 36. Customer emails labelled support: 9 of 9.',
    )
    expect(lines.at(-1)).toContain('Input tokens: 450.')
  })

  it.each(['Refund', 'Problem with your app'])(
    'fails when %s gets another label',
    async (subject) => {
      const { lines, passed } = await run(async (init) => answerFor(init, subject))
      expect(passed).toBe(false)
      expect(lines.some((line) => line.startsWith('WRONG'))).toBe(true)
    },
  )

  it('fails after three tries when the model does not answer', async () => {
    const { fetch, lines, passed } = await run(async () => new Response(null, { status: 503 }))
    expect(passed).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(45 * 3)
    expect(lines[0]).toBe('WRONG  plain: SEO offer: http_503 after 0 ms')
  })
})
