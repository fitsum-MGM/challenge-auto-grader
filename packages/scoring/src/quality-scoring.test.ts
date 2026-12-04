import type { Finding, HarnessReport } from '@grader/runners';
import type { QualityResult } from '@grader/shared';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING_CONFIG,
  scoreDocumentationCategory,
  scoreHygieneCategory,
  scoreQualityCategory,
  scoreResultSchema,
  scoreRun,
} from './index.js';

function makePerfectReport(): HarnessReport {
  return {
    schemaVersion: 1,
    harness: { name: 'node-crud', version: '1.0.0' },
    serverReady: true,
    port: 3000,
    tests: [
      {
        id: 't-1',
        name: 'Health check',
        requirement: 'REQ-1',
        level: 'required',
        status: 'passed',
        durationMs: 10,
      },
    ],
    durationMs: 25,
  };
}

function makeCleanQuality(): QualityResult {
  return {
    lint: { errorCount: 0, warningCount: 0, findings: [] },
    complexity: { maxComplexity: 0, averageComplexity: 0, highComplexityFiles: [] },
    hygiene: { hasNodeModules: false, hasEnvFile: false, potentialSecretsCount: 0, findings: [] },
    documentation: { hasReadme: true, hasSetupInstructions: true, findings: [] },
  };
}

describe('Quality, hygiene, and documentation category scoring', () => {
  it('computes 100 across all categories and full non-partial total on a clean repository', () => {
    const result = scoreRun(
      {
        report: makePerfectReport(),
        findings: [],
        quality: makeCleanQuality(),
      },
      DEFAULT_SCORING_CONFIG,
    );

    expect(scoreResultSchema.safeParse(result).success).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.unmeasured).toEqual([]);
    expect(result.total).toBe(100);
    expect(result.categories.quality.status).toBe('measured');
    expect(result.categories.quality.score).toBe(100);
    expect(result.categories.quality.effectiveWeight).toBe(20);
    expect(result.categories.hygiene.score).toBe(100);
    expect(result.categories.hygiene.effectiveWeight).toBe(10);
    expect(result.categories.documentation.status).toBe('measured');
    expect(result.categories.documentation.score).toBe(100);
    expect(result.categories.documentation.effectiveWeight).toBe(5);
  });

  it('deducts points deterministically for lint errors, warnings, and high-complexity files', () => {
    const quality = makeCleanQuality();
    quality.lint = { errorCount: 2, warningCount: 3, findings: ['err1', 'err2'] };
    quality.complexity = {
      maxComplexity: 14,
      averageComplexity: 14,
      highComplexityFiles: ['src/complex.js'],
    };

    const subScore = scoreQualityCategory(quality);
    // 100 - (2 * 10) - (3 * 2) - (1 * 10) = 100 - 20 - 6 - 10 = 64
    expect(subScore.score).toBe(64);
    expect(subScore.findings).toEqual([
      '2 lint error(s) (-20 pts)',
      '3 lint warning(s) (-6 pts)',
      '1 high-complexity file(s) (-10 pts)',
    ]);

    const runResult = scoreRun(
      {
        report: makePerfectReport(),
        findings: [],
        quality,
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.categories.quality.score).toBe(64);
    // 50 + 15 + 10 + 5 + (20 * 0.64 = 12.8) = 92.8
    expect(runResult.total).toBe(92.8);
  });

  it('penalizes committed node_modules, .env files, and potential secrets without double-counting node_modules', () => {
    const quality = makeCleanQuality();
    quality.hygiene = {
      hasNodeModules: true,
      hasEnvFile: true,
      potentialSecretsCount: 1,
      findings: ['Committed node_modules', 'Committed .env', 'Secret detected'],
    };
    const findings: Finding[] = [{ code: 'committed_node_modules', level: 'warning' }];

    const subScore = scoreHygieneCategory(findings, DEFAULT_SCORING_CONFIG, quality);
    // 100 - 30 (node_modules once) - 30 (.env) - 40 (1 secret) = 0
    expect(subScore.score).toBe(0);
    expect(subScore.findings).toEqual([
      'Committed node_modules directory detected (-30 pts)',
      'Committed .env file detected (-30 pts)',
      '1 potential secret(s) detected (-40 pts)',
    ]);

    const runResult = scoreRun(
      {
        report: makePerfectReport(),
        findings,
        quality,
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.categories.hygiene.score).toBe(0);
    // 50 + 20 + 15 + 0 + 5 = 90
    expect(runResult.total).toBe(90);
  });

  it('scores documentation for missing README, README without instructions, and full README', () => {
    const missing = makeCleanQuality();
    missing.documentation = { hasReadme: false, hasSetupInstructions: false, findings: [] };
    expect(scoreDocumentationCategory(missing)).toEqual({
      score: 0,
      findings: ['Missing README.md at repository root'],
    });

    const partialReadme = makeCleanQuality();
    partialReadme.documentation = { hasReadme: true, hasSetupInstructions: false, findings: [] };
    expect(scoreDocumentationCategory(partialReadme)).toEqual({
      score: 50,
      findings: ['README.md present (+50 pts)', 'README.md is missing setup or run instructions'],
    });

    expect(scoreDocumentationCategory(makeCleanQuality())).toEqual({
      score: 100,
      findings: ['README.md present with setup/run instructions (+100 pts)'],
    });
  });

  it('gracefully falls back when QualityResult is omitted', () => {
    expect(scoreQualityCategory(undefined)).toEqual({
      score: 0,
      findings: ['Quality analysis was not provided'],
    });
    expect(scoreDocumentationCategory(undefined)).toEqual({
      score: 0,
      findings: ['Documentation analysis was not provided'],
    });

    const runResult = scoreRun(
      { report: makePerfectReport(), findings: [] },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.partial).toBe(true);
    expect(runResult.unmeasured).toEqual(['quality', 'documentation']);
    expect(runResult.categories.quality.status).toBe('not_measured');
    expect(runResult.categories.documentation.status).toBe('not_measured');
  });
});
