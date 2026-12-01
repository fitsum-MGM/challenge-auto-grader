import { createDbClient } from '@grader/db';
import { createSubmissionWorker } from '@grader/queue';
import { ConfigError, createLogger, loadWorkerConfig } from '@grader/shared';
import { createDemoHandler } from './demo-handler.js';
import { processSubmission } from './process-submission.js';

const SHUTDOWN_TIMEOUT_MS = 30_000;

let config: ReturnType<typeof loadWorkerConfig>;
try {
  config = loadWorkerConfig(process.env);
} catch (err: unknown) {
  if (err instanceof ConfigError) {
    process.stderr.write(`FATAL: ${err.message}\n`);
  } else {
    process.stderr.write(`FATAL: Unexpected error loading configuration: ${String(err)}\n`);
  }
  process.exit(1);
}

const logger = createLogger('worker', config.LOG_LEVEL);
logger.warn({ demo: true }, 'DEMO HANDLER ACTIVE: no grading is performed');

const db = createDbClient(config.DATABASE_URL);
const handler = createDemoHandler({ logger });

const worker = createSubmissionWorker({
  redisUrl: config.REDIS_URL,
  concurrency: config.WORKER_CONCURRENCY,
  logger,
  processor: async (data, attempt) => {
    await processSubmission({ db, handler, logger, attempt }, data);
  },
});

logger.info({ concurrency: config.WORKER_CONCURRENCY }, 'Worker started');

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'Received shutdown signal, waiting for active jobs');

  const forceExitTimer = setTimeout(() => {
    logger.error({}, 'Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  void worker
    .close()
    .then(() => db.$disconnect())
    .then(() => {
      clearTimeout(forceExitTimer);
      logger.info({ signal }, 'Worker shutdown complete');
      process.exit(0);
    })
    .catch((err: unknown) => {
      clearTimeout(forceExitTimer);
      logger.error(
        { errorType: err instanceof Error ? err.name : 'Error' },
        'Error during worker shutdown',
      );
      process.exit(1);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
