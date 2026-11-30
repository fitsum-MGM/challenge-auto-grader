import { createHmac } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const WEBHOOK_SECRET = 'pr-webhook-test-secret-at-least-32-chars';
const DEFAULT_SHA_1 = '1111111111111111111111111111111111111111';
const DEFAULT_SHA_2 = '2222222222222222222222222222222222222222';
const REGISTERED_REPO = 'example-org/node-crud-challenge';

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
    number: overrides?.number ?? 42,
    pull_request: {
      title: 'Ignored PR title',
      head: {
        ref: 'feature/ignored-branch',
        sha: overrides?.sha ?? DEFAULT_SHA_1,
      },
      user: {
        login: overrides?.login ?? 'alice-dev',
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
    .set('X-GitHub-Delivery', options?.deliveryId ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    .set('X-Hub-Signature-256', sig)
    .send(rawBody);
}

describe('POST /webhooks/github pull_request integration', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function createRegisteredChallenge(repo = REGISTERED_REPO) {
    return db.challenge.create({
      data: {
        name: 'Node CRUD Challenge',
        repo,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
  }

  it('creates one candidate and one queued submission for an opened event on a registered repo', async () => {
    const challenge = await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const res = await sendSignedWebhook(app, buildPullRequestPayload());

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });

    const candidates = await db.candidate.findMany();
    const submissions = await db.submission.findMany();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.githubUsername).toBe('alice-dev');
    expect(candidates[0]?.displayName).toBeNull();

    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.status).toBe('queued');
    expect(submissions[0]?.prNumber).toBe(42);
    expect(submissions[0]?.commitSha).toBe(DEFAULT_SHA_1);
    expect(submissions[0]?.challengeId).toBe(challenge.id);
    expect(submissions[0]?.candidateId).toBe(candidates[0]?.id);
  });

  it('is idempotent when the exact same event is delivered twice', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const payload = buildPullRequestPayload();

    const first = await sendSignedWebhook(app, payload);
    const second = await sendSignedWebhook(app, payload);

    expect(first.status).toBe(202);
    expect(first.body).toEqual({ status: 'accepted' });
    expect(second.status).toBe(202);
    expect(second.body).toEqual({ status: 'accepted' });

    expect(await db.candidate.count()).toBe(1);
    expect(await db.submission.count()).toBe(1);
  });

  it('handles 20 concurrent identical events with 202 and creates one candidate and one submission', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const payload = buildPullRequestPayload({ login: 'ConcurrentUser' });

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => sendSignedWebhook(app, payload)),
    );

    for (const res of responses) {
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'accepted' });
    }

    expect(await db.candidate.count()).toBe(1);
    expect(await db.submission.count()).toBe(1);
  });

  it('creates a second submission on synchronize with a new sha and ignores duplicate sha on reopened', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const opened = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ action: 'opened', sha: DEFAULT_SHA_1 }),
    );
    const synchronized = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ action: 'synchronize', sha: DEFAULT_SHA_2 }),
    );
    const reopened = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ action: 'reopened', sha: DEFAULT_SHA_1 }),
    );

    expect(opened.status).toBe(202);
    expect(synchronized.status).toBe(202);
    expect(reopened.status).toBe(202);

    expect(await db.candidate.count()).toBe(1);
    expect(await db.submission.count()).toBe(2);
  });

  it('returns 202 ignored and stores nothing for closed, labeled, and edited actions', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    for (const action of ['closed', 'labeled', 'edited']) {
      const res = await sendSignedWebhook(app, buildPullRequestPayload({ action }));
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ status: 'ignored' });
    }

    expect(await db.candidate.count()).toBe(0);
    expect(await db.submission.count()).toBe(0);
  });

  it('returns 202 ignored and creates no candidate or submission for an unregistered repository', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const res = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ repoFullName: 'other-org/unknown-repo' }),
    );

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await db.candidate.count()).toBe(0);
    expect(await db.submission.count()).toBe(0);
  });

  it('matches repository full_name case-insensitively', async () => {
    const challenge = await createRegisteredChallenge('example-org/node-crud-challenge');
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const res = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ repoFullName: 'Example-Org/Node-CRUD-Challenge' }),
    );

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });

    const submissions = await db.submission.findMany();
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.challengeId).toBe(challenge.id);
  });

  it('normalizes candidate usernames Alice and alice to a single lowercase candidate', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const res1 = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ login: 'Alice', sha: DEFAULT_SHA_1 }),
    );
    const res2 = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ login: 'alice', sha: DEFAULT_SHA_2 }),
    );

    expect(res1.status).toBe(202);
    expect(res2.status).toBe(202);

    const candidates = await db.candidate.findMany();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.githubUsername).toBe('alice');
    expect(await db.submission.count()).toBe(2);
  });

  it('returns 400 invalid_payload and stores nothing for invalid payload shapes and field values', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const invalidPayloads: unknown[] = [
      { action: 'opened', number: 1, repository: { full_name: REGISTERED_REPO } },
      buildPullRequestPayload({ sha: 'a'.repeat(39) }),
      buildPullRequestPayload({ sha: 'A'.repeat(40) }),
      buildPullRequestPayload({ sha: `g${'a'.repeat(39)}` }),
      buildPullRequestPayload({ login: 'alice smith' }),
      buildPullRequestPayload({ login: 'alice;rm' }),
      buildPullRequestPayload({ login: '../alice' }),
      buildPullRequestPayload({ login: 'a'.repeat(40) }),
      buildPullRequestPayload({ repoFullName: 'example-org/../secret' }),
      buildPullRequestPayload({ number: 0 }),
      buildPullRequestPayload({ number: -5 }),
      buildPullRequestPayload({ number: '42' }),
    ];

    for (const payload of invalidPayloads) {
      const res = await sendSignedWebhook(app, payload);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_payload' });
    }

    expect(await db.candidate.count()).toBe(0);
    expect(await db.submission.count()).toBe(0);
  });

  it('rejects hostile strings (shell metacharacters, SQL quotes, 10 kB login) with 400 and stores nothing', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const hostilePayloads: unknown[] = [
      buildPullRequestPayload({ login: '$(whoami)' }),
      buildPullRequestPayload({ login: "'; DROP TABLE submissions;--" }),
      buildPullRequestPayload({ login: 'a'.repeat(10 * 1024) }),
      buildPullRequestPayload({ repoFullName: 'org/repo`id`' }),
    ];

    for (const payload of hostilePayloads) {
      const res = await sendSignedWebhook(app, payload);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_payload' });
    }

    expect(await db.candidate.count()).toBe(0);
    expect(await db.submission.count()).toBe(0);
  });

  it('returns 202 ignored and stores nothing for bot authors (type Bot or [bot] suffix)', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const botByType = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ login: 'ci-helper', userType: 'Bot' }),
    );
    const botBySuffix = await sendSignedWebhook(
      app,
      buildPullRequestPayload({ login: 'dependabot[bot]', userType: 'User' }),
    );

    expect(botByType.status).toBe(202);
    expect(botByType.body).toEqual({ status: 'ignored' });
    expect(botBySuffix.status).toBe(202);
    expect(botBySuffix.body).toEqual({ status: 'ignored' });

    expect(await db.candidate.count()).toBe(0);
    expect(await db.submission.count()).toBe(0);
  });

  it('returns 500 internal_error when submission intake fails and succeeds on redelivery', async () => {
    await createRegisteredChallenge();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const payload = buildPullRequestPayload();

    const createSpy = vi
      .spyOn(db.submission, 'create')
      .mockRejectedValueOnce(new Error('simulated db failure'));

    const failed = await sendSignedWebhook(app, payload);
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: 'internal_error' });
    expect(await db.submission.count()).toBe(0);

    createSpy.mockRestore();

    const redelivery = await sendSignedWebhook(app, payload);
    expect(redelivery.status).toBe(202);
    expect(redelivery.body).toEqual({ status: 'accepted' });
    expect(await db.submission.count()).toBe(1);
  });

  it('never logs candidate login, repository name, signature, or secret', async () => {
    await createRegisteredChallenge();
    const { logger, entries } = createCapturingLogger();
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger },
    });
    const login = 'sensitive-candidate-login';
    const payload = buildPullRequestPayload({ login });
    const rawBody = JSON.stringify(payload);
    const sig = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')}`;

    const res = await sendSignedWebhook(app, rawBody, { signatureOverride: sig });
    expect(res.status).toBe(202);

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(login);
    expect(serialized).not.toContain(REGISTERED_REPO);
    expect(serialized).not.toContain(sig);
    expect(serialized).not.toContain(WEBHOOK_SECRET);
  });

  it('still returns 401 for bad signatures and 200 for ping', async () => {
    const app = createApp({
      webhook: { db, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const badSig = await sendSignedWebhook(app, buildPullRequestPayload(), {
      signatureOverride: `sha256=${'0'.repeat(64)}`,
    });
    expect(badSig.status).toBe(401);
    expect(badSig.body).toEqual({ error: 'invalid_signature' });

    const ping = await sendSignedWebhook(
      app,
      { zen: 'Keep it logically awesome.' },
      { event: 'ping' },
    );
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({ status: 'pong' });
  });
});
