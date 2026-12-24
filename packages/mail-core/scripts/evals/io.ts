const TRY_AGAIN_AFTER_MS = [1_000, 2_000, 4_000, 8_000]
const PARALLEL = 6

export const TIME_LIMIT_MS = 30_000

export interface EvalsIo {
  env: Readonly<Record<string, string | undefined>>
  fetch(url: string, init: RequestInit): Promise<Response>
  now(): number
  print(line: string): void
  wait(milliseconds: number): Promise<void>
  warn(line: string): void
}

export class EvalsError extends Error {}

export type Failed = Readonly<{ kind: 'failed'; failure: string }>

export function setting(io: EvalsIo, name: string): string {
  const value = io.env[name]?.trim()
  if (!value) throw new EvalsError(`Set ${name}.`)
  return value
}

export async function tryRepeatedly<T extends Readonly<{ kind: string }>>(
  io: EvalsIo,
  attempt: () => Promise<Failed | T>,
): Promise<Failed | T> {
  for (const delay of TRY_AGAIN_AFTER_MS) {
    const outcome = await attempt()
    if (!isTemporary(outcome)) return outcome
    await io.wait(delay)
  }
  return attempt()
}

export async function mapInParallel<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  const queue = items.entries()
  const worker = async () => {
    for (const [index, item] of queue) results[index] = await work(item)
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker))
  return results
}

export function counted(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isTemporary(outcome: Readonly<{ failure?: string; kind: string }>): boolean {
  return (
    outcome.kind === 'failed' &&
    /^(?:http_429|http_5\d\d|network_error|timeout)$/u.test(outcome.failure ?? '')
  )
}
