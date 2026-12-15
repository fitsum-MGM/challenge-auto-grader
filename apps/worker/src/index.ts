import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createDbClient } from '@grader/db';
import {
  createGithubWriteClient,
  createInstallationTokenProvider,
  loadGithubAppConfig,
} from '@grader/github';
import {
  createFeedbackQueue,
  createFeedbackWorker,
  createSubmissionQueue,
  createSubmissionWorker,
  startWorkerHeartbeatLoop,
  type FeedbackQueue,
  type FeedbackWorker,
} from '@grader/queue';
import { createGoApiRunner, createNodeCrudRunner, createRunnerRegistry } from '@grader/runners';
import { buildDockerEnv, createSandboxRunner } from '@grader/sandbox';
import { ConfigError, createLogger, loadWorkerConfig } from '@grader/shared';
import { createDemoHandler } from './demo-handler.js';
import { syncFeedback } from './feedback-sync.js';
import type { SubmissionHandler } from './handler.js';
import { stageHarnessDir } from './harness-staging.js';
import { processSubmission } from './process-submission.js';
import { startReconcilerLoop } from './reconciler.js';
import { createRunnerHandler } from './runner-handler.js';
import { startRetentionSweepLoop } from './retention-scheduler.js';
import { startStaleRunDetector } from './stale-run-detector.js';

const execFileAsync = promisify(execFile);

const SHUTDOWN_TIMEOUT_MS = 30_000;
const STUCK_BUFFER_SECONDS = 60;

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
const db = createDbClient(config.DATABASE_URL);
const queue = createSubmissionQueue({ redisUrl: config.REDIS_URL });

async function buildHandler(): Promise<SubmissionHandler> {
  if (config.WORKER_HANDLER === 'demo') {
    logger.warn({ demo: true }, 'DEMO HANDLER ACTIVE: no grading is performed');
    return createDemoHandler({ logger });
  }

  const sandbox = createSandboxRunner({ root: config.SANDBOX_ROOT!, logger });
  await sandbox.verifySupport();
  await sandbox.removeStaleSandboxes(300);

  for (const image of [config.NODE_CRUD_DEPS_IMAGE, config.NODE_CRUD_HARNESS_IMAGE]) {
    try {
      await execFileAsync('docker', ['image', 'inspect', image], {
        env: buildDockerEnv(),
        encoding: 'utf8',
      });
    } catch {
      throw new Error(`Required Docker image is missing: ${image}`);
    }
  }

  const ghAppConfig = loadGithubAppConfig(process.env);
  if (!ghAppConfig) {
    throw new Error('Invalid GitHub App configuration');
  }
  const github = createInstallationTokenProvider({
    appId: ghAppConfig.appId,
    privateKey: ghAppConfig.privateKey,
    logger,
  });

  const candidates = [
    resolve(__dirname, '../../../challenges/node-crud/harness'),
    resolve(__dirname, '../../challenges/node-crud/harness'),
  ];
  const harnessSourceDir = candidates.find((p) => existsSync(p));
  if (!harnessSourceDir) {
    throw new Error('Unable to locate challenges/node-crud/harness directory');
  }
  const harnessDir = stageHarnessDir(harnessSourceDir, config.SANDBOX_ROOT!, 'node-crud');

  const registry = createRunnerRegistry();
  registry.register(
    createNodeCrudRunner({
      sandbox,
      harnessDir,
      depsImage: config.NODE_CRUD_DEPS_IMAGE,
      harnessImage: config.NODE_CRUD_HARNESS_IMAGE,
      expectedPort: 3000,
      templateDependencies: ['express'],
    }),
  );
  registry.register(
    createGoApiRunner({
      sandbox,
    }),
  );

  return createRunnerHandler({
    db,
    registry,
    github,
    sandboxRoot: config.SANDBOX_ROOT!,
    logger,
    maxRepoSizeKb: config.MAX_REPO_SIZE_KB,
    maxGithubRetries: config.MAX_GITHUB_RETRIES,
  });
}

async function start(): Promise<void> {
  let handler: SubmissionHandler;
  try {
    handler = await buildHandler();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `FATAL: Failed to start worker in ${config.WORKER_HANDLER} mode: ${message}\n`,
    );
    await queue.close().catch(() => {});
    await db.$disconnect().catch(() => {});
    process.exit(1);
  }

  let feedbackQueue: FeedbackQueue | undefined;
  let feedbackWorker: FeedbackWorker | undefined;

  if (config.GITHUB_FEEDBACK_ENABLED) {
    const ghAppConfig = loadGithubAppConfig(process.env);
    if (!ghAppConfig) {
      throw new Error('Invalid GitHub App configuration');
    }
    const githubWriteClient = createGithubWriteClient({
      appId: ghAppConfig.appId,
      privateKey: ghAppConfig.privateKey,
      logger,
    });
    feedbackQueue = createFeedbackQueue({ redisUrl: config.REDIS_URL });
    feedbackWorker = createFeedbackWorker({
      redisUrl: config.REDIS_URL,
      concurrency: config.FEEDBACK_CONCURRENCY,
      logger,
      processor: async (data) => {
        const submissionId =
          typeof data === 'object' && data !== null && !Array.isArray(data)
            ? (data as { submissionId?: unknown }).submissionId
            : undefined;
        await syncFeedback(
          {
            db,
            github: githubWriteClient,
            logger,
            maxGithubRetries: config.MAX_GITHUB_RETRIES,
          },
          submissionId,
        );
      },
    });
  }

  const onStateChange = feedbackQueue
    ? (submissionId: string) => feedbackQueue.enqueue(submissionId)
    : undefined;

  const worker = createSubmissionWorker({
    redisUrl: config.REDIS_URL,
    concurrency: config.WORKER_CONCURRENCY,
    logger,
    processor: async (data, _attempt, meta) => {
      await processSubmission(
        {
          db,
          handler,
          logger,
          attemptsMade: meta.attemptsMade,
          maxAttempts: meta.maxAttempts,
          jobTimeoutMs: config.JOB_TIMEOUT_SECONDS * 1000,
          ...(onStateChange !== undefined ? { onStateChange } : {}),
        },
        data,
      );
    },
  });

  const reconcilerLoop = startReconcilerLoop(
    {
      db,
      queue,
      queuedAfterSeconds: config.RECONCILE_AFTER_SECONDS,
      stuckAfterSeconds: config.JOB_TIMEOUT_SECONDS + STUCK_BUFFER_SECONDS,
      logger,
    },
    config.RECONCILE_INTERVAL_SECONDS * 1000,
  );

  const staleRunDetector = startStaleRunDetector(
    {
      db,
      queue,
      logger,
      thresholdMs: config.STALE_RUN_THRESHOLD_MS,
    },
    config.STALE_SWEEP_INTERVAL_MS,
  );

  const retentionSweepLoop = startRetentionSweepLoop(
    {
      db,
      logger,
      retentionDays: config.DATA_RETENTION_DAYS,
    },
    config.RETENTION_SWEEP_INTERVAL_MS,
  );

  const workerHeartbeat = startWorkerHeartbeatLoop({
    queue: queue.queue,
    logger,
  });

  logger.info(
    {
      handler: config.WORKER_HANDLER,
      concurrency: config.WORKER_CONCURRENCY,
      jobTimeoutSeconds: config.JOB_TIMEOUT_SECONDS,
      reconcileIntervalSeconds: config.RECONCILE_INTERVAL_SECONDS,
      reconcileAfterSeconds: config.RECONCILE_AFTER_SECONDS,
      feedbackEnabled: config.GITHUB_FEEDBACK_ENABLED,
      feedbackConcurrency: config.FEEDBACK_CONCURRENCY,
    },
    config.GITHUB_FEEDBACK_ENABLED
      ? 'Worker started (feedback sync enabled)'
      : 'Worker started (feedback sync disabled)',
  );

  let shuttingDown = false;

  function shutdown(signal: string): void {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Received shutdown signal, waiting for active jobs');

    reconcilerLoop.stop();
    staleRunDetector.stop();
    retentionSweepLoop.stop();
    workerHeartbeat.stop();

    const forceExitTimer = setTimeout(() => {
      logger.error({}, 'Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    void Promise.all([worker.close(), feedbackWorker ? feedbackWorker.close() : Promise.resolve()])
      .then(() =>
        Promise.all([queue.close(), feedbackQueue ? feedbackQueue.close() : Promise.resolve()]),
      )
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
}

void start();
