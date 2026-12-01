export type SubmissionOutcome = 'completed' | 'failed' | 'timed_out' | 'error';

export interface HandlerResult {
  outcome: SubmissionOutcome;
  failureReason?: string;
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
