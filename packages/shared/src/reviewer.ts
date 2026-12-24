import { z } from 'zod';

export const SUBMISSION_STATUS_VALUES = [
  'queued',
  'running',
  'completed',
  'failed',
  'timed_out',
  'error',
] as const;

export type SubmissionStatusDto = (typeof SUBMISSION_STATUS_VALUES)[number];

export const SUBMISSION_SORT_BY_VALUES = ['score_total', 'created_at'] as const;
export type SubmissionSortBy = (typeof SUBMISSION_SORT_BY_VALUES)[number];

export const SORT_ORDER_VALUES = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDER_VALUES)[number];

export const SubmissionListQuerySchema = z
  .object({
    challengeId: z.string().uuid().optional(),
    status: z.enum(SUBMISSION_STATUS_VALUES).optional(),
    minScore: z.coerce.number().finite().min(0).max(100).optional(),
    maxScore: z.coerce.number().finite().min(0).max(100).optional(),
    search: z.string().trim().min(1).max(100).optional(),
    github_username: z.string().trim().min(1).max(100).optional(),
    sortBy: z.enum(SUBMISSION_SORT_BY_VALUES).optional().default('created_at'),
    sortOrder: z.enum(SORT_ORDER_VALUES).optional().default('desc'),
    page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
    limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  })
  .strict()
  .refine((q) => q.minScore === undefined || q.maxScore === undefined || q.minScore <= q.maxScore, {
    message: 'minScore must be less than or equal to maxScore',
  });

export type SubmissionListQuery = z.input<typeof SubmissionListQuerySchema>;

export interface ChallengeSummaryDto {
  id: string;
  name: string;
  repo: string;
  runnerType?: string;
}

export interface ChallengeListResponse {
  items: ChallengeSummaryDto[];
}

export interface CandidateSummaryDto {
  id: string;
  githubUsername: string;
  displayName: string | null;
}

export interface GradingRunSummaryDto {
  id: string;
  status: SubmissionStatusDto;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  failureReason: string | null;
}

export interface SubmissionSummaryDto {
  id: string;
  challengeId: string;
  candidateId: string;
  prNumber: number;
  commitSha: string;
  status: SubmissionStatusDto;
  createdAt: string;
  challenge: ChallengeSummaryDto;
  candidate: CandidateSummaryDto;
  latestRun: GradingRunSummaryDto | null;
  scoreTotal: number | null;
  effectiveScore?: number | null;
  similarityFlagCount: number;
}

export interface SubmissionListResponse {
  items: SubmissionSummaryDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ScoreAdjustmentDto {
  id: string;
  delta: number;
  note: string;
  reviewerId: string;
  createdAt: string;
}

export interface RawLogDto {
  content: string | null;
  truncated: boolean;
  logReference: string | null;
}

export interface SubmissionResultDetailDto {
  id: string;
  runId: string;
  testsPassed: number;
  testsTotal: number;
  quality: unknown;
  scoreTotal: number;
  effectiveScore: number;
  scoreBreakdown: unknown;
  rawLog: RawLogDto;
  adjustments: ScoreAdjustmentDto[];
}

export interface SimilarityFlagDto {
  id: string;
  submissionAId: string;
  submissionBId: string;
  otherSubmissionId: string;
  otherCandidateUsername: string;
  otherPrNumber: number;
  similarity: number;
  details: unknown;
  reviewed: boolean;
}

export interface FailureExplanationDto {
  testId: string;
  explanation: string;
  file: string;
  line: number;
  practice: string;
}

export interface SubmissionDetailResponse {
  id: string;
  challengeId: string;
  candidateId: string;
  prNumber: number;
  commitSha: string;
  status: SubmissionStatusDto;
  createdAt: string;
  challenge: ChallengeSummaryDto;
  candidate: CandidateSummaryDto;
  gradingRuns: GradingRunSummaryDto[];
  latestResult: SubmissionResultDetailDto | null;
  similarityFlags: SimilarityFlagDto[];
  explanations?: FailureExplanationDto[];
}

export const SubmissionCompareQuerySchema = z
  .object({
    a: z.string().uuid(),
    b: z.string().uuid(),
  })
  .strict()
  .refine((q) => q.a !== q.b, { message: 'Submission IDs must be distinct' });

export type SubmissionCompareQuery = z.infer<typeof SubmissionCompareQuerySchema>;

export interface CategorySubScoreDto {
  status: 'measured' | 'not_measured';
  weight: number;
  effectiveWeight: number;
  score: number | null;
  contribution: number;
}

export interface ComparisonSideDto {
  submissionId: string;
  prNumber: number;
  commitSha: string;
  status: SubmissionStatusDto;
  createdAt: string;
  candidate: CandidateSummaryDto;
  latestResult: {
    id: string;
    runId: string;
    testsPassed: number;
    testsTotal: number;
    automatedScore: number;
    effectiveScore: number;
    categories: Record<string, CategorySubScoreDto> | null;
    scoreBreakdown: unknown;
  } | null;
}

export interface ComparisonSimilarityFlagDto {
  id: string;
  submissionAId: string;
  submissionBId: string;
  similarity: number;
  details: unknown;
  reviewed: boolean;
}

export interface SubmissionComparisonResponse {
  challenge: ChallengeSummaryDto;
  a: ComparisonSideDto;
  b: ComparisonSideDto;
  similarityFlag: ComparisonSimilarityFlagDto | null;
}

export interface RegradeSubmissionResponse {
  submissionId: string;
  runId: string;
  attempt: number;
  status: SubmissionStatusDto;
}

// Disallow C0 control characters (0x00..0x1F) and DEL (0x7F) except tab (0x09) and newline (0x0A).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function hasAtMostTwoDecimals(value: number): boolean {
  const scaled = value * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-9;
}

export const CreateSubmissionAdjustmentBodySchema = z
  .object({
    delta: z
      .number()
      .finite()
      .min(-20)
      .max(20)
      .refine((v) => v !== 0, { message: 'Delta must be non-zero' })
      .refine(hasAtMostTwoDecimals, { message: 'Delta must have at most 2 decimal places' }),
    note: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .refine((v) => !DISALLOWED_CONTROL_CHARS_REGEX.test(v), {
        message: 'Note contains disallowed control characters',
      }),
  })
  .strict();

export type CreateSubmissionAdjustmentRequest = z.input<
  typeof CreateSubmissionAdjustmentBodySchema
>;

export interface CreateSubmissionAdjustmentResponse {
  id: string;
  submissionId: string;
  resultId: string;
  delta: number;
  note: string;
  reviewerId: string;
  createdAt: string;
  automatedScore: number;
  effectiveScore: number;
}
