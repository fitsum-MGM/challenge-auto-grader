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
