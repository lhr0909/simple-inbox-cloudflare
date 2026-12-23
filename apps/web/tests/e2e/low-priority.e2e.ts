import { mkdir } from 'node:fs/promises'

import { DEFAULT_SORTING_DOCUMENT } from '@cloudflare-inbox/contracts/sorting'
import {
  injectSyntheticInbound,
  migrateAndSeedHarness,
  setHarnessSorting,
  startInboxTestHarness,
  TEST_IDS,
  TEST_MAGIC_TOKEN,
  type InboxTestHarness,
} from '@cloudflare-inbox/test-harness'
import { expect, test as base, type Page } from '@playwright/test'

const test = base.extend<{ sortedHarness: InboxTestHarness }>({
  sortedHarness: async ({ browserName }, use) => {
    void browserName
    const harness = await startInboxTestHarness()
    try {
      await migrateAndSeedHarness(harness)
      await setHarnessSorting(harness, {
        document: {
          ...DEFAULT_SORTING_DOCUMENT,
          senderRules: [
            { kind: 'domain', value: 'news.example.test', label: 'low_priority' },
            { kind: 'domain', value: 'junk.example.test', label: 'spam' },
          ],
        },
        mode: 'on',
      })
      await use(harness)
    } finally {
      await harness.close()
    }
  },
  baseURL: async ({ sortedHarness }, use) => use(sortedHarness.origin),
})

async function deliver(
  harness: InboxTestHarness,
  from: string,
  subject: string,
  minute: number,
  inReplyTo?: number,
) {
  await injectSyntheticInbound(
    harness,
    [
      `From: Ann Example <${from}>`,
      'To: inbox@example.test',
      `Subject: ${subject}`,
      `Message-ID: <low-${minute}@example.test>`,
      ...(inReplyTo === undefined ? [] : [`In-Reply-To: <low-${inReplyTo}@example.test>`]),
      `Date: Sat, 01 Aug 2026 12:${String(minute).padStart(2, '0')}:00 +0000`,
      '',
      `${subject} body.`,
    ].join('\r\n'),
  )
}

async function counts(page: Page) {
  const { mailboxes } = (await (await page.request.get('/api/v1/mailboxes')).json()) as {
    mailboxes: { counts: Record<string, number>; id: string }[]
  }
  return mailboxes.find(({ id }) => id === TEST_IDS.mailbox)!.counts
}

test('keeps Low priority mail out of the Inbox until it is moved there', async ({
  page,
  sortedHarness: harness,
}, info) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await deliver(harness, 'ann@friends.example.test', 'Lunch on Monday', 1)
  for (const [index, subject] of ['Weekly digest', 'Product news', 'Status report'].entries()) {
    await deliver(harness, 'ann@news.example.test', subject, index + 2)
  }
  await deliver(harness, 'ann@junk.example.test', 'Rank on page one', 9)

  await page.goto(`/auth/verify?token=${encodeURIComponent(TEST_MAGIC_TOKEN)}`)
  const list = page.getByTestId('thread-list')
  const row = (subject: string) => list.getByRole('button', { name: new RegExp(subject, 'u') })
  const conversation = page.getByTestId('conversation-pane')
  const folder = (name: string) =>
    page
      .getByRole('navigation', { name: 'Mailbox folders' })
      .filter({ visible: true })
      .getByRole('button', { name: new RegExp(`^${name}\\b`, 'u') })
  const back = async () => {
    if ((page.viewportSize()?.width ?? 0) < 768)
      await page.getByRole('button', { name: 'Back to conversations' }).click()
  }
  const capture = async (name: string) => {
    await mkdir('/tmp/simple-inbox-qa', { recursive: true })
    await page.screenshot({ path: `/tmp/simple-inbox-qa/${name}-${info.project.name}.png` })
  }

  await expect(row('Lunch on Monday')).toBeVisible()
  await expect(row('Weekly digest')).toHaveCount(0)
  await expect(list.locator('time').first()).not.toHaveText(/^\d{4}-\d{2}-\d{2}$/u)
  await expect(folder('Inbox')).toHaveText(/Inbox\s*1$/u)
  await expect(folder('Low priority')).toHaveText(/Low priority\s*3$/u)
  expect(await counts(page)).toMatchObject({ inbox: 1, low_priority: 3, spam: 1, unread: 1 })
  await folder('Low priority').scrollIntoViewIfNeeded()
  await capture('low-priority-counts')

  await folder('Low priority').click()
  await expect(page).toHaveURL((url) => url.searchParams.get('folder') === 'low_priority')
  await expect(list.getByRole('checkbox')).toHaveCount(3)
  await capture('low-priority-folder')

  await row('Weekly digest').click()
  await expect(conversation.getByText('Low priority', { exact: true })).toBeVisible()
  await expect(conversation.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await counts(page))['unread']).toBe(1)
  await expect(conversation.getByText('New', { exact: true })).toHaveCount(0)
  await capture('low-priority-open')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  )

  await conversation.getByRole('button', { name: 'Move to Inbox' }).click()
  await expect(conversation.getByRole('button', { name: 'Archive', exact: true })).toBeVisible()
  await expect(conversation.getByText('Low priority', { exact: true })).toHaveCount(0)
  await back()
  await expect(row('Weekly digest')).toHaveCount(0)
  await expect(folder('Inbox')).toHaveText(/Inbox\s*2$/u)
  await expect(folder('Low priority')).toHaveText(/Low priority\s*2$/u)
  expect(await counts(page)).toMatchObject({ inbox: 2, low_priority: 2, unread: 1 })

  const toolbar = page.getByRole('toolbar', { name: 'Bulk actions' })
  await page.getByRole('checkbox', { name: 'Select conversation: Product news' }).click()
  await expect(toolbar.getByRole('button')).toHaveText(['Trash', 'Move to Inbox', ''])
  await toolbar.getByRole('button', { name: 'Move to Inbox' }).click()
  await expect(page.getByRole('status')).toContainText('1 conversation moved to Inbox.')
  await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect(row('Product news')).toHaveCount(0)
  await expect(folder('Inbox')).toHaveText(/Inbox\s*3$/u)
  expect(await counts(page)).toMatchObject({ inbox: 3, low_priority: 1, unread: 2 })

  await page.getByRole('checkbox', { name: 'Select conversation: Status report' }).click()
  await toolbar.getByRole('button', { name: 'Trash' }).click()
  await expect(page.getByRole('status')).toContainText('1 conversation moved to Trash.')
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(row('Status report')).toBeVisible()
  await expect(folder('Low priority')).toHaveText(/Low priority\s*1$/u)

  await folder('Spam').click()
  await row('Rank on page one').click()
  await expect(conversation.getByText('Sorted as spam', { exact: true })).toBeVisible()
  await capture('sorted-as-spam')
  expect(errors).toEqual([])
})

test('moves sorted spam and its Low priority reply to the Inbox together', async ({
  page,
  sortedHarness: harness,
}) => {
  test.skip((page.viewportSize()?.width ?? 0) === 900, 'Desktop and mobile cover both layouts.')
  await deliver(harness, 'ann@junk.example.test', 'Mixed offer', 1)
  await deliver(harness, 'ann@news.example.test', 'Re: Mixed offer', 2, 1)
  const mobile = (page.viewportSize()?.width ?? 0) < 768
  await page.goto(`/auth/verify?token=${encodeURIComponent(TEST_MAGIC_TOKEN)}`)
  await expect(page).toHaveURL((url) => url.pathname === '/inbox')
  await page.goto(`/inbox?mailbox=${TEST_IDS.mailbox}&folder=spam`)
  const list = page.getByTestId('thread-list')
  const conversation = page.getByTestId('conversation-pane')
  await expect(list.locator('time').first()).not.toHaveText(/^\d{4}-\d{2}-\d{2}$/u)
  await list.getByRole('button', { name: /Mixed offer/u }).click()
  await conversation.getByRole('button', { name: 'Expand all' }).click()
  await expect(conversation.getByText('Sorted as spam', { exact: true })).toBeVisible()
  await expect(conversation.getByText('Low priority', { exact: true })).toBeVisible()
  await expect(conversation.getByText('New', { exact: true })).toHaveCount(0)

  const serverLoads: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'GET' && /\/(?:api\/v1|_serverFn)\//u.test(request.url()))
      serverLoads.push(request.url())
  })
  await conversation.getByRole('button', { name: 'Move to Inbox' }).click()
  await expect(conversation.getByRole('button', { name: 'Archive', exact: true })).toBeVisible()
  await expect(conversation.getByText('Sorted as spam', { exact: true })).toHaveCount(0)
  await expect(conversation.getByText('Low priority', { exact: true })).toHaveCount(0)
  await expect(conversation.getByRole('button', { name: 'Not spam', exact: true })).toHaveCount(0)
  await expect(conversation.getByRole('button', { name: 'Spam', exact: true })).toBeVisible()
  expect(serverLoads).toEqual([])

  const threadId = new URL(page.url()).searchParams.get('thread')!
  const detail = (await (await page.request.get(`/api/v1/threads/${threadId}`)).json()) as {
    messages: Record<string, unknown>[]
    thread: Record<string, unknown>
  }
  expect(detail.thread).toMatchObject({ hasInbox: true, hasLowPriority: false, hasSpam: false })
  expect(detail.messages).toHaveLength(2)
  for (const message of detail.messages) {
    expect(message).toMatchObject({ inbox: true, lowPriorityAt: null, spamAt: null })
  }

  if (mobile) await page.getByRole('button', { name: 'Back to conversations' }).click()
  const stored = await counts(page)
  expect(stored).toMatchObject({ all: 1, inbox: 1, low_priority: 0, spam: 0, trash: 0 })
  const folders = page
    .getByRole('navigation', { name: 'Mailbox folders' })
    .filter({ visible: true })
  for (const [label, key] of [
    ['Inbox', 'inbox'],
    ['Starred', 'starred'],
    ['Sent', 'sent'],
    ['All Mail', 'all'],
    ['Low priority', 'low_priority'],
    ['Spam', 'spam'],
    ['Trash', 'trash'],
  ] as const) {
    await expect(folders.getByRole('button', { name: new RegExp(`^${label}\\b`, 'u') })).toHaveText(
      new RegExp(`${label}\\s*${stored[key]}$`, 'u'),
    )
  }
})
