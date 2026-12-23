import { z } from '@hono/zod-openapi'

export const SORTING_LABELS = ['support', 'worth_reading', 'low_priority', 'spam'] as const
export const SortingLabelSchema = z.enum(SORTING_LABELS).openapi('SortingLabel')
export type SortingLabel = z.infer<typeof SortingLabelSchema>

const probability = z.number().min(0).max(1)
export const SortingProbabilitiesSchema = z
  .object({
    support: probability,
    worth_reading: probability,
    low_priority: probability,
    spam: probability,
  })
  .strict()
  .openapi('SortingProbabilities')
export type SortingProbabilities = z.infer<typeof SortingProbabilitiesSchema>

export const MessageLabelSchema = z
  .object({
    value: SortingLabelSchema,
    decidedBy: z.enum(['rule', 'conversation', 'gemini', 'owner']),
    probabilities: SortingProbabilitiesSchema.nullable(),
    versionId: z.number().int().positive().nullable(),
  })
  .strict()
  .openapi('MessageLabel')
export type MessageLabel = z.infer<typeof MessageLabelSchema>

export type SortingTier = 'check' | 'hide' | 'show'
