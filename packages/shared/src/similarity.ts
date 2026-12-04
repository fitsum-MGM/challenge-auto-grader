import { z } from 'zod';

export interface Fingerprint {
  hash: string;
  file: string;
  line: number;
}

export interface SubmissionFingerprintProfile {
  k: number;
  windowSize: number;
  fileCount: number;
  tokenCount: number;
  fingerprints: Fingerprint[];
}

export interface OverlappingFilePair {
  fileA: string;
  fileB: string;
  matchedFingerprints: number;
}

export interface SimilarityMatchSample {
  hash: string;
  fileA: string;
  lineA: number;
  fileB: string;
  lineB: number;
}

export interface SimilarityDetails {
  k: number;
  windowSize: number;
  matchedFingerprints: number;
  uniqueHashesA: number;
  uniqueHashesB: number;
  jaccardSimilarity: number;
  containmentA: number;
  containmentB: number;
  overlappingFilePairs: OverlappingFilePair[];
  sampleMatches: SimilarityMatchSample[];
}

export interface SimilarityComparisonResult {
  similarity: number;
  jaccardSimilarity: number;
  containmentA: number;
  containmentB: number;
  matchedFingerprints: number;
  details: SimilarityDetails;
}

export const SIMILARITY_REVIEW_FILTER_VALUES = ['all', 'true', 'false'] as const;
export type SimilarityReviewFilter = (typeof SIMILARITY_REVIEW_FILTER_VALUES)[number];

export const SimilarityFlagListQuerySchema = z
  .object({
    challengeId: z.string().uuid().optional(),
    reviewed: z.enum(SIMILARITY_REVIEW_FILTER_VALUES).optional().default('all'),
  })
  .strict();

export type SimilarityFlagListQuery = z.input<typeof SimilarityFlagListQuerySchema>;

export interface SimilarityFlagCandidateDto {
  id: string;
  githubUsername: string;
  prNumber: number;
}

export interface SimilarityFlagListItemDto {
  id: string;
  challengeId: string;
  challengeName: string;
  submissionAId: string;
  submissionBId: string;
  candidateA: SimilarityFlagCandidateDto;
  candidateB: SimilarityFlagCandidateDto;
  similarity: number;
  details: unknown;
  reviewed: boolean;
}

export interface SimilarityFlagListResponse {
  items: SimilarityFlagListItemDto[];
  unreviewedCount: number;
}

// Disallow C0 control characters (0x00..0x1F) and DEL (0x7F) except tab (0x09) and newline (0x0A).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

export const ReviewSimilarityFlagBodySchema = z
  .object({
    reviewed: z.boolean().optional().default(true),
    note: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .refine((v) => !DISALLOWED_CONTROL_CHARS_REGEX.test(v), {
        message: 'Note contains disallowed control characters',
      })
      .optional(),
  })
  .strict();

export type ReviewSimilarityFlagRequest = z.input<typeof ReviewSimilarityFlagBodySchema>;

export interface ReviewSimilarityFlagResponse {
  id: string;
  reviewed: boolean;
  details: unknown;
}
