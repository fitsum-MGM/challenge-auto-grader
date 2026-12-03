import { z } from 'zod';
import { FeedbackConfigError } from './errors.js';

export const STATUS_CONTEXT = 'grader/auto-review';
export const COMMENT_MARKER = '<!-- grader-feedback:v1 -->';

export const FeedbackModeSchema = z.enum(['off', 'status_only', 'summary', 'detailed']);

export type FeedbackMode = z.infer<typeof FeedbackModeSchema>;

export const FeedbackConfigSchema = z
  .object({
    mode: FeedbackModeSchema,
  })
  .strict();

export type FeedbackConfig = z.infer<typeof FeedbackConfigSchema>;

/**
 * Default feedback mode when no configuration is provided.
 */
export const DEFAULT_FEEDBACK_CONFIG: FeedbackConfig = {
  mode: 'summary',
};

/**
 * Validates and resolves raw feedback configuration.
 * Defaults `undefined` to `{ mode: 'summary' }`; throws `FeedbackConfigError`
 * without echoing the input for any invalid value.
 */
export function resolveFeedbackConfig(raw: unknown): FeedbackConfig {
  if (raw === undefined) {
    return { ...DEFAULT_FEEDBACK_CONFIG };
  }

  const parsed = FeedbackConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FeedbackConfigError();
  }

  return parsed.data;
}
