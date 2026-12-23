import type { SortingDocument, SortingMode } from '@cloudflare-inbox/contracts/sorting'
import { eq } from 'drizzle-orm'

import { createInboxDatabase } from './database'
import {
  apiTokens,
  mailboxMembers,
  mailboxes,
  magicLinks,
  messageLabels,
  sortingSettings,
  sortingVersions,
  users,
} from './schema'

export interface SyntheticSeedUser {
  email: string
  id: string
}

export interface SyntheticSeedMailbox {
  address: string
  forwardTo: string | null
  id: string
  ownerUserId: string
  senderAlias: string | null
}

export interface SyntheticSeedMagicLink {
  expiresAt: number
  id: string
  requestedAt: number
  tokenDigest: string
  usedAt?: number | null
  userId: string
}

export interface SyntheticSeedApiToken {
  createdAt: number
  expiresAt?: number | null
  id: string
  name: string
  revokedAt?: number | null
  scopes: number
  tokenDigest: string
  userId: string
}

export interface SyntheticInboxSeed {
  apiTokens?: readonly SyntheticSeedApiToken[]
  magicLinks?: readonly SyntheticSeedMagicLink[]
  mailboxes: readonly SyntheticSeedMailbox[]
  now: number
  users: readonly SyntheticSeedUser[]
}

/**
 * Idempotently creates deterministic identities and credentials for local test
 * operators. This is intentionally exported only through `@cloudflare-inbox/db/testing`.
 */
export async function seedSyntheticInbox(
  binding: D1Database,
  input: SyntheticInboxSeed,
): Promise<void> {
  validateSeed(input)
  const db = createInboxDatabase(binding)

  if (input.users.length > 0) {
    await db
      .insert(users)
      .values(
        input.users.map((user) => ({
          createdAt: input.now,
          disabledAt: null,
          email: user.email,
          id: user.id,
        })),
      )
      .onConflictDoNothing()
  }

  if (input.mailboxes.length > 0) {
    await db
      .insert(mailboxes)
      .values(
        input.mailboxes.map((mailbox) => ({
          address: mailbox.address,
          createdAt: input.now,
          forwardTo: mailbox.forwardTo,
          whitelisted: true,
          id: mailbox.id,
          senderAlias: mailbox.senderAlias,
          updatedAt: input.now,
        })),
      )
      .onConflictDoNothing()
    await db
      .insert(mailboxMembers)
      .values(
        input.mailboxes.map((mailbox) => ({
          createdAt: input.now,
          mailboxId: mailbox.id,
          role: 'owner',
          userId: mailbox.ownerUserId,
        })),
      )
      .onConflictDoNothing()
  }

  if ((input.magicLinks?.length ?? 0) > 0) {
    await db
      .insert(magicLinks)
      .values(
        input.magicLinks!.map((link) => ({
          expiresAt: link.expiresAt,
          id: link.id,
          requestedAt: link.requestedAt,
          tokenDigest: link.tokenDigest,
          usedAt: link.usedAt ?? null,
          userId: link.userId,
        })),
      )
      .onConflictDoNothing()
  }

  if ((input.apiTokens?.length ?? 0) > 0) {
    await db
      .insert(apiTokens)
      .values(
        input.apiTokens!.map((token) => ({
          createdAt: token.createdAt,
          expiresAt: token.expiresAt ?? null,
          id: token.id,
          lastUsedAt: null,
          name: token.name,
          revokedAt: token.revokedAt ?? null,
          scopes: token.scopes,
          tokenDigest: token.tokenDigest,
          userId: token.userId,
        })),
      )
      .onConflictDoNothing()
  }
}

export async function removeSyntheticMailbox(
  binding: D1Database,
  mailboxId: string,
  removed: 'mailbox' | 'memberships',
): Promise<void> {
  const db = createInboxDatabase(binding)
  await (removed === 'mailbox'
    ? db.delete(mailboxes).where(eq(mailboxes.id, mailboxId))
    : db.delete(mailboxMembers).where(eq(mailboxMembers.mailboxId, mailboxId)))
}

export async function useSyntheticSorting(
  binding: D1Database,
  input: { document: SortingDocument; mode: SortingMode; now: number },
): Promise<number> {
  const db = createInboxDatabase(binding)
  const [version] = await db
    .insert(sortingVersions)
    .values({ createdAt: input.now, document: JSON.stringify(input.document), note: 'synthetic' })
    .returning({ id: sortingVersions.id })
  if (version === undefined) throw new Error('The synthetic sorting version was not stored.')
  const settings = { mode: input.mode, updatedAt: input.now, versionId: version.id }
  await db
    .insert(sortingSettings)
    .values({ id: 1, ...settings })
    .onConflictDoUpdate({ set: settings, target: sortingSettings.id })
  return version.id
}

export async function labelSyntheticMessage(
  binding: D1Database,
  input: { messageId: string; receivedAt: number; tier: 'check' | 'hide'; versionId: number },
): Promise<void> {
  const label = {
    createdAt: input.receivedAt,
    decidedBy: 'gemini' as const,
    failure: null,
    label: 'spam' as const,
    lowPriorityProbability: 0.2,
    spamProbability: input.tier === 'hide' ? 0.7 : 0.4,
    supportProbability: input.tier === 'hide' ? 0.1 : 0.4,
    tier: input.tier,
    versionId: input.versionId,
    worthReadingProbability: 0,
  }
  await createInboxDatabase(binding)
    .insert(messageLabels)
    .values({ messageId: input.messageId, ...label })
    .onConflictDoUpdate({ set: label, target: messageLabels.messageId })
}

function validateSeed(input: SyntheticInboxSeed): void {
  assertTimestamp(input.now, 'Seed time')
  for (const link of input.magicLinks ?? []) {
    assertDigest(link.tokenDigest, 'Magic-link digest')
    assertTimestamp(link.requestedAt, 'Magic-link request time')
    assertTimestamp(link.expiresAt, 'Magic-link expiry')
    if (link.expiresAt <= link.requestedAt) {
      throw new RangeError('Magic-link expiry must be after its request time.')
    }
    if (link.usedAt !== undefined && link.usedAt !== null) {
      assertTimestamp(link.usedAt, 'Magic-link use time')
    }
  }
  for (const token of input.apiTokens ?? []) {
    assertDigest(token.tokenDigest, 'API-token digest')
    assertTimestamp(token.createdAt, 'API-token creation time')
    if (!Number.isSafeInteger(token.scopes) || token.scopes < 1 || token.scopes > 7) {
      throw new RangeError('API-token scopes must be an integer between 1 and 7.')
    }
  }
}

function assertDigest(value: string, label: string): void {
  if (!/^[0-9a-f]{64}$/u.test(value)) {
    throw new TypeError(`${label} must be a lower-case SHA-256 hex value.`)
  }
}

function assertTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative Unix millisecond integer.`)
  }
}
