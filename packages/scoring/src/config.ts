import { z } from 'zod';

const HUNDREDTHS_SCALE = 100;
const TARGET_WEIGHT_SUM_HUNDREDTHS = 10_000;

function isAtMostTwoDecimals(value: number): boolean {
  if (!Number.isFinite(value)) {
    return false;
  }
  const scaled = value * HUNDREDTHS_SCALE;
  return Math.abs(scaled - Math.round(scaled)) < 1e-9;
}

function toHundredths(value: number): number {
  return Math.round(value * HUNDREDTHS_SCALE);
}

const WeightSchema = z
  .number()
  .finite()
  .min(0)
  .max(100)
  .refine(isAtMostTwoDecimals, { message: 'Weight must have at most 2 decimal places' });

export const ScoringWeightsSchema = z
  .object({
    functional: WeightSchema,
    quality: WeightSchema,
    checklist: WeightSchema,
    hygiene: WeightSchema,
    documentation: WeightSchema,
  })
  .strict()
  .superRefine((weights, ctx) => {
    const sumHundredths =
      toHundredths(weights.functional) +
      toHundredths(weights.quality) +
      toHundredths(weights.checklist) +
      toHundredths(weights.hygiene) +
      toHundredths(weights.documentation);

    if (sumHundredths !== TARGET_WEIGHT_SUM_HUNDREDTHS) {
      ctx.addIssue({
        code: 'custom',
        message: 'Weights must sum to 100',
      });
    }
  });

export type ScoringWeights = z.infer<typeof ScoringWeightsSchema>;

export const LevelPointsSchema = z
  .object({
    required: z.number().int().min(1).max(10),
    recommended: z.number().int().min(0).max(10),
  })
  .strict();

export type LevelPoints = z.infer<typeof LevelPointsSchema>;

export const ScoringPenaltiesSchema = z
  .object({
    committedNodeModules: z.number().int().min(0).max(100),
    extraDependencyEach: z.number().int().min(0).max(100),
    extraDependencyMax: z.number().int().min(0).max(100),
  })
  .strict();

export type ScoringPenalties = z.infer<typeof ScoringPenaltiesSchema>;

export const ScoringConfigSchema = z
  .object({
    version: z.literal(1),
    weights: ScoringWeightsSchema,
    levelPoints: LevelPointsSchema,
    penalties: ScoringPenaltiesSchema,
  })
  .strict();

export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;

export const DEFAULT_SCORING_CONFIG: ScoringConfig = ScoringConfigSchema.parse({
  version: 1,
  weights: {
    functional: 50,
    quality: 20,
    checklist: 15,
    hygiene: 10,
    documentation: 5,
  },
  levelPoints: {
    required: 2,
    recommended: 1,
  },
  penalties: {
    committedNodeModules: 30,
    extraDependencyEach: 15,
    extraDependencyMax: 45,
  },
});

export type ScoringConfigErrorCode = 'invalid_scoring_config';

/**
 * Thrown when a challenge scoring configuration fails validation.
 * Never includes the raw input or the path of the offending value.
 */
export class ScoringConfigError extends Error {
  readonly code: ScoringConfigErrorCode;

  constructor(
    code: ScoringConfigErrorCode = 'invalid_scoring_config',
    message = 'Invalid scoring configuration',
  ) {
    super(message);
    this.name = 'ScoringConfigError';
    this.code = code;
  }
}

/**
 * Resolve a challenge scoring configuration, falling back to defaults only when undefined.
 * A challenge without a scoring section uses the defaults.
 */
export function resolveScoringConfig(raw: unknown): ScoringConfig {
  if (raw === undefined) {
    return structuredClone(DEFAULT_SCORING_CONFIG);
  }

  const parsed = ScoringConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ScoringConfigError('invalid_scoring_config', 'Invalid scoring configuration');
  }

  return parsed.data;
}
