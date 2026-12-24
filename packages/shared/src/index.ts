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
  type FailureExplanationDto,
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

const SENSITIVE_KEY_REGEX = /(?:token|secret|password|authorization)/i;
const REDACTED_VALUE = '[REDACTED]';

function redactSensitiveKeys(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (value instanceof Date || value instanceof RegExp) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveKeys(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY_REGEX.test(key) ? REDACTED_VALUE : redactSensitiveKeys(val, seen);
  }
  return out;
}

/**
 * Creates a structured JSON logger bound to a service name with automatic secret redaction.
 * @param level - Pino log level; defaults to 'info' if omitted.
 */
export function createLogger(
  name: string,
  level?: string,
  destination?: pino.DestinationStream,
): pino.Logger {
  const options: pino.LoggerOptions = {
    level: level ?? 'info',
    // pino emits JSON by default; no transport needed.
    base: { service: name },
    redact: {
      paths: [
        'token',
        '*.token',
        'secret',
        '*.secret',
        'password',
        '*.password',
        'passwordHash',
        '*.passwordHash',
        'authorization',
        '*.authorization',
        'headers.authorization',
        '*.headers.authorization',
      ],
      censor: REDACTED_VALUE,
    },
    formatters: {
      log(obj) {
        return redactSensitiveKeys(obj) as Record<string, unknown>;
      },
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
