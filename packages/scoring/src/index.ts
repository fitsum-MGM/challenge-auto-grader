export {
  DEFAULT_SCORING_CONFIG,
  LevelPointsSchema,
  ScoringConfigError,
  ScoringConfigSchema,
  ScoringPenaltiesSchema,
  ScoringWeightsSchema,
  resolveScoringConfig,
  type LevelPoints,
  type ScoringConfig,
  type ScoringConfigErrorCode,
  type ScoringPenalties,
  type ScoringWeights,
} from './config.js';
export {
  classifyRunnerResult,
  type RunnerClassification,
  type UnscorableReason,
} from './classify.js';
export {
  effectiveScore,
  roundHalfUp,
  scoreDocumentationCategory,
  scoreHygieneCategory,
  scoreQualityCategory,
  scoreResultSchema,
  scoreRun,
  type FunctionalTestEntry,
  type ScoreResult,
  type ScoreRunInput,
} from './score.js';
