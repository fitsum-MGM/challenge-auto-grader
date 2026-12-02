import { z } from 'zod';

export const REPORT_MARKER = 'GRADER_REPORT_V1';
const MAX_REPORT_LINE_BYTES = 65_536;

export const TestLevelSchema = z.enum(['required', 'recommended']);
export type TestLevel = z.infer<typeof TestLevelSchema>;

export const TestStatusSchema = z.enum(['passed', 'failed', 'error', 'skipped']);
export type TestStatus = z.infer<typeof TestStatusSchema>;

export const TestResultSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/),
    requirement: z.string().regex(/^[A-Z0-9.-]{1,32}$/),
    level: TestLevelSchema,
    status: TestStatusSchema,
    durationMs: z.number().int().min(0).max(60_000),
    code: z
      .string()
      .regex(/^[a-z0-9_]{1,40}$/)
      .optional(),
    expected: z.number().int().min(0).max(999).optional(),
    actual: z.number().int().min(0).max(999).optional(),
  })
  .strict();

export type TestResult = z.infer<typeof TestResultSchema>;

export const HarnessInfoSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,32}$/),
    version: z.string().regex(/^[0-9A-Za-z.-]{1,32}$/),
  })
  .strict();

export type HarnessInfo = z.infer<typeof HarnessInfoSchema>;

export const HarnessReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    harness: HarnessInfoSchema,
    port: z.number().int().min(1).max(65_535).nullable(),
    serverReady: z.boolean(),
    readyMs: z.number().int().min(0).max(600_000).nullable(),
    tests: z
      .array(TestResultSchema)
      .max(200)
      .superRefine((tests, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < tests.length; i += 1) {
          const testId = tests[i].id;
          if (seen.has(testId)) {
            ctx.addIssue({
              code: 'custom',
              path: [i, 'id'],
              message: 'Duplicate test id',
            });
          }
          seen.add(testId);
        }
      }),
  })
  .strict();

export type HarnessReport = z.infer<typeof HarnessReportSchema>;

export type ReportErrorCode =
  'no_report' | 'multiple_reports' | 'too_large' | 'invalid_json' | 'invalid_report';

/**
 * Thrown when parsing or validating a harness report marker line fails.
 * Never includes untrusted harness output in the error.
 */
export class ReportError extends Error {
  readonly code: ReportErrorCode;

  constructor(code: ReportErrorCode, message: string) {
    super(message);
    this.name = 'ReportError';
    this.code = code;
  }
}

/**
 * Extract and strictly validate the single GRADER_REPORT_V1 JSON line from harness stdout.
 */
export function parseHarnessReport(stdout: string): HarnessReport {
  const lines = stdout.split(/\r?\n/);
  const markerLines = lines.filter(
    (line) => line === REPORT_MARKER || line.startsWith(`${REPORT_MARKER} `),
  );

  if (markerLines.length === 0) {
    throw new ReportError('no_report', 'No harness report marker found');
  }
  if (markerLines.length > 1) {
    throw new ReportError('multiple_reports', 'Multiple harness report markers found');
  }

  const markerLine = markerLines[0];
  if (Buffer.byteLength(markerLine, 'utf8') > MAX_REPORT_LINE_BYTES) {
    throw new ReportError('too_large', 'Harness report marker line exceeds byte limit');
  }

  const jsonPayload = markerLine.slice(REPORT_MARKER.length).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPayload);
  } catch {
    throw new ReportError('invalid_json', 'Harness report payload is not valid JSON');
  }

  const validated = HarnessReportSchema.safeParse(parsed);
  if (!validated.success) {
    throw new ReportError('invalid_report', 'Harness report failed schema validation');
  }

  return validated.data;
}

export interface ReportLevelSummary {
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
}

export interface ReportSummary extends ReportLevelSummary {
  byLevel: {
    required: ReportLevelSummary;
    recommended: ReportLevelSummary;
  };
}

function emptyLevelSummary(): ReportLevelSummary {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    errored: 0,
    skipped: 0,
  };
}

function recordTestStatus(bucket: ReportLevelSummary, status: TestStatus): void {
  bucket.total += 1;
  switch (status) {
    case 'passed':
      bucket.passed += 1;
      break;
    case 'failed':
      bucket.failed += 1;
      break;
    case 'error':
      bucket.errored += 1;
      break;
    case 'skipped':
      bucket.skipped += 1;
      break;
  }
}

/**
 * Compute aggregate test status counts overall and per requirement level.
 */
export function summarizeReport(report: HarnessReport): ReportSummary {
  const overall = emptyLevelSummary();
  const required = emptyLevelSummary();
  const recommended = emptyLevelSummary();

  for (const test of report.tests) {
    recordTestStatus(overall, test.status);
    recordTestStatus(test.level === 'required' ? required : recommended, test.status);
  }

  return {
    ...overall,
    byLevel: {
      required,
      recommended,
    },
  };
}
