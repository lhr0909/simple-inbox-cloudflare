import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { SortingDocumentSchema, type SortingDocument } from '@cloudflare-inbox/contracts/sorting'

import { EvalsError, parseJson } from './io'

const PROJECT_NAME = 'simple-inbox-cf'

export async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    throw new EvalsError(`${path} cannot be read.`)
  }
}

export async function readDocument(path: string): Promise<SortingDocument> {
  const json = parseJson(await readText(path))
  if (json === undefined) throw new EvalsError(`${path} is not JSON.`)
  const parsed = SortingDocumentSchema.safeParse(json)
  if (parsed.success) return parsed.data
  const places = new Set(
    parsed.error.issues.map(({ path: place }) => place.join('.') || 'document'),
  )
  throw new EvalsError(`${path} is not a valid sorting document. Check: ${[...places].join(', ')}.`)
}

export async function checkNewFile(path: string): Promise<string> {
  const requested = resolve(path)
  const folder = await realpath(dirname(requested)).catch(() => {
    throw new EvalsError(`The folder of ${path} does not exist.`)
  })
  if (await isInThisProject(folder)) {
    throw new EvalsError(
      `${path} is inside a copy of this public repository. Choose a private place outside it.`,
    )
  }
  const target = join(folder, basename(requested))
  if (await lstat(target).catch(() => undefined)) {
    throw new EvalsError(`${path} exists already. Choose a new file.`)
  }
  return target
}

export async function writeNewFile(path: string, text: string): Promise<void> {
  const target = await checkNewFile(path)
  await writeFile(target, text, { flag: 'wx', mode: 0o600 }).catch(() => {
    throw new EvalsError(`${path} cannot be written.`)
  })
}

async function isInThisProject(folder: string): Promise<boolean> {
  const manifest = parseJson(await readFile(join(folder, 'package.json'), 'utf8').catch(() => ''))
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    Reflect.get(manifest, 'name') === PROJECT_NAME
  ) {
    return true
  }
  const parent = dirname(folder)
  return parent !== folder && isInThisProject(parent)
}
