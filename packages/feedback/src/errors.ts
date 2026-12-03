export type FeedbackConfigErrorCode = 'invalid_feedback_config';

/**
 * Error thrown when feedback configuration fails validation.
 * Never includes raw input values in its message or fields.
 */
export class FeedbackConfigError extends Error {
  readonly code: FeedbackConfigErrorCode = 'invalid_feedback_config';

  constructor() {
    super('Invalid feedback configuration');
    this.name = 'FeedbackConfigError';
  }
}

/**
 * Error thrown when feedback rendering input is structurally invalid
 * (for example, phase 'completed' without a ScoreResult).
 */
export class FeedbackInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedbackInputError';
  }
}

/**
 * Error thrown when rendered feedback output fails the final safety self-check.
 */
export class FeedbackRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedbackRenderError';
  }
}
