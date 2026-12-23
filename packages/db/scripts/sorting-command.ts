import {
  DEFAULT_SORTING_DOCUMENT,
  SORTING_MODES,
  SortingDocumentSchema,
  type SortingDocument,
  type SortingMode,
} from '@cloudflare-inbox/contracts/sorting'

export const USAGE = `Usage: vp run sorting <command> [--remote]

  default                      Print the default document.
  status                       Show the mode, the live version, and all versions.
  save <file> [--note <text>]  Check a document and save it as a new version.
  use <id>                     Make a saved version the live one.
  mode off|watch|on            Switch sorting.

Commands use the local database. Add --remote to use the deployed one.`

const MAX_STATEMENT_BYTES = 100_000
const ADDRESSES_PER_QUERY = 100

export interface SortingCommandIo {
  execute(sql: string): Promise<Record<string, unknown>[]>
  now(): number
  print(line: string): void
  readFile(path: string): Promise<string>
}

export class SortingCommandError extends Error {}

export async function runSortingCommand(
  args: readonly string[],
  io: SortingCommandIo,
): Promise<void> {
  const [command, argument, ...options] = args
  if (command === 'default' && argument === undefined) {
    io.print(JSON.stringify(DEFAULT_SORTING_DOCUMENT, null, 2))
  } else if (command === 'status' && argument === undefined) {
    await printStatus(io)
  } else if (command === 'save' && argument !== undefined) {
    await save(io, argument, readNote(options))
  } else if (command === 'use' && argument !== undefined && options.length === 0) {
    await use(io, argument)
  } else if (command === 'mode' && argument !== undefined && options.length === 0) {
    await setMode(io, argument)
  } else {
    throw new SortingCommandError(USAGE)
  }
}

async function save(io: SortingCommandIo, path: string, note: string): Promise<void> {
  const document = parseDocument(await io.readFile(path), path)
  const unknown = await unknownMailboxes(io, document)
  if (unknown.length > 0) {
    throw new SortingCommandError(
      `Nothing was saved. These products name an address that is not a mailbox: ${unknown.join(', ')}`,
    )
  }
  const stored = JSON.stringify(document)
  const [created] = await io.execute(
    checkedStatement(`INSERT INTO sorting_versions (document, note, created_at)
      VALUES (${literal(stored)}, ${literal(note)}, ${io.now()}) RETURNING id`),
  )
  const id = Number(created?.['id'])
  const [saved] = await io.execute(`SELECT document FROM sorting_versions WHERE id = ${id}`)
  if (saved?.['document'] !== stored) {
    throw new SortingCommandError(`Version ${id} was saved, but it reads back differently.`)
  }
  io.print(`Saved version ${id}. It is not live yet. To switch to it: use ${id}`)
}

async function use(io: SortingCommandIo, argument: string): Promise<void> {
  if (!/^[1-9]\d{0,8}$/u.test(argument)) {
    throw new SortingCommandError(`"${argument}" is not a version number.`)
  }
  const id = Number(argument)
  const [version] = await io.execute(`SELECT document FROM sorting_versions WHERE id = ${id}`)
  if (version === undefined) throw new SortingCommandError(`There is no version ${id}.`)
  parseDocument(String(version['document']), `Version ${id}`)
  await io.execute(`INSERT INTO sorting_settings (id, mode, version_id, updated_at)
    VALUES (1, 'off', ${id}, ${io.now()})
    ON CONFLICT (id) DO UPDATE SET version_id = excluded.version_id, updated_at = excluded.updated_at
    WHERE version_id IS NOT excluded.version_id`)
  const live = await readLive(io)
  if (live.versionId !== id) {
    throw new SortingCommandError(`Version ${id} did not become the live version.`)
  }
  printLive(io, live)
}

async function setMode(io: SortingCommandIo, argument: string): Promise<void> {
  const mode = SORTING_MODES.find((candidate) => candidate === argument)
  if (mode === undefined) {
    throw new SortingCommandError(`"${argument}" is not a mode. Choose off, watch, or on.`)
  }
  if (mode !== 'off') {
    const { document, versionId } = await readLive(io)
    if (document === null) {
      throw new SortingCommandError('There is no live version. Save one and switch to it first.')
    }
    parseDocument(document, `Version ${versionId}`)
  }
  await io.execute(`INSERT INTO sorting_settings (id, mode, version_id, updated_at)
    VALUES (1, 'off', NULL, ${io.now()}) ON CONFLICT (id) DO NOTHING`)
  await io.execute(`UPDATE sorting_settings SET mode = ${literal(mode)}, updated_at = ${io.now()}
    WHERE id = 1 AND mode <> ${literal(mode)}`)
  const live = await readLive(io)
  if (live.mode !== mode) throw new SortingCommandError(`Sorting did not switch to ${mode}.`)
  printLive(io, live)
}

async function printStatus(io: SortingCommandIo): Promise<void> {
  const live = await readLive(io)
  printLive(io, live)
  const versions = await io.execute(
    'SELECT id, note, created_at AS createdAt FROM sorting_versions ORDER BY id',
  )
  for (const { createdAt, id, note } of versions) {
    const marker = id === live.versionId ? '*' : ' '
    io.print(`${marker} ${String(id)}  ${isoTime(createdAt)}  ${String(note)}`.trimEnd())
  }
}

async function readLive(io: SortingCommandIo): Promise<{
  document: string | null
  mode: SortingMode
  versionId: number | null
}> {
  const [row] =
    await io.execute(`SELECT s.mode, s.version_id AS versionId, v.document FROM sorting_settings s
    LEFT JOIN sorting_versions v ON v.id = s.version_id WHERE s.id = 1`)
  if (row === undefined) return { document: null, mode: 'off', versionId: null }
  return {
    document: typeof row['document'] === 'string' ? row['document'] : null,
    mode: row['mode'] as SortingMode,
    versionId: typeof row['versionId'] === 'number' ? row['versionId'] : null,
  }
}

function printLive(
  io: SortingCommandIo,
  live: Readonly<{ mode: SortingMode; versionId: number | null }>,
): void {
  io.print(`Mode: ${live.mode}. Live version: ${live.versionId ?? 'none'}.`)
}

async function unknownMailboxes(
  io: SortingCommandIo,
  document: SortingDocument,
): Promise<string[]> {
  const addresses = document.products
    .map(({ match }) => match)
    .filter((match) => match.includes('@'))
  const known = new Set<unknown>()
  for (let index = 0; index < addresses.length; index += ADDRESSES_PER_QUERY) {
    const list = addresses
      .slice(index, index + ADDRESSES_PER_QUERY)
      .map(literal)
      .join(', ')
    const rows = await io.execute(`SELECT address FROM mailboxes WHERE address IN (${list})`)
    for (const { address } of rows) known.add(address)
  }
  return addresses.filter((address) => !known.has(address))
}

function parseDocument(text: string, source: string): SortingDocument {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new SortingCommandError(`${source} is not JSON.`)
  }
  const parsed = SortingDocumentSchema.safeParse(json)
  if (parsed.success) return parsed.data
  const issues = parsed.error.issues.map(
    ({ message, path }) => `  ${path.join('.') || 'document'}: ${message}`,
  )
  throw new SortingCommandError(`${source} is not a valid document:\n${issues.join('\n')}`)
}

function readNote(options: readonly string[]): string {
  const [flag, note, ...rest] = options
  if (flag === undefined) return ''
  if (flag !== '--note' || note === undefined || rest.length > 0) {
    throw new SortingCommandError(USAGE)
  }
  if (note.length > 500) throw new SortingCommandError('A note may have at most 500 characters.')
  return note
}

function checkedStatement(sql: string): string {
  if (new TextEncoder().encode(sql).byteLength > MAX_STATEMENT_BYTES) {
    throw new SortingCommandError('The document is too large. D1 accepts 100,000 bytes.')
  }
  return sql
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function isoTime(value: unknown): string {
  return new Date(Number(value)).toISOString()
}
