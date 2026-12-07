import { createHash, randomBytes } from 'node:crypto';
import { hashPassword, signAccessToken, verifyPassword } from '@grader/auth';
import {
  createSubmissionRepository,
  Prisma,
  purgeExpiredSubmissions,
  type PrismaClient,
  type SubmissionStatus,
} from '@grader/db';
import type {
  SubmissionEnqueuer,
  SubmissionQueueStatsProvider,
  WebhookDeliveryReplayStore,
} from '@grader/queue';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { createAuthMiddleware } from './auth-middleware.js';
import { verifyGithubSignature } from './github-signature.js';
import {
  collectOperationalMetrics,
  formatPrometheusMetrics,
  isMetricsTokenValid,
} from './metrics.js';
import { registerResultRoutes } from './results-routes.js';
import { registerSimilarityRoutes } from './similarity-routes.js';
import { registerSubmissionRoutes, type SubmissionRegradeQueue } from './submission-routes.js';

export {
  createAuthMiddleware,
  type AuthenticatedUser,
  type AuthMiddleware,
  type AuthMiddlewareDeps,
} from './auth-middleware.js';

export interface AuthLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface LoginRateLimitOptions {
  max?: number;
  windowSeconds?: number;
  trustProxy?: number;
}

export interface AuthDeps {
  db: PrismaClient;
  jwtSecret: string;
  tokenTtlSeconds: number;
  logger: AuthLogger;
  verifyPassword?: typeof verifyPassword;
  rateLimit?: LoginRateLimitOptions;
}

export interface SubmissionLimitOptions {
  maxSubmissions: number;
  windowSeconds: number;
}

export interface WebhookRateLimitOptions {
  max?: number;
  windowSeconds?: number;
  trustProxy?: number;
}

export interface WebhookOptions {
  db: PrismaClient;
  secret: string;
  logger: AuthLogger;
  queue?: SubmissionEnqueuer;
  replayStore?: WebhookDeliveryReplayStore;
  rateLimit?: WebhookRateLimitOptions;
  submissionLimit?: SubmissionLimitOptions;
}

export interface HealthCheckDeps {
  checkDb: () => Promise<void>;
  checkRedis: () => Promise<void>;
  getActiveWorkers: () => Promise<number>;
  timeoutMs?: number;
}

export interface MetricsOptions {
  db: PrismaClient;
  queue: SubmissionQueueStatsProvider;
  metricsToken?: string;
  now?: () => Date;
}

export interface RetentionOptions {
  retentionDays?: number;
  purge?: typeof purgeExpiredSubmissions;
}

export interface CreateAppOptions {
  auth?: AuthDeps;
  webhook?: WebhookOptions;
  queueStats?: SubmissionQueueStatsProvider;
  submissionQueue?: SubmissionRegradeQueue;
  health?: HealthCheckDeps;
  metrics?: MetricsOptions;
  corsOrigin?: string;
  retention?: RetentionOptions;
}

const DEFAULT_SUBMISSION_LIMIT = 20;
const DEFAULT_SUBMISSION_WINDOW_SECONDS = 3600;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GITHUB_LOGIN_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_REGEX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const HANDLED_PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);

const pullRequestPayloadSchema = z.object({
  action: z.string().min(1),
  number: z.number().int().min(1).max(1_000_000_000),
  pull_request: z.object({
    head: z.object({
      sha: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    user: z.object({
      login: z.string().min(1).max(100),
      type: z.string().min(1),
    }),
  }),
  repository: z.object({
    full_name: z
      .string()
      .regex(GITHUB_REPO_REGEX)
      .refine((value) => !value.includes('..')),
  }),
});

async function findOrCreateCandidate(db: PrismaClient, login: string) {
  const githubUsername = login.toLowerCase();
  const existing = await db.candidate.findUnique({
    where: { githubUsername },
  });
  if (existing) {
    return existing;
  }

  try {
    return await db.candidate.create({
      data: { githubUsername },
    });
  } catch (err: unknown) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const raced = await db.candidate.findUnique({
        where: { githubUsername },
      });
      if (raced) {
        return raced;
      }
    }
    throw err;
  }
}

function sanitizeDeliveryId(raw: string | undefined): string {
  if (typeof raw === 'string' && UUID_REGEX.test(raw)) {
    return raw;
  }
  return 'invalid';
}

const loginBodySchema = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(1).max(1024),
});

function isBodyParserError(err: unknown, expectedType: string, expectedStatus: number): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as { type?: unknown; status?: unknown; statusCode?: unknown };
  return (
    record.type === expectedType ||
    record.status === expectedStatus ||
    record.statusCode === expectedStatus
  );
}

function parseCorsOrigins(raw: string | undefined): Set<string> {
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0 && origin !== '*'),
  );
}

/**
 * Creates and configures the Express application.
 * No side effects — does not call listen().
 */
export function createApp(options?: CreateAppOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      // Differs from helmet's default CSP (useDefaults: true with 'self' allowances):
      // JSON API serves no HTML/scripts/assets, so lock down all resource loading and framing.
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          'default-src': ["'none'"],
          'frame-ancestors': ["'none'"],
        },
      },
      // Differs from helmet's default SAMEORIGIN: JSON API responses must never be framed.
      xFrameOptions: { action: 'deny' },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  const allowedCorsOrigins = parseCorsOrigins(options?.corsOrigin);
  if (allowedCorsOrigins.size > 0) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || origin.length === 0) {
        next();
        return;
      }

      res.set('Vary', 'Origin');
      if (allowedCorsOrigins.has(origin)) {
        res.set('Access-Control-Allow-Origin', origin);
        res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
        next();
        return;
      }

      if (req.method === 'OPTIONS') {
        res.status(403).json({ error: 'cors_origin_denied' });
        return;
      }
      next();
    });
  }

  const trustProxy =
    options?.auth?.rateLimit?.trustProxy ?? options?.webhook?.rateLimit?.trustProxy ?? 0;
  app.set('trust proxy', trustProxy > 0 ? trustProxy : false);
  // When TRUST_PROXY=0, Express intentionally ignores X-Forwarded-For; disable only
  // xForwardedForHeader so untrusted clients sending that header do not trigger ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
  const rateLimitValidate = trustProxy === 0 ? { xForwardedForHeader: false } : undefined;

  if (options?.webhook) {
    const webhook = options.webhook;
    const submissionRepo = createSubmissionRepository(webhook.db);
    const webhookMaxRequests = webhook.rateLimit?.max ?? 120;
    const webhookWindowSeconds = webhook.rateLimit?.windowSeconds ?? 60;
    const webhookLimiter = rateLimit({
      windowMs: webhookWindowSeconds * 1000,
      limit: webhookMaxRequests,
      standardHeaders: false,
      legacyHeaders: false,
      keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
      validate: rateLimitValidate,
      handler: (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!res.getHeader('Retry-After')) {
          res.set('Retry-After', String(webhookWindowSeconds));
        }
        webhook.logger.warn(
          { clientIp: req.ip, outcome: 'rate_limited' },
          'Webhook rate limit exceeded',
        );
        res.status(429).json({ error: 'too_many_requests' });
      },
    });

    app.post(
      '/webhooks/github',
      webhookLimiter,
      express.raw({ type: () => true, limit: '1mb' }),
      async (req, res) => {
        res.set('Cache-Control', 'no-store');

        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const deliveryId = sanitizeDeliveryId(req.get('x-github-delivery'));
        const signatureHeader = req.get('x-hub-signature-256');

        if (!verifyGithubSignature(rawBody, signatureHeader, webhook.secret)) {
          webhook.logger.warn(
            { deliveryId, outcome: 'invalid_signature' },
            'GitHub webhook signature verification failed',
          );
          res.status(401).json({ error: 'invalid_signature' });
          return;
        }

        if (webhook.replayStore) {
          if (deliveryId === 'invalid') {
            webhook.logger.info(
              { deliveryId, outcome: 'invalid_delivery_id' },
              'GitHub webhook rejected due to missing or invalid delivery ID',
            );
            res.status(400).json({ error: 'invalid_delivery_id' });
            return;
          }

          let claimed: boolean;
          try {
            claimed = await webhook.replayStore.claimDelivery(deliveryId);
          } catch (err: unknown) {
            webhook.logger.error(
              {
                deliveryId,
                errorType: err instanceof Error ? err.name : 'Error',
              },
              'Failed to check webhook delivery replay store',
            );
            res.status(500).json({ error: 'internal_error' });
            return;
          }

          if (!claimed) {
            webhook.logger.info(
              { deliveryId, outcome: 'duplicate_delivery' },
              'Duplicate GitHub webhook delivery ignored',
            );
            res.status(200).json({ status: 'duplicate_delivery' });
            return;
          }
        }

        if (!req.is('application/json')) {
          webhook.logger.info(
            { deliveryId, outcome: 'unsupported_media_type' },
            'GitHub webhook rejected due to unsupported media type',
          );
          res.status(415).json({ error: 'unsupported_media_type' });
          return;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          webhook.logger.info(
            { deliveryId, outcome: 'invalid_payload' },
            'GitHub webhook rejected due to invalid JSON payload',
          );
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }

        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          webhook.logger.info(
            { deliveryId, outcome: 'invalid_payload' },
            'GitHub webhook rejected due to non-object JSON payload',
          );
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }

        const event = req.get('x-github-event');
        if (event === 'ping') {
          webhook.logger.info({ deliveryId, outcome: 'pong' }, 'GitHub webhook ping event handled');
          res.status(200).json({ status: 'pong' });
          return;
        }

        if (event !== 'pull_request') {
          webhook.logger.info({ deliveryId, outcome: 'ignored' }, 'GitHub webhook event ignored');
          res.status(202).json({ status: 'ignored' });
          return;
        }

        const parsedPayload = pullRequestPayloadSchema.safeParse(payload);
        if (!parsedPayload.success) {
          webhook.logger.info(
            { deliveryId, outcome: 'invalid_payload' },
            'GitHub pull_request webhook failed schema validation',
          );
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }

        const prData = parsedPayload.data;
        const { login, type } = prData.pull_request.user;

        if (type === 'Bot' || login.endsWith('[bot]')) {
          webhook.logger.info(
            { deliveryId, action: prData.action, outcome: 'ignored' },
            'GitHub pull_request webhook ignored for bot author',
          );
          res.status(202).json({ status: 'ignored' });
          return;
        }

        if (!GITHUB_LOGIN_REGEX.test(login)) {
          webhook.logger.info(
            { deliveryId, outcome: 'invalid_payload' },
            'GitHub pull_request webhook rejected due to invalid author login',
          );
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }

        if (!HANDLED_PR_ACTIONS.has(prData.action)) {
          webhook.logger.info(
            { deliveryId, action: prData.action, outcome: 'ignored' },
            'GitHub pull_request webhook action ignored',
          );
          res.status(202).json({ status: 'ignored' });
          return;
        }

        try {
          const challenge = await webhook.db.challenge.findFirst({
            where: {
              repo: {
                equals: prData.repository.full_name,
                mode: 'insensitive',
              },
            },
          });

          if (!challenge) {
            webhook.logger.info(
              { deliveryId, action: prData.action, outcome: 'ignored' },
              'GitHub pull_request webhook ignored for unregistered repository',
            );
            res.status(202).json({ status: 'ignored' });
            return;
          }

          const candidate = await findOrCreateCandidate(webhook.db, login);
          const maxSubmissions =
            webhook.submissionLimit?.maxSubmissions ?? DEFAULT_SUBMISSION_LIMIT;
          const windowSeconds =
            webhook.submissionLimit?.windowSeconds ?? DEFAULT_SUBMISSION_WINDOW_SECONDS;

          const intakeResult = await submissionRepo.intakeWithLimit({
            challengeId: challenge.id,
            candidateId: candidate.id,
            prNumber: prData.number,
            commitSha: prData.pull_request.head.sha,
            maxSubmissions,
            windowSeconds,
          });

          if ('limited' in intakeResult) {
            webhook.logger.warn(
              {
                deliveryId,
                action: prData.action,
                challengeId: challenge.id,
                candidateId: candidate.id,
                limit: maxSubmissions,
                outcome: 'ignored',
                reason: 'submission_limit_exceeded',
              },
              'GitHub pull_request webhook ignored due to per-candidate submission limit',
            );
            res.status(202).json({ status: 'ignored' });
            return;
          }

          const { submission, created } = intakeResult;

          if (webhook.queue) {
            try {
              await webhook.queue.enqueue(submission.id);
            } catch (err: unknown) {
              webhook.logger.error(
                {
                  deliveryId,
                  action: prData.action,
                  submissionId: submission.id,
                  errorType: err instanceof Error ? err.name : 'Error',
                },
                'Failed to enqueue submission job',
              );
              res.status(500).json({ error: 'internal_error' });
              return;
            }
          }

          webhook.logger.info(
            {
              deliveryId,
              action: prData.action,
              challengeId: challenge.id,
              candidateId: candidate.id,
              created,
              outcome: 'accepted',
            },
            'GitHub pull_request webhook accepted',
          );
          res.status(202).json({ status: 'accepted' });
        } catch (err: unknown) {
          webhook.logger.error(
            {
              deliveryId,
              action: prData.action,
              errorType: err instanceof Error ? err.name : 'Error',
            },
            'Database error processing GitHub pull_request webhook',
          );
          res.status(500).json({ error: 'internal_error' });
        }
      },
    );
  }

  app.use(express.json({ limit: '10kb' }));

  async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Health check timed out'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  app.get('/health', async (_req, res) => {
    if (!options?.health) {
      res.status(200).json({ status: 'ok' });
      return;
    }

    const health = options.health;
    const timeoutMs = health.timeoutMs ?? 2000;

    const [dbCheck, redisCheck] = await Promise.allSettled([
      withTimeout(health.checkDb(), timeoutMs),
      withTimeout(health.checkRedis(), timeoutMs),
    ]);

    const dbOk = dbCheck.status === 'fulfilled';
    const redisOk = redisCheck.status === 'fulfilled';

    let activeWorkers = 0;
    if (redisOk) {
      try {
        activeWorkers = await withTimeout(health.getActiveWorkers(), timeoutMs);
      } catch {
        activeWorkers = 0;
      }
    }

    if (!dbOk || !redisOk) {
      res.status(503).json({
        status: 'unhealthy',
        db: dbOk ? 'ok' : 'error',
        redis: redisOk ? 'ok' : 'error',
        activeWorkers,
      });
      return;
    }

    res.status(200).json({
      status: activeWorkers > 0 ? 'ok' : 'degraded',
      db: 'ok',
      redis: 'ok',
      activeWorkers,
    });
  });

  const metricsDeps: MetricsOptions | undefined =
    options?.metrics ??
    (options?.auth && options?.queueStats
      ? { db: options.auth.db, queue: options.queueStats }
      : undefined);

  if (metricsDeps) {
    const authMiddleware = options?.auth
      ? createAuthMiddleware({
          db: options.auth.db,
          jwtSecret: options.auth.jwtSecret,
          logger: options.auth.logger,
        })
      : null;

    const sendMetrics = async (req: Request, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      try {
        const metrics = await collectOperationalMetrics(metricsDeps);
        const accept = req.headers.accept ?? '';
        if (typeof accept === 'string' && accept.includes('text/plain')) {
          res
            .status(200)
            .type('text/plain; version=0.0.4; charset=utf-8')
            .send(formatPrometheusMetrics(metrics));
          return;
        }
        res.status(200).json(metrics);
      } catch (err: unknown) {
        options?.auth?.logger.error(
          { errorType: err instanceof Error ? err.name : 'Error' },
          'Failed to collect operational metrics',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    };

    app.get('/metrics', (req, res, next) => {
      if (isMetricsTokenValid(req, metricsDeps.metricsToken)) {
        void sendMetrics(req, res);
        return;
      }
      if (!authMiddleware) {
        res.set('Cache-Control', 'no-store');
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      void authMiddleware.requireAuth(req, res, (authErr?: unknown) => {
        if (authErr) {
          next(authErr);
          return;
        }
        void authMiddleware.requireRole('admin')(req, res, (roleErr?: unknown) => {
          if (roleErr) {
            next(roleErr);
            return;
          }
          void sendMetrics(req, res);
        });
      });
    });
  }

  if (options?.auth) {
    const deps = options.auth;
    const verifyFn = deps.verifyPassword ?? verifyPassword;
    const maxAttempts = deps.rateLimit?.max ?? 10;
    const windowSeconds = deps.rateLimit?.windowSeconds ?? 900;
    const windowMs = windowSeconds * 1000;

    const onRateLimited = (req: Request, res: Response): void => {
      res.set('Cache-Control', 'no-store');
      if (!res.getHeader('Retry-After')) {
        res.set('Retry-After', String(windowSeconds));
      }
      deps.logger.warn({ clientIp: req.ip, outcome: 'rate_limited' }, 'Login rate limit exceeded');
      res.status(429).json({ error: 'too_many_requests' });
    };

    const clientLoginLimiter = rateLimit({
      windowMs,
      limit: maxAttempts,
      skipSuccessfulRequests: true,
      keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
      validate: rateLimitValidate,
      handler: onRateLimited,
    });

    const getNormalizedEmail = (req: Request): string | null => {
      if (typeof req.body !== 'object' || req.body === null) {
        return null;
      }
      const rawEmail = (req.body as { email?: unknown }).email;
      if (typeof rawEmail !== 'string') {
        return null;
      }
      const normalized = rawEmail.trim().toLowerCase();
      return normalized.length > 0 ? normalized : null;
    };

    const accountLoginLimiter = rateLimit({
      windowMs,
      limit: maxAttempts,
      skipSuccessfulRequests: true,
      skip: (req) => getNormalizedEmail(req) === null,
      keyGenerator: (req) => {
        const email = getNormalizedEmail(req) ?? '';
        return createHash('sha256').update(email).digest('hex');
      },
      validate: rateLimitValidate,
      handler: onRateLimited,
    });

    const { requireAuth, requireRole } = createAuthMiddleware({
      db: deps.db,
      jwtSecret: deps.jwtSecret,
      logger: deps.logger,
    });
    // Precomputed once at startup so unknown-account requests perform identical Argon2id work.
    const dummyHashPromise = hashPassword(randomBytes(32).toString('hex'));

    if (options.queueStats) {
      const queueStats = options.queueStats;
      app.get('/queue/stats', requireAuth, requireRole('admin', 'reviewer'), async (_req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
          const [queue, grouped] = await Promise.all([
            queueStats.getSubmissionQueueCounts(),
            deps.db.submission.groupBy({
              by: ['status'],
              _count: { _all: true },
            }),
          ]);

          const submissions: Record<SubmissionStatus, number> = {
            queued: 0,
            running: 0,
            completed: 0,
            failed: 0,
            timed_out: 0,
            error: 0,
          };
          for (const row of grouped) {
            submissions[row.status] = row._count._all;
          }

          res.status(200).json({ queue, submissions });
        } catch (err: unknown) {
          deps.logger.error(
            { errorType: err instanceof Error ? err.name : 'Error' },
            'Failed to load queue stats',
          );
          res.status(500).json({ error: 'internal_error' });
        }
      });
    }

    app.get('/auth/me', requireAuth, (req, res) => {
      const user = req.user;
      if (!user) {
        res
          .status(401)
          .set('WWW-Authenticate', 'Bearer')
          .set('Cache-Control', 'no-store')
          .json({ error: 'unauthorized' });
        return;
      }

      res.status(200).set('Cache-Control', 'no-store').json({
        id: user.id,
        email: user.email,
        role: user.role,
      });
    });

    app.post('/auth/login', clientLoginLimiter, accountLoginLimiter, async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const parsed = loginBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { email, password } = parsed.data;

      let user: Awaited<ReturnType<PrismaClient['user']['findUnique']>>;
      try {
        user = await deps.db.user.findUnique({ where: { email } });
      } catch (err) {
        deps.logger.error(
          { errorType: err instanceof Error ? err.name : 'Error' },
          'Database lookup failed during login',
        );
        res.status(500).json({ error: 'internal_error' });
        return;
      }

      if (!user) {
        const dummyHash = await dummyHashPromise;
        await verifyFn(password, dummyHash);

        try {
          await deps.db.auditLog.create({
            data: {
              userId: null,
              action: 'auth.login.failure',
              target: 'unknown-account',
            },
          });
        } catch (err) {
          deps.logger.error(
            { errorType: err instanceof Error ? err.name : 'Error' },
            'Failed to write login failure audit log',
          );
          res.status(500).json({ error: 'internal_error' });
          return;
        }

        deps.logger.warn({ outcome: 'failure' }, 'Login failed');
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }

      const passwordValid = await verifyFn(password, user.passwordHash);
      if (!passwordValid) {
        try {
          await deps.db.auditLog.create({
            data: {
              userId: user.id,
              action: 'auth.login.failure',
              target: user.id,
            },
          });
        } catch (err) {
          deps.logger.error(
            { userId: user.id, errorType: err instanceof Error ? err.name : 'Error' },
            'Failed to write login failure audit log',
          );
          res.status(500).json({ error: 'internal_error' });
          return;
        }

        deps.logger.warn({ userId: user.id, outcome: 'failure' }, 'Login failed');
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }

      // Write the audit row BEFORE issuing a token so un-audited logins never succeed.
      try {
        await deps.db.auditLog.create({
          data: {
            userId: user.id,
            action: 'auth.login.success',
            target: user.id,
          },
        });
      } catch (err) {
        deps.logger.error(
          { userId: user.id, errorType: err instanceof Error ? err.name : 'Error' },
          'Failed to write login success audit log',
        );
        res.status(500).json({ error: 'internal_error' });
        return;
      }

      const accessToken = await signAccessToken(
        { userId: user.id, role: user.role },
        deps.jwtSecret,
        { expiresInSeconds: deps.tokenTtlSeconds },
      );

      deps.logger.info({ userId: user.id, outcome: 'success' }, 'Login succeeded');
      res.status(200).json({
        accessToken,
        tokenType: 'Bearer',
        expiresIn: deps.tokenTtlSeconds,
      });
    });

    registerResultRoutes({
      app,
      db: deps.db,
      logger: deps.logger,
      requireAuth,
      requireRole,
    });

    registerSubmissionRoutes({
      app,
      db: deps.db,
      logger: deps.logger,
      requireAuth,
      requireRole,
      submissionQueue: options.submissionQueue ?? options.webhook?.queue,
    });

    registerSimilarityRoutes({
      app,
      db: deps.db,
      logger: deps.logger,
      requireAuth,
      requireRole,
    });

    app.post('/admin/retention/run', requireAuth, requireRole('admin'), async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const actorUserId = req.user?.id ?? null;
      const retentionDays = options.retention?.retentionDays ?? 90;
      const purgeFn = options.retention?.purge ?? purgeExpiredSubmissions;

      try {
        const result = await purgeFn({
          db: deps.db,
          retentionDays,
          actorUserId,
        });
        deps.logger.info(
          {
            userId: actorUserId,
            retentionDays,
            deletedSubmissions: result.deletedSubmissions,
            deletedLogs: result.deletedLogs,
            deletedCandidates: result.deletedCandidates,
          },
          'Admin retention purge completed',
        );
        res.status(200).json({
          retentionDays,
          deletedSubmissions: result.deletedSubmissions,
          deletedLogs: result.deletedLogs,
          deletedCandidates: result.deletedCandidates,
          cutoffDate: result.cutoffDate.toISOString(),
        });
      } catch (err: unknown) {
        deps.logger.error(
          {
            userId: actorUserId,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Admin retention purge failed',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    });
  }

  // Final error-handling middleware: generic JSON only, never stack traces or request bodies.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (
      req.path === '/auth/login' ||
      req.path === '/webhooks/github' ||
      req.path.startsWith('/results/') ||
      req.path === '/submissions' ||
      req.path.startsWith('/submissions/') ||
      req.path.startsWith('/similarity/') ||
      req.path === '/challenges' ||
      req.path === '/admin/retention/run'
    ) {
      res.set('Cache-Control', 'no-store');
    }

    if (isBodyParserError(err, 'entity.too.large', 413)) {
      res.status(413).json({ error: 'invalid_request' });
      return;
    }

    if (isBodyParserError(err, 'entity.parse.failed', 400)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const logger = options?.auth?.logger ?? options?.webhook?.logger;
    logger?.error(
      {
        method: req.method,
        path: req.path,
        errorType: err instanceof Error ? err.name : 'Error',
      },
      'Unhandled request error',
    );
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
