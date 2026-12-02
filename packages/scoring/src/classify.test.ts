import type { RunnerResult } from '@grader/runners';
import { describe, expect, it } from 'vitest';
import { classifyRunnerResult } from './index.js';

function makeRunnerResult(overrides: Partial<RunnerResult> = {}): RunnerResult {
  return {
    outcome: 'completed',
    report: {
      schemaVersion: 1,
      harness: { id: 'http-api', version: '1.0.0' },
      port: 3000,
      serverReady: true,
      readyMs: 100,
      tests: [],
    },
    findings: [],
    ...overrides,
  };
}

describe('classifyRunnerResult', () => {
  it('returns runner_error when outcome is error', () => {
    const res = classifyRunnerResult(makeRunnerResult({ outcome: 'error', report: null }));
    expect(res).toEqual({ scorable: false, reason: 'runner_error' });
  });

  it('returns runner_timeout when outcome is timed_out', () => {
    const res = classifyRunnerResult(makeRunnerResult({ outcome: 'timed_out', report: null }));
    expect(res).toEqual({ scorable: false, reason: 'runner_timeout' });
  });

  it('returns harness_timeout when findings contain harness_timeout', () => {
    const res = classifyRunnerResult(
      makeRunnerResult({
        report: null,
        findings: [{ code: 'harness_timeout', level: 'error' }],
      }),
    );
    expect(res).toEqual({ scorable: false, reason: 'harness_timeout' });
  });

  it('returns harness_failed when findings contain harness_failed', () => {
    const res = classifyRunnerResult(
      makeRunnerResult({
        report: null,
        findings: [{ code: 'harness_failed', level: 'error' }],
      }),
    );
    expect(res).toEqual({ scorable: false, reason: 'harness_failed' });
  });

  it('returns no_report when report is null and findings are empty', () => {
    const res = classifyRunnerResult(makeRunnerResult({ report: null, findings: [] }));
    expect(res).toEqual({ scorable: false, reason: 'no_report' });
  });

  it('is scorable when report is null and findings contain missing_entry', () => {
    const res = classifyRunnerResult(
      makeRunnerResult({
        report: null,
        findings: [{ code: 'missing_entry', level: 'error' }],
      }),
    );
    expect(res).toEqual({ scorable: true });
  });

  it('is scorable when report has serverReady false', () => {
    const res = classifyRunnerResult(
      makeRunnerResult({
        report: {
          schemaVersion: 1,
          harness: { id: 'http-api', version: '1.0.0' },
          port: 3000,
          serverReady: false,
          readyMs: null,
          tests: [
            {
              id: 'health',
              requirement: 'REQ-1',
              level: 'required',
              status: 'failed',
              durationMs: 10,
            },
          ],
        },
      }),
    );
    expect(res).toEqual({ scorable: true });
  });

  it('enforces precedence: runner_error > runner_timeout > harness_timeout > harness_failed > no_report', () => {
    expect(
      classifyRunnerResult(
        makeRunnerResult({
          outcome: 'error',
          report: null,
          findings: [
            { code: 'harness_timeout', level: 'error' },
            { code: 'harness_failed', level: 'error' },
          ],
        }),
      ),
    ).toEqual({ scorable: false, reason: 'runner_error' });

    expect(
      classifyRunnerResult(
        makeRunnerResult({
          outcome: 'timed_out',
          report: null,
          findings: [
            { code: 'harness_timeout', level: 'error' },
            { code: 'harness_failed', level: 'error' },
          ],
        }),
      ),
    ).toEqual({ scorable: false, reason: 'runner_timeout' });

    expect(
      classifyRunnerResult(
        makeRunnerResult({
          outcome: 'completed',
          report: null,
          findings: [
            { code: 'harness_failed', level: 'error' },
            { code: 'harness_timeout', level: 'error' },
            { code: 'missing_entry', level: 'error' },
          ],
        }),
      ),
    ).toEqual({ scorable: false, reason: 'harness_timeout' });

    expect(
      classifyRunnerResult(
        makeRunnerResult({
          outcome: 'completed',
          report: null,
          findings: [
            { code: 'harness_failed', level: 'error' },
            { code: 'missing_entry', level: 'error' },
          ],
        }),
      ),
    ).toEqual({ scorable: false, reason: 'harness_failed' });
  });
});
