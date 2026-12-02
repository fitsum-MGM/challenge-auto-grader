import type { Finding, HarnessReport, TestResult } from '@grader/runners';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING_CONFIG,
  effectiveScore,
  roundHalfUp,
  scoreResultSchema,
  scoreRun,
  type ScoringConfig,
} from './index.js';

function makeTest(overrides: Partial<TestResult> = {}): TestResult {
  return {
    id: 'test-1',
    requirement: 'REQ-1',
    level: 'required',
    status: 'passed',
    durationMs: 10,
    ...overrides,
  };
}

function makeReport(tests: TestResult[]): HarnessReport {
  return {
    schemaVersion: 1,
    harness: { id: 'http-api', version: '1.0.0' },
    port: 3000,
    serverReady: true,
    readyMs: 100,
    tests,
  };
}

describe('Functional scoring', () => {
  it('scores 100 when all tests pass', () => {
    const report = makeReport([
      makeTest({ id: 'req-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 'rec-1', requirement: 'REQ-2', level: 'recommended', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.functional.score).toBe(100);
    expect(result.tests).toEqual({ passed: 2, total: 2 });
  });

  it('computes exact score when 1 of 3 recommended fails and all 12 required pass', () => {
    const tests: TestResult[] = [];
    for (let i = 1; i <= 12; i += 1) {
      tests.push(
        makeTest({
          id: `req-${i}`,
          requirement: `REQ-${i}`,
          level: 'required',
          status: 'passed',
        }),
      );
    }
    for (let i = 1; i <= 3; i += 1) {
      tests.push(
        makeTest({
          id: `rec-${i}`,
          requirement: `REQ-REC-${i}`,
          level: 'recommended',
          status: i === 3 ? 'failed' : 'passed',
        }),
      );
    }

    // earned = 12 * 2 + 2 * 1 = 26, possible = 12 * 2 + 3 * 1 = 27
    // 26 / 27 * 100 = 96.296296... -> 96.3
    const result = scoreRun({ report: makeReport(tests), findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.functional.score).toBe(96.3);
    expect(result.tests).toEqual({ passed: 14, total: 15 });
  });

  it('counts skipped, error, and failed tests as possible but not earned', () => {
    const report = makeReport([
      makeTest({ id: 't-pass', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't-skip', requirement: 'REQ-2', level: 'required', status: 'skipped' }),
      makeTest({ id: 't-err', requirement: 'REQ-3', level: 'required', status: 'error' }),
      makeTest({ id: 't-fail', requirement: 'REQ-4', level: 'required', status: 'failed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.functional.score).toBe(25);
    expect(result.tests).toEqual({ passed: 1, total: 4 });
  });

  it('scores 0 with no_tests note for an empty tests array', () => {
    const result = scoreRun({ report: makeReport([]), findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.functional.score).toBe(0);
    expect(result.categories.functional.notes).toEqual(['no_tests']);
  });

  it('ignores recommended failures when levelPoints.recommended is 0', () => {
    const config: ScoringConfig = {
      ...DEFAULT_SCORING_CONFIG,
      levelPoints: { required: 2, recommended: 0 },
    };
    const report = makeReport([
      makeTest({ id: 'req-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 'rec-1', requirement: 'REQ-2', level: 'recommended', status: 'failed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, config);
    expect(result.categories.functional.score).toBe(100);
  });
});

describe('Checklist scoring', () => {
  it('marks a requirement satisfied when all its required tests pass', () => {
    const report = makeReport([
      makeTest({ id: 't-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't-2', requirement: 'REQ-1', level: 'required', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.checklist.score).toBe(100);
    expect(result.categories.checklist.details).toEqual({
      satisfied: ['REQ-1'],
      unsatisfied: [],
    });
  });

  it('marks a requirement unsatisfied when one required test fails', () => {
    const report = makeReport([
      makeTest({ id: 't-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't-2', requirement: 'REQ-1', level: 'required', status: 'failed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.checklist.score).toBe(0);
    expect(result.categories.checklist.details).toEqual({
      satisfied: [],
      unsatisfied: ['REQ-1'],
    });
  });

  it('does not count a requirement that only has recommended tests', () => {
    const report = makeReport([
      makeTest({ id: 't-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't-2', requirement: 'REQ-REC', level: 'recommended', status: 'failed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.checklist.score).toBe(100);
    expect(result.categories.checklist.details).toEqual({
      satisfied: ['REQ-1'],
      unsatisfied: [],
    });
  });

  it('scores 0 with no_requirements when there are no required tests', () => {
    const report = makeReport([
      makeTest({ id: 't-1', requirement: 'REQ-REC', level: 'recommended', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.checklist.score).toBe(0);
    expect(result.categories.checklist.notes).toEqual(['no_requirements']);
  });
});

describe('Hygiene scoring', () => {
  it('scores 100 with no findings', () => {
    const result = scoreRun({ report: makeReport([]), findings: [] }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.hygiene.score).toBe(100);
  });

  it('scores 70 with committed_node_modules under defaults', () => {
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [{ code: 'committed_node_modules', level: 'warning' }],
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(result.categories.hygiene.score).toBe(70);
  });

  it('scores 70 with 2 extra dependencies under defaults', () => {
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [{ code: 'extra_dependency', level: 'warning', items: ['lodash', 'axios'] }],
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(result.categories.hygiene.score).toBe(70);
  });

  it('caps extra dependencies penalty at 45 (score 55) for 5 items', () => {
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [
          {
            code: 'extra_dependency',
            level: 'warning',
            items: ['a', 'b', 'c', 'd', 'e'],
          },
        ],
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(result.categories.hygiene.score).toBe(55);
  });

  it('scores 25 with committed_node_modules plus 5 extra dependencies', () => {
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [
          { code: 'committed_node_modules', level: 'warning' },
          { code: 'extra_dependency', level: 'warning', items: ['a', 'b', 'c', 'd', 'e'] },
        ],
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(result.categories.hygiene.score).toBe(25);
  });

  it('floors hygiene score at 0 when penalties exceed 100', () => {
    const config: ScoringConfig = {
      ...DEFAULT_SCORING_CONFIG,
      penalties: {
        committedNodeModules: 80,
        extraDependencyEach: 20,
        extraDependencyMax: 60,
      },
    };
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [
          { code: 'committed_node_modules', level: 'warning' },
          { code: 'extra_dependency', level: 'warning', items: ['a', 'b', 'c'] },
        ],
      },
      config,
    );
    expect(result.categories.hygiene.score).toBe(0);
  });

  it('records other findings as notes without subtracting points', () => {
    const result = scoreRun(
      {
        report: makeReport([]),
        findings: [
          { code: 'wrong_port', level: 'warning' },
          { code: 'server_exited_early', level: 'error' },
        ],
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(result.categories.hygiene.score).toBe(100);
    expect(result.categories.hygiene.notes).toEqual(['server_exited_early', 'wrong_port']);
  });
});

describe('Partial scoring, effective weights, and totals', () => {
  it('marks quality and documentation unmeasured, renormalizes weights, and totals 100 on a perfect run', () => {
    const report = makeReport([
      makeTest({ id: 't-1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);

    expect(result.partial).toBe(true);
    expect(result.unmeasured).toEqual(['quality', 'documentation']);
    expect(result.categories.quality.status).toBe('not_measured');
    expect(result.categories.quality.score).toBeNull();
    expect(result.categories.quality.effectiveWeight).toBe(0);
    expect(result.categories.quality.notes).toEqual(['not_measured_yet']);
    expect(result.categories.documentation.status).toBe('not_measured');
    expect(result.categories.documentation.score).toBeNull();
    expect(result.categories.documentation.effectiveWeight).toBe(0);
    expect(result.categories.documentation.notes).toEqual(['not_measured_yet']);

    expect(result.categories.functional.effectiveWeight).toBe(66.67);
    expect(result.categories.checklist.effectiveWeight).toBe(20);
    expect(result.categories.hygiene.effectiveWeight).toBe(13.33);
    expect(result.total).toBe(100);
  });

  it('matches a hand-computed example to the cent', () => {
    // Hand-computed example with DEFAULT_SCORING_CONFIG (weights: functional 50, checklist 15, hygiene 10; measured sum = 75):
    // Tests:
    //   t1: REQ-1, required (2 pts), passed -> 2/2
    //   t2: REQ-1, recommended (1 pt), failed -> 0/1
    //   t3: REQ-2, required (2 pts), failed -> 0/2
    //   t4: REQ-3, required (2 pts), passed -> 2/2
    // Functional: earned = 4, possible = 7
    //   score = roundHalfUp(4 * 100, 7, 2) = 57.14 (5714 hundredths)
    // Checklist:
    //   REQ-1: 1/1 required passed -> satisfied
    //   REQ-2: 0/1 required passed -> unsatisfied
    //   REQ-3: 1/1 required passed -> satisfied
    //   score = roundHalfUp(2 * 100, 3, 2) = 66.67 (6667 hundredths)
    // Hygiene:
    //   1 extra_dependency (1 item) -> 100 - 15 = 85 (8500 hundredths)
    // Weighted sum in hundredths:
    //   5000 * 5714 + 1500 * 6667 + 1000 * 8500
    //   = 28,570,000 + 10,000,500 + 8,500,000
    //   = 47,070,500
    // Divided by measuredWeightSumH (7500):
    //   47,070,500 / 7500 = 6276.0666... -> rounds half-up to 6276 hundredths = 62.76
    const report = makeReport([
      makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't2', requirement: 'REQ-1', level: 'recommended', status: 'failed' }),
      makeTest({ id: 't3', requirement: 'REQ-2', level: 'required', status: 'failed' }),
      makeTest({ id: 't4', requirement: 'REQ-3', level: 'required', status: 'passed' }),
    ]);
    const findings: Finding[] = [{ code: 'extra_dependency', level: 'warning', items: ['lodash'] }];

    const result = scoreRun({ report, findings }, DEFAULT_SCORING_CONFIG);
    expect(result.categories.functional.score).toBe(57.14);
    expect(result.categories.checklist.score).toBe(66.67);
    expect(result.categories.hygiene.score).toBe(85);
    expect(result.total).toBe(62.76);
  });

  it('excludes categories with weight 0 without making the score partial', () => {
    const config: ScoringConfig = {
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 70,
        checklist: 20,
        hygiene: 10,
        quality: 0,
        documentation: 0,
      },
    };
    const report = makeReport([
      makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, config);
    expect(result.partial).toBe(false);
    expect(result.unmeasured).toEqual([]);
    expect(result.total).toBe(100);
  });

  it('returns total 0 with no_measured_weight when all measured weights are 0', () => {
    const config: ScoringConfig = {
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 0,
        checklist: 0,
        hygiene: 0,
        quality: 50,
        documentation: 50,
      },
    };
    const report = makeReport([
      makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
    ]);

    const result = scoreRun({ report, findings: [] }, config);
    expect(result.total).toBe(0);
    expect(result.notes).toEqual(['no_measured_weight']);
    expect(result.partial).toBe(true);
    expect(result.unmeasured).toEqual(['quality', 'documentation']);
  });
});

describe('Determinism', () => {
  it('produces identical output across 1000 runs', () => {
    const report = makeReport([
      makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't2', requirement: 'REQ-2', level: 'recommended', status: 'failed' }),
    ]);
    const findings: Finding[] = [{ code: 'extra_dependency', level: 'warning', items: ['lodash'] }];

    const baseline = scoreRun({ report, findings }, DEFAULT_SCORING_CONFIG);
    for (let i = 0; i < 1000; i += 1) {
      expect(scoreRun({ report, findings }, DEFAULT_SCORING_CONFIG)).toEqual(baseline);
    }
  });

  it('produces the same total when tests and findings are shuffled', () => {
    const testsA = [
      makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: 't2', requirement: 'REQ-2', level: 'required', status: 'failed' }),
      makeTest({ id: 't3', requirement: 'REQ-3', level: 'recommended', status: 'passed' }),
    ];
    const testsB = [testsA[2], testsA[0], testsA[1]];
    const findingsA: Finding[] = [
      { code: 'committed_node_modules', level: 'warning' },
      { code: 'extra_dependency', level: 'warning', items: ['b', 'a'] },
    ];
    const findingsB: Finding[] = [
      { code: 'extra_dependency', level: 'warning', items: ['a', 'b'] },
      { code: 'committed_node_modules', level: 'warning' },
    ];

    const resA = scoreRun(
      { report: makeReport(testsA), findings: findingsA },
      DEFAULT_SCORING_CONFIG,
    );
    const resB = scoreRun(
      { report: makeReport(testsB), findings: findingsB },
      DEFAULT_SCORING_CONFIG,
    );
    expect(resA.total).toBe(resB.total);
    expect(resA).toEqual(resB);
  });
});

describe('roundHalfUp', () => {
  it('rounds x.xx5 up to the next hundredth', () => {
    expect(roundHalfUp(1, 200, 2)).toBe(0.01);
    expect(roundHalfUp(15, 2000, 2)).toBe(0.01);
    expect(roundHalfUp(1005, 1000, 2)).toBe(1.01);
  });

  it('handles cases where naive floating point arithmetic differs', () => {
    // In IEEE 754 float: 1.005 * 100 === 100.49999999999999 and 2.675 * 100 === 267.49999999999994
    expect(roundHalfUp(1005, 1000, 2)).toBe(1.01);
    expect(roundHalfUp(2675, 1000, 2)).toBe(2.68);
  });

  it('rejects negative inputs', () => {
    expect(() => roundHalfUp(-1, 10, 2)).toThrow(RangeError);
    expect(() => roundHalfUp(1, -10, 2)).toThrow(RangeError);
    expect(() => roundHalfUp(1, 10, -1)).toThrow(RangeError);
  });

  it('throws when denominator is 0', () => {
    expect(() => roundHalfUp(1, 0, 2)).toThrow(RangeError);
  });
});

describe('scoreResultSchema and sanitization', () => {
  it('always validates scoreRun output and rejects unknown keys', () => {
    const result = scoreRun(
      {
        report: makeReport([
          makeTest({ id: 't1', requirement: 'REQ-1', level: 'required', status: 'passed' }),
        ]),
        findings: [],
      },
      DEFAULT_SCORING_CONFIG,
    );

    expect(scoreResultSchema.safeParse(result).success).toBe(true);
    expect(scoreResultSchema.safeParse({ ...result, extraField: 'nope' }).success).toBe(false);
  });

  it('drops untrusted finding items and test ids containing spaces, shell chars, or >214 chars', () => {
    const longString = 'a'.repeat(215);
    const badIdWithSpace = 'bad test id';
    const badIdWithShell = 'test;rm -rf /';
    const badItemWithSpace = 'bad item';
    const badItemWithShell = '$(whoami)';

    const report = makeReport([
      makeTest({ id: badIdWithSpace, requirement: 'REQ-1', level: 'required', status: 'passed' }),
      makeTest({ id: badIdWithShell, requirement: 'REQ-2', level: 'required', status: 'passed' }),
      makeTest({ id: longString, requirement: 'REQ-3', level: 'required', status: 'passed' }),
      makeTest({ id: 'valid-id', requirement: 'REQ-4', level: 'required', status: 'passed' }),
    ]);

    const findings: Finding[] = [
      {
        code: 'extra_dependency',
        level: 'warning',
        items: [badItemWithSpace, badItemWithShell, longString, 'lodash'],
      },
    ];

    const result = scoreRun({ report, findings }, DEFAULT_SCORING_CONFIG);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(badIdWithSpace);
    expect(serialized).not.toContain(badIdWithShell);
    expect(serialized).not.toContain(badItemWithSpace);
    expect(serialized).not.toContain(badItemWithShell);
    expect(serialized).not.toContain(longString);
    expect(serialized).toContain('valid-id');
    expect(serialized).toContain('lodash');
  });
});

describe('effectiveScore', () => {
  it('clamps automated + sum(deltas) to 0..100 in integer hundredths', () => {
    expect(effectiveScore(80, [15, 10])).toBe(100);
    expect(effectiveScore(20, [-30])).toBe(0);
    expect(effectiveScore(33.33, [0.01, -0.02])).toBe(33.32);
    expect(effectiveScore(50, [])).toBe(50);
  });
});
