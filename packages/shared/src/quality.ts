import { z } from 'zod';

export const QualityLintResultSchema = z
  .object({
    errorCount: z.number().int().min(0),
    warningCount: z.number().int().min(0),
    findings: z.array(z.string()),
  })
  .strict();

export type QualityLintResult = z.infer<typeof QualityLintResultSchema>;

export const QualityComplexityResultSchema = z
  .object({
    maxComplexity: z.number().min(0),
    averageComplexity: z.number().min(0),
    highComplexityFiles: z.array(z.string()),
  })
  .strict();

export type QualityComplexityResult = z.infer<typeof QualityComplexityResultSchema>;

export const QualityHygieneResultSchema = z
  .object({
    hasNodeModules: z.boolean(),
    hasEnvFile: z.boolean(),
    potentialSecretsCount: z.number().int().min(0),
    findings: z.array(z.string()),
  })
  .strict();

export type QualityHygieneResult = z.infer<typeof QualityHygieneResultSchema>;

export const QualityDocumentationResultSchema = z
  .object({
    hasReadme: z.boolean(),
    hasSetupInstructions: z.boolean(),
    findings: z.array(z.string()),
  })
  .strict();

export type QualityDocumentationResult = z.infer<typeof QualityDocumentationResultSchema>;

export const QualityResultSchema = z
  .object({
    lint: QualityLintResultSchema,
    complexity: QualityComplexityResultSchema,
    hygiene: QualityHygieneResultSchema,
    documentation: QualityDocumentationResultSchema,
  })
  .strict();

export type QualityResult = z.infer<typeof QualityResultSchema>;

export const CategoryScoreSchema = z
  .object({
    score: z.number().min(0).max(100),
    findings: z.array(z.string()),
  })
  .strict();

export type CategoryScore = z.infer<typeof CategoryScoreSchema>;
