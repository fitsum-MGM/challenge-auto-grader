import { z } from 'zod';
import { HarnessReportSchema, type HarnessReport } from './report.js';

export interface QualityLintResult {
  errorCount: number;
  warningCount: number;
  findings: string[];
}

export interface QualityComplexityResult {
  maxComplexity: number;
  averageComplexity: number;
  highComplexityFiles: string[];
}

export interface QualityHygieneResult {
  hasNodeModules: boolean;
  hasEnvFile: boolean;
  potentialSecretsCount: number;
  findings: string[];
}

export interface QualityDocumentationResult {
  hasReadme: boolean;
  hasSetupInstructions: boolean;
  findings: string[];
}

export interface QualityResult {
  lint: QualityLintResult;
  complexity: QualityComplexityResult;
  hygiene: QualityHygieneResult;
  documentation: QualityDocumentationResult;
}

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

export type RunContext = RunnerInput;

export const RunnerServerStatusSchema = z
  .object({
    exitedEarly: z.boolean(),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
  })
  .strict();

export type RunnerServerStatus = z.infer<typeof RunnerServerStatusSchema>;

export const MAX_RUNNER_OUTPUT_BYTES = 128 * 1024;

export const RunnerOutcomeSchema = z.enum(['completed', 'timed_out', 'error']);
export type RunnerOutcome = z.infer<typeof RunnerOutcomeSchema>;

export const RunnerResultSchema = z
  .object({
    outcome: RunnerOutcomeSchema,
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

export const RunnerOutputAttemptSchema = z
  .object({
    report: HarnessReportSchema.nullable(),
    findings: z.array(FindingSchema),
    server: RunnerServerStatusSchema.optional(),
    outcome: RunnerOutcomeSchema,
  })
  .strict();

export type RunnerOutputAttempt = z.infer<typeof RunnerOutputAttemptSchema>;

export const RunnerOutputV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    attempts: z.array(RunnerOutputAttemptSchema).min(1).max(2),
    selectedAttempt: z.number().int().min(0).max(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.selectedAttempt >= value.attempts.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['selectedAttempt'],
        message: 'selectedAttempt must be a valid index into attempts',
      });
    }
  });

export type RunnerOutputV2 = z.infer<typeof RunnerOutputV2Schema>;

/**
 * Parse stored runner_output in either V2 or legacy V1 shape, normalizing V1 into a single-attempt V2 object.
 */
export function parseStoredRunnerOutput(raw: unknown): RunnerOutputV2 {
  const v2 = RunnerOutputV2Schema.safeParse(raw);
  if (v2.success) {
    return v2.data;
  }

  const v1 = RunnerOutputSchema.safeParse(raw);
  if (v1.success) {
    return {
      schemaVersion: 2,
      attempts: [
        {
          ...v1.data,
          outcome: 'completed',
        },
      ],
      selectedAttempt: 0,
    };
  }

  throw new Error('Invalid stored runner output');
}

/**
 * Validate a V2 runner output object and enforce the 128 KiB serialized size cap before storing.
 */
export function validateRunnerOutputForStorage(
  raw: unknown,
): { ok: true; data: RunnerOutputV2; bytes: number } | { ok: false; reason: 'invalid_report' } {
  const parsed = RunnerOutputV2Schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_report' };
  }

  const bytes = Buffer.byteLength(JSON.stringify(parsed.data), 'utf8');
  if (bytes > MAX_RUNNER_OUTPUT_BYTES) {
    return { ok: false, reason: 'invalid_report' };
  }

  return { ok: true, data: parsed.data, bytes };
}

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
  analyze?(ctx: RunContext): Promise<QualityResult>;
}
