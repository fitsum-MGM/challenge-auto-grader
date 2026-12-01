import { createHmac } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import type { SubmissionEnqueuer } from '@grader/queue';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const WEBHOOK_SECRET = 'limit-webhook-test-secret-at-least-32-chars';
const REPO_A = 'example-org/limit-challenge-a';
const REPO_B = 'example-org/limit-challenge-b';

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

function makeSha(index: number): string {
  return index.toString(16).padStart(40, '0');
}

function buildPayload(overrides?: { sha?: string; login?: string; repoFullName?: string }) {
  return {
    action: 'opened',
    number: 1,
    pull_request: {
      title: 'Sensitive Limit PR Title',
      head: {
        ref: 'feature/limit-branch',
        sha: overrides?.sha ?? makeSha(1),
      },
      user: {
        login: overrides?.login ?? 'alice-limit',
        type: 'User',
      },
    },
    repository: {
      full_name: overrides?.repoFullName ?? REPO_A,
      private: false,
    },
  };
}

function sendSigned(app: ReturnType<typeof createApp>, payload: Record<string, unknown>) {
  const rawBody = JSON.stringify(payload);
  const sig = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')}`;
  return request(app)
    .post('/webhooks/github')
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', 'pull_request')
    .set('X-GitHub-Delivery', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')
    .set('X-Hub-Signature-256', sig)
    .send(rawBody);
}

describe('POST /webhooks/github per-candidate submission limit', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function createChallenge(repo = REPO_A) {
    return db.challenge.create({
      data: {
        name: `Challenge ${repo}`,
        repo,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
  }

  it('accepts up to maxSubmissions distinct shas and ignores the next without storing or enqueueing', async () => {
    await createChallenge(REPO_A);
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 3, windowSeconds: 3600 },
      },
    });

    for (const idx of [1, 2, 3]) {
      const res = await sendSigned(app, buildPayload({ sha: makeSha(idx) }));
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'accepted' });
    }

    const fourth = await sendSigned(app, buildPayload({ sha: makeSha(4) }));
    expect(fourth.status).toBe(202);
    expect(fourth.body).toEqual({ status: 'ignored' });

    expect(await db.submission.findMany()).toHaveLength(3);
    expect(enqueueMock).toHaveBeenCalledTimes(3);
  });

  it('allows idempotent redelivery of an existing submission even after reaching the limit', async () => {
    await createChallenge(REPO_A);
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 3, windowSeconds: 3600 },
      },
    });

    for (const idx of [1, 2, 3]) {
      expect((await sendSigned(app, buildPayload({ sha: makeSha(idx) }))).body).toEqual({
        status: 'accepted',
      });
    }

    const redelivery = await sendSigned(app, buildPayload({ sha: makeSha(1) }));
    expect(redelivery.status).toBe(202);
    expect(redelivery.body).toEqual({ status: 'accepted' });

    expect(await db.submission.findMany()).toHaveLength(3);
    expect(enqueueMock).toHaveBeenCalledTimes(4);
  });

  it('does not affect a second candidate when the first candidate hits the limit', async () => {
    await createChallenge(REPO_A);
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 2, windowSeconds: 3600 },
      },
    });

    await sendSigned(app, buildPayload({ login: 'alice-one', sha: makeSha(1) }));
    await sendSigned(app, buildPayload({ login: 'alice-one', sha: makeSha(2) }));
    const aliceBlocked = await sendSigned(
      app,
      buildPayload({ login: 'alice-one', sha: makeSha(3) }),
    );
    expect(aliceBlocked.body).toEqual({ status: 'ignored' });

    const bobRes = await sendSigned(app, buildPayload({ login: 'bob-two', sha: makeSha(4) }));
    expect(bobRes.status).toBe(202);
    expect(bobRes.body).toEqual({ status: 'accepted' });
  });

  it('does not count submissions older than the configured window', async () => {
    const challenge = await createChallenge(REPO_A);
    const candidate = await db.candidate.create({ data: { githubUsername: 'alice-limit' } });
    const oldCreatedAt = new Date(Date.now() - 10_000);

    await db.submission.createMany({
      data: [
        {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 1,
          commitSha: makeSha(1),
          createdAt: oldCreatedAt,
        },
        {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: makeSha(2),
          createdAt: oldCreatedAt,
        },
      ],
    });

    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 2, windowSeconds: 2 },
      },
    });

    const res = await sendSigned(app, buildPayload({ sha: makeSha(3) }));
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });

  it('counts submissions across different registered repositories for the same candidate', async () => {
    await createChallenge(REPO_A);
    await createChallenge(REPO_B);
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 2, windowSeconds: 3600 },
      },
    });

    const resA = await sendSigned(app, buildPayload({ repoFullName: REPO_A, sha: makeSha(1) }));
    const resB = await sendSigned(app, buildPayload({ repoFullName: REPO_B, sha: makeSha(2) }));
    const resC = await sendSigned(app, buildPayload({ repoFullName: REPO_B, sha: makeSha(3) }));

    expect(resA.body).toEqual({ status: 'accepted' });
    expect(resB.body).toEqual({ status: 'accepted' });
    expect(resC.body).toEqual({ status: 'ignored' });
    expect(await db.submission.findMany()).toHaveLength(2);
    expect(enqueueMock).toHaveBeenCalledTimes(2);
  });

  it('enforces maxSubmissions 5 across 20 concurrent events with distinct commit shas', async () => {
    await createChallenge(REPO_A);
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 5, windowSeconds: 3600 },
      },
    });

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => sendSigned(app, buildPayload({ sha: makeSha(i + 1) }))),
    );

    const accepted = responses.filter((r) => (r.body as { status: string }).status === 'accepted');
    const ignored = responses.filter((r) => (r.body as { status: string }).status === 'ignored');

    expect(accepted).toHaveLength(5);
    expect(ignored).toHaveLength(15);
    expect(await db.submission.findMany()).toHaveLength(5);
    expect(enqueueMock).toHaveBeenCalledTimes(5);
  });

  it('logs limited warn with candidateId and limit but no username, repo name, signature, or payload', async () => {
    await createChallenge(REPO_A);
    const { logger, entries } = createCapturingLogger();
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db,
        secret: WEBHOOK_SECRET,
        logger,
        queue: { enqueue: enqueueMock },
        submissionLimit: { maxSubmissions: 1, windowSeconds: 3600 },
      },
    });

    await sendSigned(app, buildPayload({ login: 'secret-cand-login', sha: makeSha(1) }));
    const limitedPayload = buildPayload({ login: 'secret-cand-login', sha: makeSha(2) });
    const rawBody = JSON.stringify(limitedPayload);
    const sig = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')}`;

    const limitedRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
      .set('X-Hub-Signature-256', sig)
      .send(rawBody);

    expect(limitedRes.status).toBe(202);
    expect(limitedRes.body).toEqual({ status: 'ignored' });

    const candidate = await db.candidate.findUniqueOrThrow({
      where: { githubUsername: 'secret-cand-login' },
    });
    const warnEntry = entries.find((e) => e.level === 'warn');
    expect(warnEntry).toBeDefined();
    expect(warnEntry?.obj.candidateId).toBe(candidate.id);
    expect(warnEntry?.obj.limit).toBe(1);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain('secret-cand-login');
    expect(serializedLogs).not.toContain(REPO_A);
    expect(serializedLogs).not.toContain('Sensitive Limit PR Title');
    expect(serializedLogs).not.toContain('feature/limit-branch');
    expect(serializedLogs).not.toContain(sig);
  });
});
