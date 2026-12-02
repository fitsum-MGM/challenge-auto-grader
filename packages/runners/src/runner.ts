import { z } from 'zod';
import { HarnessReportSchema, type HarnessReport } from './report.js';

export const FINDING_CODES = [
  'extra_dependency',
  'committed_node_modules',
  'missing_entry',
  'wrong_port',
  'server_exited_early',
  'server_out_of_memory',
  'server_not_listening',
  'harness_timeout',
  'harness_failed',
] as const;

export const FindingCodeSchema = z.enum(FINDING_CODES);
export type FindingCode = z.infer<typeof FindingCodeSchema>;

export const FindingLevelSchema = z.enum(['info', 'warning', 'error']);
export type FindingLevel = z.infer<typeof FindingLevelSchema>;

const FINDING_ITEM_REGEX = /^[@a-z0-9._/~-]{1,214}$/;
const MAX_FINDING_ITEMS = 5;

export const FindingSchema = z
  .object({
    code: FindingCodeSchema,
    level: FindingLevelSchema,
    items: z.array(z.string().regex(FINDING_ITEM_REGEX)).max(MAX_FINDING_ITEMS).optional(),
  })
  .strict();

export type Finding = z.infer<typeof FindingSchema>;

/**
 * Filter candidate-derived finding items to safe allowlisted tokens and cap at 5 items.
 */
export function sanitizeFindingItems(rawItems: readonly string[]): {
  items: string[];
  droppedCount: number;
} {
  const items: string[] = [];
  let droppedCount = 0;

  for (const raw of rawItems) {
    if (typeof raw !== 'string' || !FINDING_ITEM_REGEX.test(raw)) {
      droppedCount += 1;
      continue;
    }
    if (items.length >= MAX_FINDING_ITEMS) {
      droppedCount += 1;
      continue;
    }
    items.push(raw);
  }

  return { items, droppedCount };
}

/**
 * Build and validate a Finding, dropping any invalid or excess items and reporting how many were dropped.
 */
export function createFinding(input: {
  code: FindingCode;
  level: FindingLevel;
  items?: readonly string[];
}): { finding: Finding; droppedCount: number } {
  if (input.items === undefined) {
    const finding = FindingSchema.parse({
      code: input.code,
      level: input.level,
    });
    return { finding, droppedCount: 0 };
  }

  const { items, droppedCount } = sanitizeFindingItems(input.items);
  const finding = FindingSchema.parse({
    code: input.code,
    level: input.level,
    items,
  });
  return { finding, droppedCount };
}

export interface RunnerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface RunnerInput {
  workspaceDir: string;
  signal?: AbortSignal;
  logger?: RunnerLogger;
}

export const RunnerServerStatusSchema = z
  .object({
    exitedEarly: z.boolean(),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
  })
  .strict();

export type RunnerServerStatus = z.infer<typeof RunnerServerStatusSchema>;

export const RunnerResultSchema = z
  .object({
    outcome: z.enum(['completed', 'timed_out', 'error']),
    report: HarnessReportSchema.nullable(),
    findings: z.array(FindingSchema),
    server: RunnerServerStatusSchema.optional(),
    errorCode: z
      .string()
      .regex(/^[a-z0-9_]{1,40}$/)
      .optional(),
  })
  .strict();

export const RunnerOutputSchema = z
  .object({
    report: HarnessReportSchema.nullable(),
    findings: z.array(FindingSchema),
    server: RunnerServerStatusSchema.optional(),
  })
  .strict();

export type RunnerOutput = z.infer<typeof RunnerOutputSchema>;

export type RunnerResult = {
  outcome: 'completed' | 'timed_out' | 'error';
  report: HarnessReport | null;
  findings: Finding[];
  server?: RunnerServerStatus;
  errorCode?: string;
};

export interface ChallengeRunner {
  id: string;
  run(input: RunnerInput): Promise<RunnerResult>;
}
