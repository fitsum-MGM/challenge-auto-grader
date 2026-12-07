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
  type SubmissionQueueCounts,
  type SubmissionQueueStatsProvider,
  type SubmissionQueue,
} from './queue.js';

export {
  createSubmissionWorker,
  type CreateSubmissionWorkerOptions,
  type SubmissionJobMeta,
  type SubmissionProcessor,
  type SubmissionWorker,
  type WorkerLogger,
} from './worker.js';

export {
  FEEDBACK_QUEUE_NAME,
  SYNC_FEEDBACK_JOB_NAME,
  FEEDBACK_JOB_ATTEMPTS,
  FEEDBACK_JOB_BACKOFF_DELAY_MS,
  FEEDBACK_JOB_COMPLETE_MAX_AGE_SECONDS,
  FEEDBACK_JOB_COMPLETE_MAX_COUNT,
  FEEDBACK_JOB_FAIL_MAX_AGE_SECONDS,
  createFeedbackQueue,
  type FeedbackEnqueuer,
  type CreateFeedbackQueueOptions,
  type FeedbackQueue,
} from './feedback-queue.js';

export {
  createFeedbackWorker,
  type CreateFeedbackWorkerOptions,
  type FeedbackWorker,
} from './feedback-worker.js';

export {
  WORKER_HEARTBEAT_PREFIX,
  DEFAULT_HEARTBEAT_TTL_SECONDS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  writeWorkerHeartbeat,
  countActiveWorkers,
  pingRedis,
  startWorkerHeartbeatLoop,
  type HeartbeatLogger,
  type StartWorkerHeartbeatOptions,
  type WorkerHeartbeatLoop,
} from './heartbeat.js';

export {
  WEBHOOK_DELIVERY_KEY_PREFIX,
  DEFAULT_WEBHOOK_DELIVERY_TTL_SECONDS,
  createWebhookDeliveryReplayStore,
  type WebhookDeliveryReplayStore,
} from './delivery-replay.js';

// Test-only exports — see test-support.ts for safety guards.
export {
  InvalidTestRedisUrlError,
  assertTestRedisUrl,
  createTestSubmissionQueue,
  createTestFeedbackQueue,
  type TestSubmissionQueue,
  type TestFeedbackQueue,
} from './test-support.js';
