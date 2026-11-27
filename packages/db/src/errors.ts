import type { SubmissionStatus } from './generated/prisma/client.js';

/**
 * Thrown when a submission status transition violates the allowed state machine.
 */
export class InvalidStatusTransitionError extends Error {
  readonly id: string;
  readonly from: SubmissionStatus;
  readonly to: SubmissionStatus;

  constructor(id: string, from: SubmissionStatus, to: SubmissionStatus) {
    super(`Invalid status transition for submission ${id}: ${from} -> ${to}`);
    this.name = 'InvalidStatusTransitionError';
    this.id = id;
    this.from = from;
    this.to = to;
  }
}

/**
 * Thrown when a submission with the given id does not exist.
 */
export class SubmissionNotFoundError extends Error {
  readonly id: string;

  constructor(id: string) {
    super(`Submission not found: ${id}`);
    this.name = 'SubmissionNotFoundError';
    this.id = id;
  }
}
