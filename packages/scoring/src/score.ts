import {
  FindingCodeSchema,
  TestLevelSchema,
  TestStatusSchema,
  type Finding,
  type FindingCode,
  type HarnessReport,
  type TestLevel,
  type TestStatus,
} from '@grader/runners';
import type { CategoryScore, QualityResult } from '@grader/shared';
import { z } from 'zod';
import type { ScoringConfig } from './config.js';

const HUNDREDTHS_SCALE = 100;
const TEST_ID_REGEX = /^[a-z0-9-]{1,64}$/;
const REQUIREMENT_REF_REGEX = /^[A-Z0-9.-]{1,32}$/;
const FINDING_ITEM_REGEX = /^[@a-z0-9._/~-]{1,214}$/;
const MAX_FINDING_ITEMS = 5;

/**
 * Round (numerator / denominator) half-up to `decimals` decimal places using integer arithmetic only.
 */
export function roundHalfUp(numerator: number, denominator: number, decimals: number): number {
  if (
    !Number.isInteger(numerator) ||
    !Number.isInteger(denominator) ||
    !Number.isInteger(decimals)
  ) {
    throw new RangeError('roundHalfUp arguments must be integers');
  }
  if (numerator < 0) {
    throw new RangeError('Numerator must be non-negative');
  }
  if (denominator <= 0) {
    throw new RangeError('Denominator must be positive');
  }
  if (decimals < 0 || decimals > 10) {
    throw new RangeError('Decimals must be between 0 and 10');
  }

  const scale = 10n ** BigInt(decimals);
  const scaledNumerator = BigInt(numerator) * scale;
  const denom = BigInt(denominator);
  let quotient = scaledNumerator / denom;
  const remainder = scaledNumerator % denom;

  if (remainder * 2n >= denom) {
    quotient += 1n;
  }

  return Number(quotient) / 10 ** decimals;
}

function roundHalfUpBigInt(numerator: bigint, denominator: bigint): bigint {
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n >= denominator) {
    quotient += 1n;
  }
  return quotient;
}

function toHundredthsBigInt(value: number): bigint {
  return BigInt(Math.round(value * HUNDREDTHS_SCALE));
}

function fromHundredthsBigInt(value: bigint): number {
  return Number(value) / HUNDREDTHS_SCALE;
}

function clampHundredths(value: bigint, min: bigint, max: bigint): bigint {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Compute clamp(automated + sum(deltas), 0, 100) in integer hundredths.
 */
export function effectiveScore(automated: number, deltas: readonly number[]): number {
  if (!Number.isFinite(automated)) {
    throw new RangeError('automated score must be a finite number');
  }

  let totalH = toHundredthsBigInt(automated);
  for (const delta of deltas) {
    if (!Number.isFinite(delta)) {
      throw new RangeError('delta must be a finite number');
    }
    totalH += toHundredthsBigInt(delta);
  }

  return fromHundredthsBigInt(clampHundredths(totalH, 0n, 10_000n));
}

const CategoryStatusSchema = z.enum(['measured', 'not_measured']);

const FunctionalTestEntrySchema = z
  .object({
    id: z.string().regex(TEST_ID_REGEX),
    level: TestLevelSchema,
    status: TestStatusSchema,
    points: z.number().int().min(0),
    earned: z.number().int().min(0),
  })
  .strict();

export type FunctionalTestEntry = z.infer<typeof FunctionalTestEntrySchema>;

const FunctionalDetailsSchema = z
  .object({
    earnedPoints: z.number().int().min(0),
    possiblePoints: z.number().int().min(0),
    tests: z.array(FunctionalTestEntrySchema),
  })
  .strict();

const ChecklistDetailsSchema = z
  .object({
    satisfied: z.array(z.string().regex(REQUIREMENT_REF_REGEX)),
    unsatisfied: z.array(z.string().regex(REQUIREMENT_REF_REGEX)),
  })
  .strict();

const HygienePenaltyEntrySchema = z
  .object({
    code: FindingCodeSchema,
    points: z.number().int().min(0),
    items: z.array(z.string().regex(FINDING_ITEM_REGEX)).max(MAX_FINDING_ITEMS).optional(),
  })
  .strict();

const HygieneDetailsSchema = z
  .object({
    penaltiesApplied: z.array(HygienePenaltyEntrySchema),
    findings: z.array(z.string()).optional(),
  })
  .strict();

const EmptyDetailsSchema = z.object({}).strict();

const QualityDetailsSchema = z
  .object({
    errorCount: z.number().int().min(0),
    warningCount: z.number().int().min(0),
    maxComplexity: z.number().min(0),
    averageComplexity: z.number().min(0),
    highComplexityFiles: z.array(z.string()),
    findings: z.array(z.string()),
  })
  .strict();

const DocumentationDetailsSchema = z
  .object({
    hasReadme: z.boolean(),
    hasSetupInstructions: z.boolean(),
    findings: z.array(z.string()),
  })
  .strict();

function makeCategorySchema<TNotes extends z.ZodTypeAny, TDetails extends z.ZodTypeAny>(
  notesSchema: TNotes,
  detailsSchema: TDetails,
) {
  return z
    .object({
      status: CategoryStatusSchema,
      weight: z.number().min(0).max(100),
      effectiveWeight: z.number().min(0).max(100),
      score: z.number().min(0).max(100).nullable(),
      contribution: z.number().min(0).max(100),
      notes: notesSchema,
      details: detailsSchema,
    })
    .strict();
}

export const scoreResultSchema = z
  .object({
    scoringVersion: z.literal(1),
    total: z.number().min(0).max(100),
    partial: z.boolean(),
    unmeasured: z.array(z.enum(['quality', 'documentation'])),
    notes: z.array(z.enum(['no_measured_weight'])),
    tests: z
      .object({
        passed: z.number().int().min(0),
        total: z.number().int().min(0),
      })
      .strict(),
    categories: z
      .object({
        functional: makeCategorySchema(z.array(z.enum(['no_tests'])), FunctionalDetailsSchema),
        checklist: makeCategorySchema(z.array(z.enum(['no_requirements'])), ChecklistDetailsSchema),
        hygiene: makeCategorySchema(z.array(FindingCodeSchema), HygieneDetailsSchema),
        quality: makeCategorySchema(
          z.array(z.enum(['not_measured_yet'])),
          z.union([EmptyDetailsSchema, QualityDetailsSchema]),
        ),
        documentation: makeCategorySchema(
          z.array(z.enum(['not_measured_yet'])),
          z.union([EmptyDetailsSchema, DocumentationDetailsSchema]),
        ),
      })
      .strict(),
  })
  .strict();

export type ScoreResult = z.infer<typeof scoreResultSchema>;

export interface ScoreRunInput {
  report: HarnessReport | null;
  findings: readonly Finding[];
  quality?: QualityResult;
}

interface FunctionalComputed {
  scoreHundredths: bigint;
  notes: Array<'no_tests'>;
  earnedPoints: number;
  possiblePoints: number;
  passedCount: number;
  totalCount: number;
  tests: FunctionalTestEntry[];
}

function computeFunctional(
  report: HarnessReport | null,
  config: ScoringConfig,
): FunctionalComputed {
  if (report === null || report.tests.length === 0) {
    return {
      scoreHundredths: 0n,
      notes: ['no_tests'],
      earnedPoints: 0,
      possiblePoints: 0,
      passedCount: 0,
      totalCount: 0,
      tests: [],
    };
  }

  let earnedPoints = 0;
  let possiblePoints = 0;
  let passedCount = 0;
  const tests: FunctionalTestEntry[] = [];

  for (const test of report.tests) {
    const level: TestLevel = test.level;
    const status: TestStatus = test.status;
    const points = config.levelPoints[level];
    const earned = status === 'passed' ? points : 0;

    possiblePoints += points;
    earnedPoints += earned;
    if (status === 'passed') {
      passedCount += 1;
    }

    if (TEST_ID_REGEX.test(test.id)) {
      tests.push({
        id: test.id,
        level,
        status,
        points,
        earned,
      });
    }
  }

  tests.sort((a, b) => a.id.localeCompare(b.id));

  if (possiblePoints === 0) {
    return {
      scoreHundredths: 0n,
      notes: ['no_tests'],
      earnedPoints,
      possiblePoints,
      passedCount,
      totalCount: report.tests.length,
      tests,
    };
  }

  const scoreHundredths = roundHalfUpBigInt(BigInt(earnedPoints) * 10_000n, BigInt(possiblePoints));

  return {
    scoreHundredths,
    notes: [],
    earnedPoints,
    possiblePoints,
    passedCount,
    totalCount: report.tests.length,
    tests,
  };
}

interface ChecklistComputed {
  scoreHundredths: bigint;
  notes: Array<'no_requirements'>;
  satisfied: string[];
  unsatisfied: string[];
}

function computeChecklist(report: HarnessReport | null): ChecklistComputed {
  if (report === null || report.tests.length === 0) {
    return {
      scoreHundredths: 0n,
      notes: ['no_requirements'],
      satisfied: [],
      unsatisfied: [],
    };
  }

  const byRequirement = new Map<string, { requiredTotal: number; requiredPassed: number }>();

  for (const test of report.tests) {
    if (!REQUIREMENT_REF_REGEX.test(test.requirement)) {
      continue;
    }
    if (test.level !== 'required') {
      continue;
    }

    const entry = byRequirement.get(test.requirement) ?? {
      requiredTotal: 0,
      requiredPassed: 0,
    };
    entry.requiredTotal += 1;
    if (test.status === 'passed') {
      entry.requiredPassed += 1;
    }
    byRequirement.set(test.requirement, entry);
  }

  if (byRequirement.size === 0) {
    return {
      scoreHundredths: 0n,
      notes: ['no_requirements'],
      satisfied: [],
      unsatisfied: [],
    };
  }

  const satisfied: string[] = [];
  const unsatisfied: string[] = [];

  for (const [ref, counts] of byRequirement.entries()) {
    if (counts.requiredTotal > 0 && counts.requiredPassed === counts.requiredTotal) {
      satisfied.push(ref);
    } else {
      unsatisfied.push(ref);
    }
  }

  satisfied.sort((a, b) => a.localeCompare(b));
  unsatisfied.sort((a, b) => a.localeCompare(b));

  const scoreHundredths = roundHalfUpBigInt(
    BigInt(satisfied.length) * 10_000n,
    BigInt(byRequirement.size),
  );

  return {
    scoreHundredths,
    notes: [],
    satisfied,
    unsatisfied,
  };
}

const LINT_ERROR_PENALTY = 10;
const LINT_WARNING_PENALTY = 2;
const HIGH_COMPLEXITY_FILE_PENALTY = 10;
const COMMITTED_ENV_PENALTY = 30;
const POTENTIAL_SECRET_PENALTY = 40;

/**
 * Compute a 0-100 code quality sub-score and explainable findings from static analysis.
 * Falls back to score 0 with an explanatory finding if QualityResult is omitted.
 */
export function scoreQualityCategory(quality?: QualityResult): CategoryScore {
  if (quality === undefined) {
    return {
      score: 0,
      findings: ['Quality analysis was not provided'],
    };
  }

  const findings: string[] = [];
  let score = 100;

  if (quality.lint.errorCount > 0) {
    const penalty = quality.lint.errorCount * LINT_ERROR_PENALTY;
    score -= penalty;
    findings.push(`${quality.lint.errorCount} lint error(s) (-${penalty} pts)`);
  }

  if (quality.lint.warningCount > 0) {
    const penalty = quality.lint.warningCount * LINT_WARNING_PENALTY;
    score -= penalty;
    findings.push(`${quality.lint.warningCount} lint warning(s) (-${penalty} pts)`);
  }

  if (quality.complexity.highComplexityFiles.length > 0) {
    const penalty = quality.complexity.highComplexityFiles.length * HIGH_COMPLEXITY_FILE_PENALTY;
    score -= penalty;
    findings.push(
      `${quality.complexity.highComplexityFiles.length} high-complexity file(s) (-${penalty} pts)`,
    );
  }

  if (findings.length === 0) {
    findings.push('No lint or complexity issues detected');
  }

  return {
    score: Math.max(0, score),
    findings,
  };
}

/**
 * Compute a 0-100 documentation sub-score and explainable findings from static analysis.
 * Falls back to score 0 with an explanatory finding if QualityResult is omitted.
 */
export function scoreDocumentationCategory(quality?: QualityResult): CategoryScore {
  if (quality === undefined) {
    return {
      score: 0,
      findings: ['Documentation analysis was not provided'],
    };
  }

  if (!quality.documentation.hasReadme) {
    return {
      score: 0,
      findings: ['Missing README.md at repository root'],
    };
  }

  if (!quality.documentation.hasSetupInstructions) {
    return {
      score: 50,
      findings: [
        'README.md present (+50 pts)',
        'README.md is missing setup or run instructions',
      ],
    };
  }

  return {
    score: 100,
    findings: ['README.md present with setup/run instructions (+100 pts)'],
  };
}

interface HygieneComputed {
  scoreHundredths: bigint;
  notes: FindingCode[];
  penaltiesApplied: Array<{
    code: FindingCode;
    points: number;
    items?: string[];
  }>;
  findings: string[];
}

function sanitizeItems(rawItems: readonly string[] | undefined): string[] | undefined {
  if (rawItems === undefined) {
    return undefined;
  }
  const safe: string[] = [];
  for (const item of rawItems) {
    if (typeof item === 'string' && FINDING_ITEM_REGEX.test(item)) {
      safe.push(item);
      if (safe.length >= MAX_FINDING_ITEMS) {
        break;
      }
    }
  }
  return safe.sort((a, b) => a.localeCompare(b));
}

function computeHygiene(
  findings: readonly Finding[],
  config: ScoringConfig,
  quality?: QualityResult,
): HygieneComputed {
  let score = 100;
  const noteSet = new Set<FindingCode>();
  const penaltiesApplied: Array<{
    code: FindingCode;
    points: number;
    items?: string[];
  }> = [];
  const explanationFindings: string[] = [];

  const sortedFindings = [...findings].sort((a, b) => a.code.localeCompare(b.code));
  let hasCommittedNodeModulesFinding = false;

  for (const finding of sortedFindings) {
    noteSet.add(finding.code);
    const safeItems = sanitizeItems(finding.items);

    if (finding.code === 'committed_node_modules') {
      hasCommittedNodeModulesFinding = true;
      const points = config.penalties.committedNodeModules;
      score -= points;
      penaltiesApplied.push({
        code: finding.code,
        points,
        ...(safeItems !== undefined ? { items: safeItems } : {}),
      });
      explanationFindings.push(`Committed node_modules directory detected (-${points} pts)`);
    } else if (finding.code === 'extra_dependency') {
      const itemCount = Math.max(1, safeItems?.length ?? 0);
      const points = Math.min(
        config.penalties.extraDependencyEach * itemCount,
        config.penalties.extraDependencyMax,
      );
      score -= points;
      penaltiesApplied.push({
        code: finding.code,
        points,
        ...(safeItems !== undefined ? { items: safeItems } : {}),
      });
      explanationFindings.push(
        `${itemCount} extra dependenc${itemCount === 1 ? 'y' : 'ies'} detected (-${points} pts)`,
      );
    }
  }

  if (quality !== undefined) {
    if (quality.hygiene.hasNodeModules && !hasCommittedNodeModulesFinding) {
      const points = config.penalties.committedNodeModules;
      score -= points;
      explanationFindings.push(`Committed node_modules directory detected (-${points} pts)`);
    }
    if (quality.hygiene.hasEnvFile) {
      score -= COMMITTED_ENV_PENALTY;
      explanationFindings.push(`Committed .env file detected (-${COMMITTED_ENV_PENALTY} pts)`);
    }
    if (quality.hygiene.potentialSecretsCount > 0) {
      const secretPenalty = Math.min(
        100,
        quality.hygiene.potentialSecretsCount * POTENTIAL_SECRET_PENALTY,
      );
      score -= secretPenalty;
      explanationFindings.push(
        `${quality.hygiene.potentialSecretsCount} potential secret(s) detected (-${secretPenalty} pts)`,
      );
    }
  }

  if (explanationFindings.length === 0) {
    explanationFindings.push('No repository hygiene issues detected');
  }

  const clampedScore = Math.max(0, score);
  return {
    scoreHundredths: BigInt(clampedScore) * 100n,
    notes: [...noteSet].sort((a, b) => a.localeCompare(b)),
    penaltiesApplied,
    findings: explanationFindings,
  };
}

/**
 * Compute a 0-100 repository hygiene sub-score and explainable findings.
 */
export function scoreHygieneCategory(
  findings: readonly Finding[],
  config: ScoringConfig,
  quality?: QualityResult,
): CategoryScore {
  const computed = computeHygiene(findings, config, quality);
  return {
    score: fromHundredthsBigInt(computed.scoreHundredths),
    findings: computed.findings,
  };
}

/**
 * Compute an explainable, deterministic score breakdown from a runner report and findings.
 */
export function scoreRun(input: ScoreRunInput, config: ScoringConfig): ScoreResult {
  const functional = computeFunctional(input.report, config);
  const checklist = computeChecklist(input.report);
  const hygiene = computeHygiene(input.findings, config, input.quality);
  const hasQuality = input.quality !== undefined;
  const qualityComputed = hasQuality ? scoreQualityCategory(input.quality) : null;
  const docComputed = hasQuality ? scoreDocumentationCategory(input.quality) : null;
  const qualityScoreH = qualityComputed !== null ? BigInt(qualityComputed.score) * 100n : 0n;
  const docScoreH = docComputed !== null ? BigInt(docComputed.score) * 100n : 0n;

  const wFunctionalH = toHundredthsBigInt(config.weights.functional);
  const wChecklistH = toHundredthsBigInt(config.weights.checklist);
  const wHygieneH = toHundredthsBigInt(config.weights.hygiene);
  const wQualityH = toHundredthsBigInt(config.weights.quality);
  const wDocumentationH = toHundredthsBigInt(config.weights.documentation);

  const measuredWeightSumH =
    wFunctionalH +
    wChecklistH +
    wHygieneH +
    (hasQuality ? wQualityH + wDocumentationH : 0n);

  const unmeasured: Array<'quality' | 'documentation'> = [];
  if (!hasQuality) {
    if (wQualityH > 0n) {
      unmeasured.push('quality');
    }
    if (wDocumentationH > 0n) {
      unmeasured.push('documentation');
    }
  }

  const partial = unmeasured.length > 0;
  const topNotes: Array<'no_measured_weight'> = [];

  let effFunctionalH = 0n;
  let effChecklistH = 0n;
  let effHygieneH = 0n;
  let effQualityH = 0n;
  let effDocumentationH = 0n;

  let contribFunctionalH = 0n;
  let contribChecklistH = 0n;
  let contribHygieneH = 0n;
  let contribQualityH = 0n;
  let contribDocumentationH = 0n;

  let totalH = 0n;

  if (measuredWeightSumH === 0n) {
    topNotes.push('no_measured_weight');
  } else {
    effFunctionalH = roundHalfUpBigInt(wFunctionalH * 10_000n, measuredWeightSumH);
    effChecklistH = roundHalfUpBigInt(wChecklistH * 10_000n, measuredWeightSumH);
    effHygieneH = roundHalfUpBigInt(wHygieneH * 10_000n, measuredWeightSumH);

    contribFunctionalH = roundHalfUpBigInt(
      wFunctionalH * functional.scoreHundredths,
      measuredWeightSumH,
    );
    contribChecklistH = roundHalfUpBigInt(
      wChecklistH * checklist.scoreHundredths,
      measuredWeightSumH,
    );
    contribHygieneH = roundHalfUpBigInt(wHygieneH * hygiene.scoreHundredths, measuredWeightSumH);

    let weightedSum =
      wFunctionalH * functional.scoreHundredths +
      wChecklistH * checklist.scoreHundredths +
      wHygieneH * hygiene.scoreHundredths;

    if (hasQuality) {
      effQualityH = roundHalfUpBigInt(wQualityH * 10_000n, measuredWeightSumH);
      effDocumentationH = roundHalfUpBigInt(wDocumentationH * 10_000n, measuredWeightSumH);
      contribQualityH = roundHalfUpBigInt(wQualityH * qualityScoreH, measuredWeightSumH);
      contribDocumentationH = roundHalfUpBigInt(wDocumentationH * docScoreH, measuredWeightSumH);
      weightedSum += wQualityH * qualityScoreH + wDocumentationH * docScoreH;
    }

    totalH = clampHundredths(roundHalfUpBigInt(weightedSum, measuredWeightSumH), 0n, 10_000n);
  }

  const result: ScoreResult = {
    scoringVersion: 1,
    total: fromHundredthsBigInt(totalH),
    partial,
    unmeasured,
    notes: topNotes,
    tests: {
      passed: functional.passedCount,
      total: functional.totalCount,
    },
    categories: {
      functional: {
        status: 'measured',
        weight: config.weights.functional,
        effectiveWeight: fromHundredthsBigInt(effFunctionalH),
        score: fromHundredthsBigInt(functional.scoreHundredths),
        contribution: fromHundredthsBigInt(contribFunctionalH),
        notes: functional.notes,
        details: {
          earnedPoints: functional.earnedPoints,
          possiblePoints: functional.possiblePoints,
          tests: functional.tests,
        },
      },
      checklist: {
        status: 'measured',
        weight: config.weights.checklist,
        effectiveWeight: fromHundredthsBigInt(effChecklistH),
        score: fromHundredthsBigInt(checklist.scoreHundredths),
        contribution: fromHundredthsBigInt(contribChecklistH),
        notes: checklist.notes,
        details: {
          satisfied: checklist.satisfied,
          unsatisfied: checklist.unsatisfied,
        },
      },
      hygiene: {
        status: 'measured',
        weight: config.weights.hygiene,
        effectiveWeight: fromHundredthsBigInt(effHygieneH),
        score: fromHundredthsBigInt(hygiene.scoreHundredths),
        contribution: fromHundredthsBigInt(contribHygieneH),
        notes: hygiene.notes,
        details: {
          penaltiesApplied: hygiene.penaltiesApplied,
          ...(hasQuality ? { findings: hygiene.findings } : {}),
        },
      },
      quality:
        input.quality !== undefined && qualityComputed !== null
          ? {
              status: 'measured',
              weight: config.weights.quality,
              effectiveWeight: fromHundredthsBigInt(effQualityH),
              score: qualityComputed.score,
              contribution: fromHundredthsBigInt(contribQualityH),
              notes: [],
              details: {
                errorCount: input.quality.lint.errorCount,
                warningCount: input.quality.lint.warningCount,
                maxComplexity: input.quality.complexity.maxComplexity,
                averageComplexity: input.quality.complexity.averageComplexity,
                highComplexityFiles: input.quality.complexity.highComplexityFiles,
                findings: qualityComputed.findings,
              },
            }
          : {
              status: 'not_measured',
              weight: config.weights.quality,
              effectiveWeight: 0,
              score: null,
              contribution: 0,
              notes: ['not_measured_yet'],
              details: {},
            },
      documentation:
        input.quality !== undefined && docComputed !== null
          ? {
              status: 'measured',
              weight: config.weights.documentation,
              effectiveWeight: fromHundredthsBigInt(effDocumentationH),
              score: docComputed.score,
              contribution: fromHundredthsBigInt(contribDocumentationH),
              notes: [],
              details: {
                hasReadme: input.quality.documentation.hasReadme,
                hasSetupInstructions: input.quality.documentation.hasSetupInstructions,
                findings: docComputed.findings,
              },
            }
          : {
              status: 'not_measured',
              weight: config.weights.documentation,
              effectiveWeight: 0,
              score: null,
              contribution: 0,
              notes: ['not_measured_yet'],
              details: {},
            },
    },
  };

  return scoreResultSchema.parse(result);
}
