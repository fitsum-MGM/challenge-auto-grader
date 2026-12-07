import { createDbClient } from '@grader/db';
import {
  countActiveWorkers,
  createSubmissionQueue,
  createWebhookDeliveryReplayStore,
  pingRedis,
} from '@grader/queue';
import { createLogger, loadConfig, ConfigError } from '@grader/shared';
import { createApp } from './app.js';

// --- Load and validate config (before logger, so invalid LOG_LEVEL is caught) ---
let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err: unknown) {
  // Logger doesn't exist yet — write to stderr so the message is never lost
  if (err instanceof ConfigError) {
    process.stderr.write(`FATAL: ${err.message}\n`);
  } else {
    process.stderr.write(`FATAL: Unexpected error loading configuration: ${String(err)}\n`);
  }
  process.exit(1);
}

const logger = createLogger('api', config.LOG_LEVEL);
const db = createDbClient(config.DATABASE_URL);
const submissionQueue = createSubmissionQueue({ redisUrl: config.REDIS_URL });

// --- Start server ---
const app = createApp({
  auth: {
    db,
    jwtSecret: config.JWT_SECRET,
    tokenTtlSeconds: config.JWT_TTL_SECONDS,
    logger,
    rateLimit: {
      max: config.LOGIN_RATE_LIMIT_MAX,
      windowSeconds: config.LOGIN_RATE_LIMIT_WINDOW_SECONDS,
      trustProxy: config.TRUST_PROXY,
    },
  },
  webhook: {
    db,
    secret: config.GITHUB_WEBHOOK_SECRET,
    logger,
    queue: submissionQueue,
    replayStore: createWebhookDeliveryReplayStore(submissionQueue.queue),
    rateLimit: {
      trustProxy: config.TRUST_PROXY,
    },
    submissionLimit: {
      maxSubmissions: config.SUBMISSION_LIMIT_PER_HOUR,
      windowSeconds: 3600,
    },
  },
  queueStats: submissionQueue,
  submissionQueue,
  health: {
    checkDb: async () => {
      await db.$queryRaw`SELECT 1`;
    },
    checkRedis: () => pingRedis(submissionQueue.queue),
    getActiveWorkers: () => countActiveWorkers(submissionQueue.queue),
  },
  metrics: {
    db,
    queue: submissionQueue,
    metricsToken: config.METRICS_TOKEN,
  },
  corsOrigin: config.CORS_ORIGIN,
  retention: {
    retentionDays: config.DATA_RETENTION_DAYS,
  },
});

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'API server listening');
});

// --- Graceful shutdown ---
function shutdown(signal: string): void {
  logger.info({ signal }, 'Received shutdown signal, closing server');
  server.close(() => {
    void Promise.allSettled([submissionQueue.close(), db.$disconnect()]).finally(() => {
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
