import { describe, expect, it } from 'vitest';
import {
  HarnessReportSchema,
  REPORT_MARKER,
  ReportError,
  parseHarnessReport,
  summarizeReport,
  type HarnessReport,
} from './index.js';

function makeValidReport(overrides: Partial<HarnessReport> = {}): HarnessReport {
  return {
    schemaVersion: 1,
    harness: {
      id: 'http-api',
      version: '1.2.0',
    },
    port: 3000,
    serverReady: true,
    readyMs: 120,
    tests: [
      {
        id: 'health-check',
        requirement: 'REQ-1.1',
        level: 'required',
        status: 'passed',
        durationMs: 15,
        code: 'ok',
        expected: 200,
        actual: 200,
      },
    ],
    ...overrides,
  };
}

describe('HarnessReportSchema and parseHarnessReport', () => {
  describe('valid reports', () => {
    it('parses a full valid report', () => {
      const report = makeValidReport();
      expect(HarnessReportSchema.parse(report)).toEqual(report);
    });

    it('parses a minimal report with zero tests and port null', () => {
      const minimal: HarnessReport = {
        schemaVersion: 1,
        harness: { id: 'minimal', version: '0.1.0' },
        port: null,
        serverReady: false,
        readyMs: null,
        tests: [],
      };
      expect(HarnessReportSchema.parse(minimal)).toEqual(minimal);
    });
  });

  describe('rejected reports', () => {
    it('rejects an unknown key at the top level', () => {
      const input = { ...makeValidReport(), extraTopKey: true };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects an unknown key in harness', () => {
      const report = makeValidReport();
      const input = { ...report, harness: { ...report.harness, extraHarnessKey: 'x' } };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects an unknown key in a test', () => {
      const report = makeValidReport();
      const input = {
        ...report,
        tests: [{ ...report.tests[0], extraTestKey: 1 }],
      };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects duplicate test ids', () => {
      const report = makeValidReport();
      const input = {
        ...report,
        tests: [report.tests[0], { ...report.tests[0] }],
      };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects 201 tests', () => {
      const tests = Array.from({ length: 201 }, (_, i) => ({
        id: `test-${i}`,
        requirement: 'REQ-1',
        level: 'required' as const,
        status: 'passed' as const,
        durationMs: 1,
      }));
      expect(HarnessReportSchema.safeParse(makeValidReport({ tests })).success).toBe(false);
    });

    it('rejects level "optional"', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], level: 'optional' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects status "ok"', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], status: 'ok' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects durationMs -1', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], durationMs: -1 }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects durationMs 60001', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], durationMs: 60_001 }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects durationMs 1.5', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], durationMs: 1.5 }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects test id with uppercase', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], id: 'Health-Check' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects test id with a space', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], id: 'health check' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects test id with 65 characters', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], id: 'a'.repeat(65) }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects requirement with lowercase', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], requirement: 'req-1' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects code with a space', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], code: 'bad code' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects code with 41 characters', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], code: 'a'.repeat(41) }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects schemaVersion 2', () => {
      const input = { ...makeValidReport(), schemaVersion: 2 };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects port 0', () => {
      const input = makeValidReport({ port: 0 });
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects port 65536', () => {
      const input = makeValidReport({ port: 65_536 });
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects a free-text extra field named "message"', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], message: 'free text' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });

    it('rejects a free-text extra field named "detail"', () => {
      const report = makeValidReport();
      const input = { ...report, tests: [{ ...report.tests[0], detail: 'free text' }] };
      expect(HarnessReportSchema.safeParse(input).success).toBe(false);
    });
  });

  describe('parseHarnessReport', () => {
    it('extracts a valid marker line among other output lines', () => {
      const report = makeValidReport();
      const stdout = [
        'starting server...',
        'running test suite',
        `${REPORT_MARKER} ${JSON.stringify(report)}`,
        'done.',
      ].join('\n');

      expect(parseHarnessReport(stdout)).toEqual(report);
    });

    it('throws ReportError with code no_report when no marker line exists and omits input canary', () => {
      const canary = 'CANARY_NO_REPORT_9182';
      let caught: unknown;
      try {
        parseHarnessReport(`hello ${canary}\nworld`);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportError);
      expect((caught as ReportError).code).toBe('no_report');
      expect((caught as ReportError).message).not.toContain(canary);
    });

    it('throws ReportError with code multiple_reports when two marker lines exist', () => {
      const report = makeValidReport();
      const canary = 'CANARY_MULTI_REPORT_7731';
      const stdout = [
        `${REPORT_MARKER} ${JSON.stringify(report)}`,
        `${canary}`,
        `${REPORT_MARKER} ${JSON.stringify(makeValidReport({ port: 4000 }))}`,
      ].join('\n');

      let caught: unknown;
      try {
        parseHarnessReport(stdout);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportError);
      expect((caught as ReportError).code).toBe('multiple_reports');
      expect((caught as ReportError).message).not.toContain(canary);
    });

    it('throws ReportError with code too_large when marker line exceeds 64 KiB', () => {
      const canary = 'CANARY_TOO_LARGE_5512';
      const oversizeLine = `${REPORT_MARKER} ${canary}${'x'.repeat(65_537)}`;

      let caught: unknown;
      try {
        parseHarnessReport(oversizeLine);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportError);
      expect((caught as ReportError).code).toBe('too_large');
      expect((caught as ReportError).message).not.toContain(canary);
    });

    it('throws ReportError with code invalid_json when marker payload is invalid JSON', () => {
      const canary = 'CANARY_BAD_JSON_3344';
      let caught: unknown;
      try {
        parseHarnessReport(`${REPORT_MARKER} {${canary}`);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportError);
      expect((caught as ReportError).code).toBe('invalid_json');
      expect((caught as ReportError).message).not.toContain(canary);
    });

    it('throws ReportError with code invalid_report when marker JSON fails schema validation', () => {
      const canary = 'CANARY_BAD_SHAPE_6621';
      let caught: unknown;
      try {
        parseHarnessReport(`${REPORT_MARKER} ${JSON.stringify({ bad: canary })}`);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ReportError);
      expect((caught as ReportError).code).toBe('invalid_report');
      expect((caught as ReportError).message).not.toContain(canary);
    });
  });

  describe('summarizeReport', () => {
    it('counts per status and per level for a mixed report', () => {
      const report = makeValidReport({
        tests: [
          {
            id: 'r1',
            requirement: 'REQ-1',
            level: 'required',
            status: 'passed',
            durationMs: 10,
          },
          {
            id: 'r2',
            requirement: 'REQ-2',
            level: 'required',
            status: 'failed',
            durationMs: 12,
          },
          {
            id: 'r3',
            requirement: 'REQ-3',
            level: 'required',
            status: 'error',
            durationMs: 5,
          },
          {
            id: 'r4',
            requirement: 'REQ-4',
            level: 'required',
            status: 'skipped',
            durationMs: 0,
          },
          {
            id: 'o1',
            requirement: 'REC-1',
            level: 'recommended',
            status: 'passed',
            durationMs: 8,
          },
          {
            id: 'o2',
            requirement: 'REC-2',
            level: 'recommended',
            status: 'failed',
            durationMs: 9,
          },
        ],
      });

      expect(summarizeReport(report)).toEqual({
        total: 6,
        passed: 2,
        failed: 2,
        errored: 1,
        skipped: 1,
        byLevel: {
          required: {
            total: 4,
            passed: 1,
            failed: 1,
            errored: 1,
            skipped: 1,
          },
          recommended: {
            total: 2,
            passed: 1,
            failed: 1,
            errored: 0,
            skipped: 0,
          },
        },
      });
    });

    it('returns all zeros for an empty report', () => {
      const report = makeValidReport({ tests: [] });
      expect(summarizeReport(report)).toEqual({
        total: 0,
        passed: 0,
        failed: 0,
        errored: 0,
        skipped: 0,
        byLevel: {
          required: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
          recommended: { total: 0, passed: 0, failed: 0, errored: 0, skipped: 0 },
        },
      });
    });
  });
});
