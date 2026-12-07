import { HarnessReportSchema, type HarnessReport, type TestResult } from '../report.js';

export interface GoTestJsonEvent {
  Time?: string;
  Action?: string;
  Package?: string;
  Test?: string;
  Elapsed?: number;
  Output?: string;
}

export interface GoParsedTestCase {
  packageName: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  output: string[];
}

export interface GoTestParseResult {
  testsPassed: number;
  testsTotal: number;
  testsFailed: number;
  testsSkipped: number;
  failingTests: string[];
  compileFailed: boolean;
  rawLogs: string;
  tests: GoParsedTestCase[];
}

const MAX_DURATION_MS = 60_000;
const MAX_TEST_ID_LEN = 64;
const MAX_OUTPUT_LINES_PER_TEST = 100;

function clampDurationMs(elapsedSeconds: unknown): number {
  if (typeof elapsedSeconds !== 'number' || !Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) {
    return 0;
  }
  return Math.min(MAX_DURATION_MS, Math.round(elapsedSeconds * 1000));
}

function sanitizeTestId(rawName: string, usedIds: Set<string>): string {
  const baseRaw = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = (baseRaw.length > 0 ? baseRaw : 'go-test').slice(0, MAX_TEST_ID_LEN);

  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }

  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixStr = `-${suffix}`;
    const candidate = `${base.slice(0, MAX_TEST_ID_LEN - suffixStr.length)}${suffixStr}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }

  return `go-test-${usedIds.size + 1}`;
}

/**
 * Parse newline-delimited `go test -json` output into structured test counts,
 * failing test names, compile-failure state, and raw logs.
 */
export function parseGoTestJson(
  stdout: string,
  stderr = '',
  exitCode: number | null = null,
): GoTestParseResult {
  const tracked = new Map<
    string,
    {
      packageName: string;
      name: string;
      status?: 'passed' | 'failed' | 'skipped';
      durationMs: number;
      output: string[];
    }
  >();

  let sawBuildFail = false;
  let sawPackageFailWithoutTests = false;
  const packagesWithTests = new Set<string>();

  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let event: GoTestJsonEvent;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      event = parsed as GoTestJsonEvent;
    } catch {
      // Non-JSON compiler or runtime line; preserved in rawLogs.
      continue;
    }

    const pkg = typeof event.Package === 'string' ? event.Package : '';
    const testName = typeof event.Test === 'string' ? event.Test : '';
    const action = typeof event.Action === 'string' ? event.Action : '';

    if (testName.length > 0) {
      packagesWithTests.add(pkg);
      const key = `${pkg}::${testName}`;
      let entry = tracked.get(key);
      if (!entry) {
        entry = {
          packageName: pkg,
          name: testName,
          durationMs: 0,
          output: [],
        };
        tracked.set(key, entry);
      }

      if (typeof event.Output === 'string' && entry.output.length < MAX_OUTPUT_LINES_PER_TEST) {
        entry.output.push(event.Output);
      }

      if (action === 'pass') {
        entry.status = 'passed';
        entry.durationMs = clampDurationMs(event.Elapsed);
      } else if (action === 'fail') {
        entry.status = 'failed';
        entry.durationMs = clampDurationMs(event.Elapsed);
      } else if (action === 'skip') {
        entry.status = 'skipped';
        entry.durationMs = clampDurationMs(event.Elapsed);
      }
      continue;
    }

    if (action === 'build-fail') {
      sawBuildFail = true;
    } else if (action === 'output' && typeof event.Output === 'string') {
      if (event.Output.includes('[build failed]')) {
        sawBuildFail = true;
      }
    } else if (action === 'fail' && !packagesWithTests.has(pkg)) {
      sawPackageFailWithoutTests = true;
    }
  }

  const tests: GoParsedTestCase[] = [];
  const failingTests: string[] = [];
  let testsPassed = 0;
  let testsFailed = 0;
  let testsSkipped = 0;

  for (const entry of tracked.values()) {
    const status: 'passed' | 'failed' | 'skipped' = entry.status ?? 'failed';
    tests.push({
      packageName: entry.packageName,
      name: entry.name,
      status,
      durationMs: entry.durationMs,
      output: entry.output,
    });

    if (status === 'passed') {
      testsPassed += 1;
    } else if (status === 'failed') {
      testsFailed += 1;
      failingTests.push(entry.name);
    } else {
      testsSkipped += 1;
    }
  }

  const testsTotal = tests.length;
  const compileFailed =
    sawBuildFail ||
    (testsTotal === 0 &&
      (sawPackageFailWithoutTests || (exitCode !== null && exitCode !== 0)));

  const rawLogs = [stdout.trimEnd(), stderr.trimEnd()].filter((s) => s.length > 0).join('\n');

  return {
    testsPassed,
    testsTotal,
    testsFailed,
    testsSkipped,
    failingTests,
    compileFailed,
    rawLogs,
    tests,
  };
}

/**
 * Convert parsed Go test results into a validated HarnessReport for scoring.
 */
export function toHarnessReport(parsed: GoTestParseResult): HarnessReport {
  const usedIds = new Set<string>();
  const reportTests: TestResult[] = [];

  for (const test of parsed.tests.slice(0, 200)) {
    const id = sanitizeTestId(test.name, usedIds);
    reportTests.push({
      id,
      requirement: 'GO-TEST',
      level: 'required',
      status: test.status,
      durationMs: test.durationMs,
      ...(test.status === 'failed' ? { code: 'test_failed' } : {}),
    });
  }

  if (parsed.compileFailed && reportTests.length === 0) {
    reportTests.push({
      id: 'go-build',
      requirement: 'BUILD',
      level: 'required',
      status: 'error',
      durationMs: 0,
      code: 'compile_error',
    });
  }

  return HarnessReportSchema.parse({
    schemaVersion: 1,
    harness: {
      id: 'go-api',
      version: '1.0.0',
    },
    port: null,
    serverReady: !parsed.compileFailed,
    readyMs: null,
    tests: reportTests,
  });
}
