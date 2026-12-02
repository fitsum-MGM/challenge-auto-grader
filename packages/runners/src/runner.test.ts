import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  MAX_RUNNER_OUTPUT_BYTES,
  RunnerOutputV2Schema,
  createFinding,
  parseStoredRunnerOutput,
  sanitizeFindingItems,
  validateRunnerOutputForStorage,
  type HarnessReport,
} from './index.js';

describe('Findings validation and sanitization', () => {
  it('cuts items beyond five and counts them as dropped', () => {
    const raw = ['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4', 'pkg-5', 'pkg-6', 'pkg-7'];
    const { finding, droppedCount } = createFinding({
      code: 'extra_dependency',
      level: 'warning',
      items: raw,
    });

    expect(finding.items).toEqual(['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4', 'pkg-5']);
    expect(droppedCount).toBe(2);
  });

  it('drops items with spaces, shell characters, or 215 characters and counts them', () => {
    const raw = [
      'valid-pkg',
      'bad pkg',
      'bad;rm',
      'bad$(id)',
      'a'.repeat(215),
      '@scope/valid_pkg.name~1',
    ];
    const { items, droppedCount } = sanitizeFindingItems(raw);

    expect(items).toEqual(['valid-pkg', '@scope/valid_pkg.name~1']);
    expect(droppedCount).toBe(4);
  });

  it('rejects unknown finding codes in strict schema', () => {
    const res = FindingSchema.safeParse({
      code: 'unknown_finding_code',
      level: 'warning',
    });
    expect(res.success).toBe(false);
  });
});

function makeValidReport(testCount = 1): HarnessReport {
  return {
    schemaVersion: 1,
    harness: { id: 'node-crud', version: '1.0.0' },
    port: 3000,
    serverReady: true,
    readyMs: 10,
    tests: Array.from({ length: testCount }, (_, i) => ({
      id: `test-${i + 1}`,
      requirement: 'REQ-1',
      level: 'required' as const,
      status: 'passed' as const,
      durationMs: 5,
    })),
  };
}

describe('RunnerOutputV2 and parseStoredRunnerOutput', () => {
  it('parses a valid V2 runner output with 2 attempts', () => {
    const v2 = {
      schemaVersion: 2 as const,
      attempts: [
        {
          report: makeValidReport(1),
          findings: [],
          outcome: 'completed' as const,
        },
        {
          report: makeValidReport(1),
          findings: [{ code: 'wrong_port' as const, level: 'warning' as const }],
          server: { exitedEarly: false, exitCode: null, oomKilled: false },
          outcome: 'completed' as const,
        },
      ],
      selectedAttempt: 1,
    };

    const parsed = RunnerOutputV2Schema.safeParse(v2);
    expect(parsed.success).toBe(true);
    expect(parseStoredRunnerOutput(v2)).toEqual(v2);
  });

  it('reads the legacy V1 shape as a single-attempt V2 output', () => {
    const v1 = {
      report: makeValidReport(1),
      findings: [{ code: 'extra_dependency' as const, level: 'warning' as const, items: ['a'] }],
      server: { exitedEarly: false, exitCode: 0, oomKilled: false },
    };

    const parsed = parseStoredRunnerOutput(v1);
    expect(parsed).toEqual({
      schemaVersion: 2,
      attempts: [
        {
          ...v1,
          outcome: 'completed',
        },
      ],
      selectedAttempt: 0,
    });
  });

  it('rejects invalid V2 shapes (0 attempts, >2 attempts, out-of-range selectedAttempt, unknown keys)', () => {
    expect(
      RunnerOutputV2Schema.safeParse({
        schemaVersion: 2,
        attempts: [],
        selectedAttempt: 0,
      }).success,
    ).toBe(false);

    const attempt = { report: null, findings: [], outcome: 'completed' as const };
    expect(
      RunnerOutputV2Schema.safeParse({
        schemaVersion: 2,
        attempts: [attempt, attempt, attempt],
        selectedAttempt: 0,
      }).success,
    ).toBe(false);

    expect(
      RunnerOutputV2Schema.safeParse({
        schemaVersion: 2,
        attempts: [attempt],
        selectedAttempt: 1,
      }).success,
    ).toBe(false);

    expect(
      RunnerOutputV2Schema.safeParse({
        schemaVersion: 2,
        attempts: [attempt],
        selectedAttempt: 0,
        extra: true,
      }).success,
    ).toBe(false);

    expect(() => parseStoredRunnerOutput({ unexpected: true })).toThrow();
  });

  it('enforces the 128 KiB size cap in validateRunnerOutputForStorage', () => {
    // 200 tests * 2 attempts with long ids/codes to exceed 128 KiB? Wait: 200 tests * ~110 bytes * 2 = ~44 KiB.
    // Let's check: each test id up to 64 chars, requirement 32 chars, code 40 chars.
    const bigReport: HarnessReport = {
      schemaVersion: 1,
      harness: { id: 'node-crud', version: '1.0.0' },
      port: 3000,
      serverReady: true,
      readyMs: 10,
      tests: Array.from({ length: 200 }, (_, i) => ({
        id: `${'a'.repeat(58)}-${String(i).padStart(3, '0')}`,
        requirement: 'R'.repeat(32),
        level: 'required' as const,
        status: 'passed' as const,
        durationMs: 100,
        code: 'c'.repeat(40),
        expected: 200,
        actual: 200,
      })),
    };

    // Wait: 200 * ~200 bytes = ~40 KiB per attempt; 2 attempts = ~80 KiB.
    // Check that 128 KiB cap is enforced by testing MAX_RUNNER_OUTPUT_BYTES directly or if >128 KiB fails.
    const small = {
      schemaVersion: 2 as const,
      attempts: [{ report: bigReport, findings: [], outcome: 'completed' as const }],
      selectedAttempt: 0,
    };
    const okRes = validateRunnerOutputForStorage(small);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.bytes).toBeLessThanOrEqual(MAX_RUNNER_OUTPUT_BYTES);
    }

    // Create a V2 object with 200-test reports in 2 attempts AND 500 findings (each ~1.1 KiB with 5x214-char items) to exceed 128 KiB
    const largeFindings = Array.from({ length: 120 }, () => ({
      code: 'extra_dependency' as const,
      level: 'warning' as const,
      items: Array.from({ length: 5 }, () => 'x'.repeat(214)),
    }));
    const oversized = {
      schemaVersion: 2 as const,
      attempts: [
        { report: bigReport, findings: largeFindings, outcome: 'completed' as const },
        { report: bigReport, findings: largeFindings, outcome: 'completed' as const },
      ],
      selectedAttempt: 0,
    };
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(
      MAX_RUNNER_OUTPUT_BYTES,
    );
    expect(validateRunnerOutputForStorage(oversized)).toEqual({
      ok: false,
      reason: 'invalid_report',
    });
  });
});
