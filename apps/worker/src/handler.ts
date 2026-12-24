import type { FailedCheck, SourceFile } from './failure-explanation.js';
import type {
  Finding,
  QualityComplexityResult,
  QualityDocumentationResult,
  QualityHygieneResult,
  QualityLintResult,
  RunnerServerStatus,
} from '@grader/runners';
import type { ScoreResult } from '@grader/scoring';
import type { SubmissionFingerprintProfile } from '@grader/shared';

export type SubmissionOutcome = 'completed' | 'failed' | 'timed_out' | 'error';

export interface HandlerScoredData {
  result: ScoreResult;
  fingerprints?: SubmissionFingerprintProfile;
  /** In memory only: input for the advisory explainer. */
  explain?: { checks: FailedCheck[]; files: SourceFile[] };
  quality: {
    lint?: QualityLintResult;
    complexity?: QualityComplexityResult;
    hygiene?: QualityHygieneResult;
    documentation?: QualityDocumentationResult;
    findings: Finding[];
    server: RunnerServerStatus | null;
    attempts: number;
    selectedAttempt: number;
  };
}

export interface HandlerResult {
  outcome: SubmissionOutcome;
  failureReason?: string;
  scored?: HandlerScoredData;
}

export type SubmissionHandler = (input: {
  submissionId: string;
  runId: string;
  signal: AbortSignal;
}) => Promise<HandlerResult>;

/**
 * Thrown by a SubmissionHandler to signal a retryable transient failure.
 * Any other thrown error is treated as permanent.
 */
export class TransientHandlerError extends Error {
  constructor(message = 'Transient handler error') {
    super(message);
    this.name = 'TransientHandlerError';
  }
}
