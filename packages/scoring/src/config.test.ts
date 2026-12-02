import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING_CONFIG,
  ScoringConfigError,
  ScoringConfigSchema,
  resolveScoringConfig,
} from './index.js';

describe('ScoringConfigSchema', () => {
  it('validates DEFAULT_SCORING_CONFIG', () => {
    const parsed = ScoringConfigSchema.safeParse(DEFAULT_SCORING_CONFIG);
    expect(parsed.success).toBe(true);
  });

  it('accepts decimal weights that sum to exactly 100 in hundredths', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 33.33,
        quality: 33.33,
        checklist: 33.34,
        hygiene: 0,
        documentation: 0,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects weights summing to 99.99', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 49.99,
        quality: 20,
        checklist: 15,
        hygiene: 10,
        documentation: 5,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects weights summing to 100.01', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 50.01,
        quality: 20,
        checklist: 15,
        hygiene: 10,
        documentation: 5,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects negative weights', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: -1,
        quality: 21,
        checklist: 15,
        hygiene: 10,
        documentation: 55,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects weights above 100', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 101,
        quality: 0,
        checklist: 0,
        hygiene: 0,
        documentation: 0,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects weights with more than 2 decimal places', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        functional: 50.005,
        quality: 19.995,
        checklist: 15,
        hygiene: 10,
        documentation: 5,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects levelPoints.required of 0', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      levelPoints: {
        required: 0,
        recommended: 1,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects unknown keys at top level and nested objects', () => {
    const topLevel = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      extra: 1,
    });
    expect(topLevel.success).toBe(false);

    const nestedWeights = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        ...DEFAULT_SCORING_CONFIG.weights,
        bonus: 0,
      },
    });
    expect(nestedWeights.success).toBe(false);
  });

  it('rejects a string weight', () => {
    const parsed = ScoringConfigSchema.safeParse({
      ...DEFAULT_SCORING_CONFIG,
      weights: {
        ...DEFAULT_SCORING_CONFIG.weights,
        functional: '50',
      },
    });
    expect(parsed.success).toBe(false);
  });
});

describe('resolveScoringConfig', () => {
  it('returns defaults when raw is undefined', () => {
    const resolved = resolveScoringConfig(undefined);
    expect(resolved).toEqual(DEFAULT_SCORING_CONFIG);
  });

  it('throws ScoringConfigError when raw is null', () => {
    expect(() => resolveScoringConfig(null)).toThrowError(ScoringConfigError);
    try {
      resolveScoringConfig(null);
    } catch (err) {
      expect(err).toBeInstanceOf(ScoringConfigError);
      expect((err as ScoringConfigError).code).toBe('invalid_scoring_config');
    }
  });

  it('throws ScoringConfigError when raw is an empty object', () => {
    expect(() => resolveScoringConfig({})).toThrowError(ScoringConfigError);
  });

  it('throws ScoringConfigError when raw is a partially filled object', () => {
    expect(() =>
      resolveScoringConfig({
        version: 1,
        weights: DEFAULT_SCORING_CONFIG.weights,
      }),
    ).toThrowError(ScoringConfigError);
  });

  it('never leaks any part of the input in ScoringConfigError', () => {
    const canary = 'CANARY_SECRET_TOKEN_987654';
    const invalidInput = {
      version: 1,
      weights: {
        functional: canary,
        quality: 20,
        checklist: 15,
        hygiene: 10,
        documentation: 5,
      },
      [canary]: true,
    };

    let caught: unknown;
    try {
      resolveScoringConfig(invalidInput);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ScoringConfigError);
    const err = caught as ScoringConfigError;
    expect(err.code).toBe('invalid_scoring_config');
    expect(err.message).not.toContain(canary);
    expect(err.stack ?? '').not.toContain(canary);
    expect(JSON.stringify(err)).not.toContain(canary);
  });
});
