import { describe, expect, it } from 'vitest'

import { DEFAULT_SORTING_DOCUMENT, SortingDocumentSchema } from '../src/sorting'

const withDocument = (change: Record<string, unknown>) =>
  SortingDocumentSchema.safeParse({ ...DEFAULT_SORTING_DOCUMENT, ...change }).success

describe('sorting document', () => {
  it('accepts the default and names no product or sender in it', () => {
    expect(SortingDocumentSchema.parse(DEFAULT_SORTING_DOCUMENT)).toEqual({
      ...DEFAULT_SORTING_DOCUMENT,
      model: 'gemini-decision-2',
      products: [],
      senderRules: [],
      cutoffs: { hide: 0.9, show: 0.6 },
    })
  })

  it('accepts products and rules for an address or a whole domain', () => {
    expect(
      withDocument({
        products: [
          { match: 'support@example.test', line: 'Notewell, an iPhone app.' },
          { match: 'example.test', line: 'The Notewell company.' },
        ],
        senderRules: [
          { kind: 'sender', value: 'builds@example.test', label: 'low_priority' },
          { kind: 'domain', value: 'example.test', label: 'support' },
        ],
      }),
    ).toBe(true)
  })

  it.each([
    ['an unknown field', { url: 'https://attacker.example.test' }],
    ['a missing definition', { criteria: { ...DEFAULT_SORTING_DOCUMENT.criteria, spam: '' } }],
    ['an upper-case mailbox', { products: [{ match: 'Support@example.test', line: 'x' }] }],
    [
      'one mailbox with two products',
      {
        products: [
          { match: 'support@example.test', line: 'x' },
          { match: 'support@example.test', line: 'y' },
        ],
      },
    ],
    [
      'an address as a domain rule',
      { senderRules: [{ kind: 'domain', value: 'a@example.test', label: 'spam' }] },
    ],
    [
      'an unknown label',
      { senderRules: [{ kind: 'domain', value: 'example.test', label: 'junk' }] },
    ],
    ['a cut-off above one', { cutoffs: { hide: 1.1, show: 0.6 } }],
    ['hiding mail that is more likely wanted', { cutoffs: { hide: 0.4, show: 0.6 } }],
  ])('refuses %s', (_name, change) => {
    expect(withDocument(change)).toBe(false)
  })
})
