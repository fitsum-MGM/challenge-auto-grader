import { SubmissionStatus } from './generated/prisma/client.js';

const ALLOWED_TRANSITIONS: Record<SubmissionStatus, ReadonlySet<SubmissionStatus>> = {
  [SubmissionStatus.queued]: new Set([SubmissionStatus.running]),
  [SubmissionStatus.running]: new Set([
    SubmissionStatus.queued,
    SubmissionStatus.completed,
    SubmissionStatus.failed,
    SubmissionStatus.timed_out,
    SubmissionStatus.error,
  ]),
  [SubmissionStatus.completed]: new Set(),
  [SubmissionStatus.failed]: new Set(),
  [SubmissionStatus.timed_out]: new Set(),
  [SubmissionStatus.error]: new Set(),
};

/**
 * Return whether transitioning a submission from `from` to `to` is permitted.
 */
export function isAllowedTransition(from: SubmissionStatus, to: SubmissionStatus): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

/**
 * Return all source statuses from which a transition to `to` is permitted.
 */
export function getAllowedFromStatuses(to: SubmissionStatus): SubmissionStatus[] {
  return Object.values(SubmissionStatus).filter((from) => isAllowedTransition(from, to));
}
