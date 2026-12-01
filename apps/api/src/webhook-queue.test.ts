import { createHmac } from 'node:crypto';
import { createServer } from 'node:net';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import {
  assertTestRedisUrl,
  createSubmissionQueue,
  createTestSubmissionQueue,
  type SubmissionEnqueuer,
  type TestSubmissionQueue,
} from '@grader/queue';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const WEBHOOK_SECRET = 'queue-webhook-test-secret-at-least-32-chars';
const DEFAULT_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REGISTERED_REPO = 'example-org/queue-test-challenge';

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function createCapturingLogger(): {
  logger: AuthLogger;
  entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

function buildPullRequestPayload(overrides?: {
  action?: string;
  number?: unknown;
  sha?: string;
  login?: string;
  userType?: string;
  repoFullName?: string;
}): Record<string, unknown> {
  return {
    action: overrides?.action ?? 'opened',
    number: overrides?.number ?? 101,
    pull_request: {
      title: 'Sensitive PR Title Marker',
      head: {
        ref: 'feature/sensitive-branch-marker',
        sha: overrides?.sha ?? DEFAULT_SHA,
      },
      user: {
        login: overrides?.login ?? 'alice-queue-dev',
        type: overrides?.userType ?? 'User',
      },
    },
    repository: {
      full_name: overrides?.repoFullName ?? REGISTERED_REPO,
      private: false,
    },
  };
}

function sendSignedWebhook(
  app: ReturnType<typeof createApp>,
  payload: unknown,
  options?: {
    event?: string;
    deliveryId?: string;
    signatureOverride?: string;
  },
) {
  const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const sig =
    options?.signatureOverride ??
    `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')}`;

  return request(app)
    .post('/webhooks/github')
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', options?.event ?? 'pull_request')
    .set('X-GitHub-Delivery', options?.deliveryId ?? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    .set('X-Hub-Signature-256', sig)
    .send(rawBody);
}

describe('POST /webhooks/github queue integration', () => {
  let db: PrismaClient;
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);

    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await testQueue.cleanup();
  });

  afterAll(async () => {
    await testQueue.cleanup();
    await testQueue.close();
    await db.$disconnect();
  });

  async function createRegisteredChallenge(repo = REGISTERED_REPO) {
    return db.challenge.create({
      data: {
        name: 'Queue Test Challenge',
        repo,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
  }

  it('enqueues once with the submission id on a new event and again with the same id on duplicate delivery', async () => {
    await createRegisteredChallenge();
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
      },
    });

    const payload = buildPullRequestPayload();
    const first = await sendSignedWebhook(app, payload);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ status: 'accepted' });

    const submissionsAfterFirst = await db.submission.findMany();
    expect(submissionsAfterFirst).toHaveLength(1);
    const submissionId = submissionsAfterFirst[0].id;

    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenNthCalledWith(1, submissionId);

    const second = await sendSignedWebhook(app, payload);
    expect(second.status).toBe(202);
    expect(second.body).toEqual({ status: 'accepted' });

    const submissionsAfterSecond = await db.submission.findMany();
    expect(submissionsAfterSecond).toHaveLength(1);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(enqueueMock).toHaveBeenNthCalledWith(2, submissionId);
  });

  it('does not enqueue for ignored events, invalid payloads, or bad signatures', async () => {
    await createRegisteredChallenge();
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
      },
    });

    // Unregistered repository
    const unregisteredRes = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ repoFullName: 'other-org/unregistered-repo' }),
    );
    expect(unregisteredRes.status).toBe(202);
    expect(unregisteredRes.body).toEqual({ status: 'ignored' });

    // Bot author
    const botRes = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ login: 'dependabot[bot]', userType: 'Bot' }),
    );
    expect(botRes.status).toBe(202);
    expect(botRes.body).toEqual({ status: 'ignored' });

    // Ignored PR action
    const closedRes = await sendSignedWebhook(app, buildPullRequestPayload({ action: 'closed' }));
    expect(closedRes.status).toBe(202);
    expect(closedRes.body).toEqual({ status: 'ignored' });

    // Non-pull_request event
    const issuesRes = await sendSignedWebhook(app, buildPullRequestPayload(), { event: 'issues' });
    expect(issuesRes.status).toBe(202);
    expect(issuesRes.body).toEqual({ status: 'ignored' });

    // Invalid payload
    const invalidPayloadRes = await sendSignedWebhook(app, { action: 'opened' });
    expect(invalidPayloadRes.status).toBe(400);
    expect(invalidPayloadRes.body).toEqual({ error: 'invalid_payload' });

    // Bad signature
    const badSigRes = await sendSignedWebhook(app, buildPullRequestPayload(), {
      signatureOverride: 'sha256=' + '0'.repeat(64),
    });
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.body).toEqual({ error: 'invalid_signature' });

    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('returns 500 and preserves submission/candidate when enqueue rejects, then succeeds after recovery', async () => {
    await createRegisteredChallenge();
    const enqueueMock = vi
      .fn<SubmissionEnqueuer['enqueue']>()
      .mockRejectedValueOnce(new Error('Redis connection refused'))
      .mockResolvedValueOnce(undefined);

    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
      },
    });

    const payload = buildPullRequestPayload();
    const failedRes = await sendSignedWebhook(app, payload);
    expect(failedRes.status).toBe(500);
    expect(failedRes.body).toEqual({ error: 'internal_error' });

    const submissions = await db.submission.findMany();
    const candidates = await db.candidate.findMany();
    expect(submissions).toHaveLength(1);
    expect(candidates).toHaveLength(1);
    const submissionId = submissions[0].id;

    const recoveredRes = await sendSignedWebhook(app, payload);
    expect(recoveredRes.status).toBe(202);
    expect(recoveredRes.body).toEqual({ status: 'accepted' });

    expect(enqueueMock).toHaveBeenCalledTimes(2);
    expect(enqueueMock).toHaveBeenNthCalledWith(1, submissionId);
    expect(enqueueMock).toHaveBeenNthCalledWith(2, submissionId);
    expect(await db.submission.findMany()).toHaveLength(1);
  });

  it('logs enqueue errors and acceptances without payload data, username, repo name, Redis URL, or signature', async () => {
    await createRegisteredChallenge();
    const { logger, entries } = createCapturingLogger();
    const fakeRedisUrl = 'redis://super-secret-user:super-secret-pass@redis.internal:6379/15';
    const enqueueMock = vi
      .fn<SubmissionEnqueuer['enqueue']>()
      .mockRejectedValueOnce(new Error(`Connection failed for ${fakeRedisUrl}`))
      .mockResolvedValueOnce(undefined);

    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger,
        queue: { enqueue: enqueueMock },
      },
    });

    const payload = buildPullRequestPayload({
      login: 'sensitive-candidate-login',
      repoFullName: REGISTERED_REPO,
    });
    const rawBody = JSON.stringify(payload);
    const sig = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')}`;

    const failedRes = await sendSignedWebhook(app, payload, { signatureOverride: sig });
    expect(failedRes.status).toBe(500);

    const okRes = await sendSignedWebhook(app, payload, { signatureOverride: sig });
    expect(okRes.status).toBe(202);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain('sensitive-candidate-login');
    expect(serializedLogs).not.toContain(REGISTERED_REPO);
    expect(serializedLogs).not.toContain('Sensitive PR Title Marker');
    expect(serializedLogs).not.toContain('feature/sensitive-branch-marker');
    expect(serializedLogs).not.toContain(DEFAULT_SHA);
    expect(serializedLogs).not.toContain(fakeRedisUrl);
    expect(serializedLogs).not.toContain('super-secret-pass');
    expect(serializedLogs).not.toContain(sig);
    expect(serializedLogs).not.toContain(WEBHOOK_SECRET);
  });

  it('enqueues a real job in Redis whose id matches the stored submission id', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: testQueue,
      },
    });

    const res = await sendSignedWebhook(app, buildPullRequestPayload());
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });

    const submissions = await db.submission.findMany();
    expect(submissions).toHaveLength(1);
    const submissionId = submissions[0].id;

    const jobs = await testQueue.queue.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(submissionId);
    expect(jobs[0]?.data).toEqual({ submissionId });
  });

  it('returns 500 promptly and keeps stored submission when Redis is unreachable without logging the Redis URL', async () => {
    await createRegisteredChallenge();

    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const closedPort = typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    const unreachableUrl = `redis://secret-user:secret-pass@127.0.0.1:${closedPort}/15`;
    const unreachableQueue = createSubmissionQueue({ redisUrl: unreachableUrl });
    const { logger, entries } = createCapturingLogger();

    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger,
        queue: unreachableQueue,
      },
    });

    try {
      const startedAt = Date.now();
      const res = await sendSignedWebhook(app, buildPullRequestPayload());
      const elapsedMs = Date.now() - startedAt;

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'internal_error' });
      expect(elapsedMs).toBeLessThan(3000);

      const submissions = await db.submission.findMany();
      expect(submissions).toHaveLength(1);

      const serializedLogs = JSON.stringify(entries);
      expect(serializedLogs).not.toContain(unreachableUrl);
      expect(serializedLogs).not.toContain('secret-pass');
      expect(JSON.stringify(res.body)).not.toContain(unreachableUrl);
    } finally {
      await unreachableQueue.close();
    }
  });
});
