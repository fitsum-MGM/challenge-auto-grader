export {
  FAILURE_REASONS,
  FAILURE_REASON_DESCRIPTIONS,
  describeFailureReason,
  isFailureReason,
  type FailureReason,
  type FailureReasonInfo,
} from './failure-taxonomy.js';
export {
  ConfigError,
  loadConfig,
  loadWorkerConfig,
  type Config,
  type WorkerConfig,
} from './config.js';
export {
  CategoryScoreSchema,
  QualityComplexityResultSchema,
  QualityDocumentationResultSchema,
  QualityHygieneResultSchema,
  QualityLintResultSchema,
  QualityResultSchema,
  type CategoryScore,
  type QualityComplexityResult,
  type QualityDocumentationResult,
  type QualityHygieneResult,
  type QualityLintResult,
  type QualityResult,
} from './quality.js';
export {
  CreateSubmissionAdjustmentBodySchema,
  SORT_ORDER_VALUES,
  SUBMISSION_SORT_BY_VALUES,
  SUBMISSION_STATUS_VALUES,
  SubmissionCompareQuerySchema,
  SubmissionListQuerySchema,
  type CandidateSummaryDto,
  type CategorySubScoreDto,
  type ChallengeListResponse,
  type ChallengeSummaryDto,
  type ComparisonSideDto,
  type ComparisonSimilarityFlagDto,
  type CreateSubmissionAdjustmentRequest,
  type CreateSubmissionAdjustmentResponse,
  type GradingRunSummaryDto,
  type RawLogDto,
  type RegradeSubmissionResponse,
  type ScoreAdjustmentDto,
  type SimilarityFlagDto,
  type SortOrder,
  type SubmissionCompareQuery,
  type SubmissionComparisonResponse,
  type SubmissionDetailResponse,
  type SubmissionListQuery,
  type SubmissionListResponse,
  type SubmissionResultDetailDto,
  type SubmissionSortBy,
  type SubmissionStatusDto,
  type SubmissionSummaryDto,
} from './reviewer.js';
export {
  ReviewSimilarityFlagBodySchema,
  SIMILARITY_REVIEW_FILTER_VALUES,
  SimilarityFlagListQuerySchema,
  type Fingerprint,
  type OverlappingFilePair,
  type ReviewSimilarityFlagRequest,
  type ReviewSimilarityFlagResponse,
  type SimilarityComparisonResult,
  type SimilarityDetails,
  type SimilarityFlagCandidateDto,
  type SimilarityFlagListItemDto,
  type SimilarityFlagListQuery,
  type SimilarityFlagListResponse,
  type SimilarityMatchSample,
  type SimilarityReviewFilter,
  type SubmissionFingerprintProfile,
} from './similarity.js';

import pino from 'pino';

/**
 * Creates a structured JSON logger bound to a service name.
 * @param level - Pino log level; defaults to 'info' if omitted.
 */
export function createLogger(name: string, level?: string): pino.Logger {
  return pino({
    level: level ?? 'info',
    // pino emits JSON by default; no transport needed.
    base: { service: name },
  });
}
