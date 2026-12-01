export {
  SUBMISSION_QUEUE_NAME,
  GRADE_SUBMISSION_JOB_NAME,
  SUBMISSION_JOB_ATTEMPTS,
  SUBMISSION_JOB_BACKOFF_DELAY_MS,
  SUBMISSION_JOB_COMPLETE_MAX_AGE_SECONDS,
  SUBMISSION_JOB_COMPLETE_MAX_COUNT,
  SUBMISSION_JOB_FAIL_MAX_AGE_SECONDS,
  InvalidSubmissionIdError,
  createSubmissionQueue,
  type SubmissionEnqueuer,
  type SubmissionJobData,
  type CreateSubmissionQueueOptions,
  type SubmissionQueue,
} from './queue.js';

// Test-only exports — see test-support.ts for safety guards.
export {
  InvalidTestRedisUrlError,
  assertTestRedisUrl,
  createTestSubmissionQueue,
  type TestSubmissionQueue,
} from './test-support.js';
