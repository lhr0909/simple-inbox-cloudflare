import {
  DEFAULT_THREAD_PAGE_SIZE,
  SortingResponseSchema,
  SortingQueueResponseSchema,
  getSortingRoute,
  listSortingQueueRoute,
} from '@cloudflare-inbox/contracts'
import { SortingRepository } from '@cloudflare-inbox/db'
import type { OpenAPIHono } from '@hono/zod-openapi'

import { requireActor, requireAllMailboxAccess } from '../auth'
import { projectSorting, projectSortingQueueItem } from '../projections'
import type { ApiDependencies, ApiEnv } from '../types'

export function registerSortingRoutes(
  app: OpenAPIHono<ApiEnv>,
  dependencies: ApiDependencies,
): void {
  app.openapi(getSortingRoute, async (context) => {
    const actor = await requireActor(context.req.raw, context.env, dependencies, 'read')
    requireAllMailboxAccess(actor)
    const live = await new SortingRepository(context.env.DB).live()
    return context.json(SortingResponseSchema.parse(projectSorting(live)), 200)
  })

  app.openapi(listSortingQueueRoute, async (context) => {
    const actor = await requireActor(context.req.raw, context.env, dependencies, 'read')
    const { cursor, limit, since } = context.req.valid('query')
    const page = await dependencies
      .inboxRepository(context.env, actor.userId, actor.mailboxIds)
      .listSortingQueue({
        limit: limit === undefined ? DEFAULT_THREAD_PAGE_SIZE : Number(limit),
        now: dependencies.now(),
        since: Date.parse(since),
        ...(cursor === undefined ? {} : { cursor }),
      })
    const body = SortingQueueResponseSchema.parse({
      items: page.items.map(projectSortingQueueItem),
      nextCursor: page.nextCursor,
    })
    return context.json(body, 200)
  })
}
