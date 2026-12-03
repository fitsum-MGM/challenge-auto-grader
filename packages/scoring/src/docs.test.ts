import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { HarnessReport, TestLevel } from '@grader/runners';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCORING_CONFIG, scoreRun } from './index.js';

interface TestSpec {
  id: string;
  requirement: string;
  level: TestLevel;
}

interface WorkedExampleDoc {
  fixture: 'reference' | 'no-validation';
  testsPassed: number;
  testsTotal: number;
  functional: {
    earnedPoints: number;
    possiblePoints: number;
    score: number;
    effectiveWeight: number;
    contribution: number;
  };
  checklist: {
    satisfiedCount: number;
    unsatisfiedCount: number;
    score: number;
    effectiveWeight: number;
    contribution: number;
  };
  hygiene: {
    score: number;
    effectiveWeight: number;
    contribution: number;
  };
  total: number;
}

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function loadNodeCrudSpecs(): TestSpec[] {
  const harnessSource = readFileSync(
    `${REPO_ROOT}/challenges/node-crud/harness/harness.js`,
    'utf8',
  );
  const matches = harnessSource.matchAll(
    /\{\s*id:\s*'([a-z0-9-]+)',\s*requirement:\s*'([A-Z0-9.-]+)',\s*level:\s*'(required|recommended)'\s*\}/g,
  );
  const specs: TestSpec[] = [];
  for (const m of matches) {
    specs.push({
      id: m[1],
      requirement: m[2],
      level: m[3] as TestLevel,
    });
  }
  return specs;
}

function loadExpectedFailures(): Record<string, { required: string[]; recommended: string[] }> {
  const raw = readFileSync(
    `${REPO_ROOT}/packages/runners/src/node-crud/expected-failures.json`,
    'utf8',
  );
  return JSON.parse(raw) as Record<string, { required: string[]; recommended: string[] }>;
}

function extractScoringExampleBlocks(markdown: string): WorkedExampleDoc[] {
  const blocks: WorkedExampleDoc[] = [];
  const regex = /```scoring-example\s*\n([\s\S]*?)\n```/g;
  for (const match of markdown.matchAll(regex)) {
    blocks.push(JSON.parse(match[1]) as WorkedExampleDoc);
  }
  return blocks;
}

describe('docs/scoring.md worked examples', () => {
  it('matches the real scoring engine output for reference and no-validation fixtures', () => {
    const markdown = readFileSync(`${REPO_ROOT}/docs/scoring.md`, 'utf8');
    const examples = extractScoringExampleBlocks(markdown);
    expect(examples.length).toBe(2);

    const specs = loadNodeCrudSpecs();
    expect(specs.length).toBeGreaterThan(0);

    const expectedFailures = loadExpectedFailures();

    for (const example of examples) {
      const failingIds = new Set<string>(
        example.fixture === 'reference'
          ? []
          : [
              ...(expectedFailures[example.fixture]?.required ?? []),
              ...(expectedFailures[example.fixture]?.recommended ?? []),
            ],
      );

      const report: HarnessReport = {
        schemaVersion: 1,
        harness: { id: 'node-crud', version: '1.0.0' },
        port: 3000,
        serverReady: true,
        readyMs: 10,
        tests: specs.map((spec) => ({
          id: spec.id,
          requirement: spec.requirement,
          level: spec.level,
          status: failingIds.has(spec.id) ? 'failed' : 'passed',
          durationMs: 5,
        })),
      };

      const computed = scoreRun({ report, findings: [] }, DEFAULT_SCORING_CONFIG);

      expect(example.testsPassed).toBe(computed.tests.passed);
      expect(example.testsTotal).toBe(computed.tests.total);

      expect(example.functional.earnedPoints).toBe(
        computed.categories.functional.details.earnedPoints,
      );
      expect(example.functional.possiblePoints).toBe(
        computed.categories.functional.details.possiblePoints,
      );
      expect(example.functional.score).toBe(computed.categories.functional.score);
      expect(example.functional.effectiveWeight).toBe(
        computed.categories.functional.effectiveWeight,
      );
      expect(example.functional.contribution).toBe(computed.categories.functional.contribution);

      expect(example.checklist.satisfiedCount).toBe(
        computed.categories.checklist.details.satisfied.length,
      );
      expect(example.checklist.unsatisfiedCount).toBe(
        computed.categories.checklist.details.unsatisfied.length,
      );
      expect(example.checklist.score).toBe(computed.categories.checklist.score);
      expect(example.checklist.effectiveWeight).toBe(computed.categories.checklist.effectiveWeight);
      expect(example.checklist.contribution).toBe(computed.categories.checklist.contribution);

      expect(example.hygiene.score).toBe(computed.categories.hygiene.score);
      expect(example.hygiene.effectiveWeight).toBe(computed.categories.hygiene.effectiveWeight);
      expect(example.hygiene.contribution).toBe(computed.categories.hygiene.contribution);

      expect(example.total).toBe(computed.total);
    }
  });
});
