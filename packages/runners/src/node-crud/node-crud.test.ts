import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxRunner } from '@grader/sandbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPORT_MARKER, createNodeCrudRunner, parseHarnessReport } from '../index.js';
import { runHarness } from '../../../../challenges/node-crud/harness/harness.js';

const HARNESS_DIR = fileURLToPath(
  new URL('../../../../challenges/node-crud/harness', import.meta.url),
);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

interface MiniServerOptions {
  noValidation?: boolean;
  createStatus500?: boolean;
  noCors?: boolean;
  trustClientId?: boolean;
  fixedList?: boolean;
  unknownRoute200?: boolean;
  crashOnBadJson?: boolean;
  stackLeak?: boolean;
  hang?: boolean;
  hugeBody?: boolean;
  canary?: string;
  onCreateBody?: (body: Record<string, unknown>) => void;
}

function startMiniServer(
  opts: MiniServerOptions = {},
): Promise<{ port: number; close: () => Promise<void> }> {
  const store = new Map<string, { id: string; name: string; age: number; hobbies: string[] }>();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (opts.hang) {
      return;
    }

    if (opts.canary) {
      res.setHeader('X-Canary-Header', opts.canary);
    }

    if (!opts.noCors) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = req.url || '/';

      if (opts.hugeBody && req.method === 'GET' && url === '/person') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(`[${'"x",'.repeat(25_000)}"end"]`);
        return;
      }

      if (opts.fixedList && url.startsWith('/person')) {
        const fixed = {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Fixed',
          age: 25,
          hobbies: ['fixed'],
        };
        res.statusCode = req.method === 'POST' ? 201 : 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(req.method === 'GET' && url === '/person' ? [fixed] : fixed));
        return;
      }

      const sendJson = (status: number, data: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
      };

      const sendError = (status: number, code: string): void => {
        const payload: Record<string, unknown> = { error: opts.canary ?? code };
        if (opts.stackLeak) {
          payload.stack = 'Error: leak\n    at handler (/app/node_modules/express/index.js:42:10)';
        }
        sendJson(status, payload);
      };

      let parsedBody: Record<string, unknown> | null = null;
      if (req.method === 'POST' || req.method === 'PUT') {
        try {
          parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          if (opts.crashOnBadJson) {
            res.destroy();
            server.close();
            return;
          }
          sendError(400, 'invalid_json');
          return;
        }
      }

      if (req.method === 'GET' && url === '/person') {
        const list = Array.from(store.values());
        if (opts.canary && list.length === 0) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end('[]');
          return;
        }
        sendJson(200, list);
        return;
      }

      if (req.method === 'POST' && url === '/person') {
        const body = parsedBody ?? {};
        opts.onCreateBody?.(body);
        const valid =
          typeof body.name === 'string' &&
          body.name.trim().length > 0 &&
          typeof body.age === 'number' &&
          Number.isFinite(body.age) &&
          Array.isArray(body.hobbies) &&
          body.hobbies.every((h) => typeof h === 'string');

        if (!opts.noValidation && !valid) {
          sendError(400, 'validation_error');
          return;
        }
        if (opts.createStatus500) {
          sendError(500, 'create_failed');
          return;
        }

        const id = opts.trustClientId && typeof body.id === 'string' ? body.id : randomUUID();
        const person = {
          id,
          name: typeof body.name === 'string' ? body.name : '',
          age: Number(body.age ?? 0),
          hobbies: Array.isArray(body.hobbies) ? (body.hobbies as string[]) : [],
        };
        store.set(id, person);
        sendJson(201, person);
        return;
      }

      const match = /^\/person\/([^/]+)$/.exec(url);
      if (match) {
        const id = match[1];
        if (!UUID_REGEX.test(id)) {
          sendError(400, 'invalid_uuid');
          return;
        }
        if (req.method === 'GET') {
          const item = store.get(id);
          if (!item) {
            sendError(404, 'not_found');
            return;
          }
          sendJson(200, item);
          return;
        }
        if (req.method === 'PUT') {
          if (!store.has(id)) {
            sendError(404, 'not_found');
            return;
          }
          const body = parsedBody ?? {};
          const updated = {
            id,
            name: typeof body.name === 'string' ? body.name : '',
            age: Number(body.age ?? 0),
            hobbies: Array.isArray(body.hobbies) ? (body.hobbies as string[]) : [],
          };
          store.set(id, updated);
          sendJson(200, updated);
          return;
        }
        if (req.method === 'DELETE') {
          if (!store.delete(id)) {
            sendError(404, 'not_found');
            return;
          }
          res.statusCode = 204;
          res.end();
          return;
        }
      }

      if (opts.unknownRoute200) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.end('<html><body>OK</body></html>');
        return;
      }
      sendError(404, 'route_not_found');
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolvePromise({
        port,
        close: () =>
          new Promise<void>((resClose) => {
            server.closeAllConnections?.();
            server.close(() => resClose());
          }),
      });
    });
  });
}

describe('node-crud harness and runner unit tests', () => {
  let tmpRoot: string;

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'node-crud-unit-'));
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('passes all tests against a correct mini server and run.js prints exactly one report line', async () => {
    const srv = await startMiniServer();
    try {
      const report = await runHarness({
        port: srv.port,
        expectedPort: srv.port,
        random: makeSeededRandom(12345),
      });

      expect(report.serverReady).toBe(true);
      expect(report.port).toBe(srv.port);
      expect(report.tests.every((t) => t.status === 'passed')).toBe(true);

      const childOut = await new Promise<{ code: number | null; stdout: string }>(
        (resolveChild) => {
          const child = spawn(process.execPath, [join(HARNESS_DIR, 'run.js')], {
            env: {
              ...process.env,
              HARNESS_PORT: String(srv.port),
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          child.once('close', (code) => resolveChild({ code, stdout }));
        },
      );

      expect(childOut.code).toBe(0);
      const nonEmptyLines = childOut.stdout.trim().split('\n');
      expect(nonEmptyLines).toHaveLength(1);
      expect(nonEmptyLines[0].startsWith(`${REPORT_MARKER} `)).toBe(true);

      const parsed = parseHarnessReport(childOut.stdout);
      expect(parsed.serverReady).toBe(true);
      expect(parsed.tests.every((t) => t.status === 'passed')).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it.each<[string, MiniServerOptions, string[]]>([
    [
      'invalid input accepted',
      { noValidation: true },
      [
        'validation-missing-name',
        'validation-age-not-number',
        'validation-hobbies-not-array',
        'validation-hobbies-not-strings',
      ],
    ],
    [
      'create returns 500',
      { createStatus500: true },
      [
        'create-person',
        'create-empty-hobbies',
        'server-generates-id',
        'get-person-by-id',
        'list-contains-created',
        'update-person',
        'delete-person',
      ],
    ],
    ['no CORS headers', { noCors: true }, ['cors-simple', 'cors-preflight']],
    ['client id trusted', { trustClientId: true }, ['server-generates-id']],
    [
      'always the same fixed list',
      { fixedList: true },
      [
        'create-person',
        'create-empty-hobbies',
        'server-generates-id',
        'get-person-by-id',
        'list-contains-created',
        'update-person',
        'delete-person',
        'validation-missing-name',
        'validation-age-not-number',
        'validation-hobbies-not-array',
        'validation-hobbies-not-strings',
        'get-unknown-person',
        'update-unknown-person',
        'delete-unknown-person',
        'invalid-uuid',
        'malformed-json',
      ],
    ],
    ['unknown route returns 200', { unknownRoute200: true }, ['unknown-route']],
    [
      'malformed JSON crashes the process',
      { crashOnBadJson: true },
      [
        'malformed-json',
        'cors-simple',
        'get-unknown-person',
        'update-unknown-person',
        'delete-unknown-person',
        'invalid-uuid',
        'cors-preflight',
        'json-content-type',
      ],
    ],
    ['stack trace in errors', { stackLeak: true }, ['no-stack-leak']],
  ])(
    'fails only the expected tests for mini-server defect: %s',
    async (_label, opts, expectedFailed) => {
      const srv = await startMiniServer(opts);
      try {
        const report = await runHarness({
          port: srv.port,
          expectedPort: srv.port,
          random: makeSeededRandom(99),
        });

        const failedIds = report.tests
          .filter((t) => t.status !== 'passed')
          .map((t) => t.id)
          .sort();
        expect(failedIds).toEqual([...expectedFailed].sort());
      } finally {
        await srv.close();
      }
    },
  );

  it('handles request timeouts and skips remaining tests with budget_exceeded within total budget', async () => {
    const srv = await startMiniServer({ hang: true });
    try {
      const started = Date.now();
      const report = await runHarness({
        port: srv.port,
        expectedPort: srv.port,
        requestTimeoutMs: 120,
        totalBudgetMs: 400,
      });
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(2000);
      expect(report.tests.some((t) => t.code === 'timeout')).toBe(true);
      expect(report.tests.some((t) => t.status === 'skipped' && t.code === 'budget_exceeded')).toBe(
        true,
      );
      expect(parseHarnessReport(`${REPORT_MARKER} ${JSON.stringify(report)}`)).toEqual(report);
    } finally {
      await srv.close();
    }
  });

  it('yields body_too_large for responses over 65536 bytes', async () => {
    const srv = await startMiniServer({ hugeBody: true });
    try {
      const report = await runHarness({
        port: srv.port,
        expectedPort: srv.port,
        random: makeSeededRandom(42),
      });

      const listTest = report.tests.find((t) => t.id === 'list-persons');
      expect(listTest?.status).toBe('failed');
      expect(listTest?.code).toBe('body_too_large');
    } finally {
      await srv.close();
    }
  });

  it('never includes server response bodies or headers in any report field', async () => {
    const canary = 'CANARY_SERVER_ECHO_9941';
    const srv = await startMiniServer({ canary, stackLeak: true });
    try {
      const report = await runHarness({
        port: srv.port,
        expectedPort: srv.port,
        random: makeSeededRandom(7),
      });
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(canary);
    } finally {
      await srv.close();
    }
  });

  it('sends different random names and ages across different seeds', async () => {
    const seenA: Array<{ name: unknown; age: unknown }> = [];
    const seenB: Array<{ name: unknown; age: unknown }> = [];

    const srvA = await startMiniServer({
      onCreateBody: (b) => seenA.push({ name: b.name, age: b.age }),
    });
    const srvB = await startMiniServer({
      onCreateBody: (b) => seenB.push({ name: b.name, age: b.age }),
    });

    try {
      await runHarness({ port: srvA.port, expectedPort: srvA.port, random: makeSeededRandom(1) });
      await runHarness({ port: srvB.port, expectedPort: srvB.port, random: makeSeededRandom(2) });
      expect(seenA[0]).not.toEqual(seenB[0]);
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  describe('static findings and workspace hygiene', () => {
    function makeDummySandbox(): SandboxRunner {
      return {
        run() {
          return Promise.reject(new Error('should not be called'));
        },
        startContainer() {
          return Promise.reject(new Error('should not be called'));
        },
        runWithServer() {
          return Promise.resolve({
            harness: {
              exitCode: 0,
              signal: null,
              timedOut: false,
              oomKilled: false,
              outputTruncated: false,
              stdout: `${REPORT_MARKER} ${JSON.stringify({
                schemaVersion: 1,
                harness: { id: 'node-crud', version: '1.0.0' },
                port: 3000,
                serverReady: true,
                readyMs: 10,
                tests: [],
              })}\n`,
              stderr: '',
              durationMs: 10,
            },
            server: {
              exitedEarly: false,
              exitCode: 0,
              oomKilled: false,
              logs: '',
              logsTruncated: false,
            },
          });
        },
        verifySupport() {
          return Promise.resolve();
        },
        removeStaleSandboxes() {
          return Promise.resolve(0);
        },
      };
    }

    it('removes committed node_modules (and symlinks) and records committed_node_modules', async () => {
      const ws = mkdtempSync(join(tmpRoot, 'ws-nm-'));
      mkdirSync(join(ws, 'node_modules/evil'), { recursive: true });
      writeFileSync(join(ws, 'node_modules/evil/index.js'), '');
      writeFileSync(join(ws, 'index.js'), 'console.log(1);');
      writeFileSync(join(ws, 'package.json'), '{"dependencies":{"express":"^4.21.2"}}');

      const runner = createNodeCrudRunner({
        sandbox: makeDummySandbox(),
        harnessDir: HARNESS_DIR,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
        imageExists: () => Promise.resolve(true),
      });

      const res = await runner.run({ workspaceDir: ws });
      expect(existsSync(join(ws, 'node_modules'))).toBe(false);
      expect(res.findings.some((f) => f.code === 'committed_node_modules')).toBe(true);

      const wsLink = mkdtempSync(join(tmpRoot, 'ws-nmlink-'));
      const target = mkdtempSync(join(tmpRoot, 'nm-target-'));
      symlinkSync(target, join(wsLink, 'node_modules'));
      writeFileSync(join(wsLink, 'index.js'), 'console.log(1);');

      const resLink = await runner.run({ workspaceDir: wsLink });
      expect(existsSync(join(wsLink, 'node_modules'))).toBe(false);
      expect(existsSync(target)).toBe(true);
      expect(resLink.findings.some((f) => f.code === 'committed_node_modules')).toBe(true);
    });

    it('reports extra dependencies capped at 5 valid names and drops hostile names', async () => {
      const ws = mkdtempSync(join(tmpRoot, 'ws-extra-'));
      writeFileSync(join(ws, 'index.js'), 'console.log(1);');
      writeFileSync(
        join(ws, 'package.json'),
        JSON.stringify({
          dependencies: {
            express: '^4.21.2',
            lodash: '1.0.0',
            'bad;rm -rf /': '1.0.0',
            axios: '1.0.0',
            chalk: '1.0.0',
          },
          devDependencies: {
            vitest: '1.0.0',
            prettier: '1.0.0',
            eslint: '1.0.0',
          },
        }),
      );

      const runner = createNodeCrudRunner({
        sandbox: makeDummySandbox(),
        harnessDir: HARNESS_DIR,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
        imageExists: () => Promise.resolve(true),
      });

      const res = await runner.run({ workspaceDir: ws });
      const extra = res.findings.find((f) => f.code === 'extra_dependency');
      expect(extra).toBeDefined();
      expect(extra?.items).toHaveLength(5);
      expect(extra?.items).not.toContain('bad;rm -rf /');
    });

    it('returns completed with report null and missing_entry when index.js is missing', async () => {
      const ws = mkdtempSync(join(tmpRoot, 'ws-noentry-'));
      writeFileSync(join(ws, 'package.json'), '{"dependencies":{"express":"^4.21.2"}}');

      const runner = createNodeCrudRunner({
        sandbox: makeDummySandbox(),
        harnessDir: HARNESS_DIR,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
        imageExists: () => Promise.resolve(true),
      });

      const res = await runner.run({ workspaceDir: ws });
      expect(res.outcome).toBe('completed');
      expect(res.report).toBeNull();
      expect(res.findings.some((f) => f.code === 'missing_entry')).toBe(true);
    });

    it('does not crash on oversized or invalid package.json and never executes package scripts', async () => {
      const wsBadJson = mkdtempSync(join(tmpRoot, 'ws-badjson-'));
      writeFileSync(join(wsBadJson, 'index.js'), 'console.log(1);');
      writeFileSync(join(wsBadJson, 'package.json'), '{not-json');

      const wsBig = mkdtempSync(join(tmpRoot, 'ws-bigjson-'));
      const marker = join(wsBig, 'script-ran');
      writeFileSync(join(wsBig, 'index.js'), 'console.log(1);');
      writeFileSync(
        join(wsBig, 'package.json'),
        JSON.stringify({
          scripts: {
            start: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
            prestart: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
          },
          padding: 'x'.repeat(270 * 1024),
        }),
      );

      let serverCommand: string[] = [];
      const sandbox: SandboxRunner = {
        ...makeDummySandbox(),
        async runWithServer(input) {
          serverCommand = input.server.command;
          return makeDummySandbox().runWithServer(input);
        },
      };

      const runner = createNodeCrudRunner({
        sandbox,
        harnessDir: HARNESS_DIR,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
        imageExists: () => Promise.resolve(true),
      });

      const resBad = await runner.run({ workspaceDir: wsBadJson });
      expect(resBad.outcome).toBe('completed');

      const resBig = await runner.run({ workspaceDir: wsBig });
      expect(resBig.outcome).toBe('completed');
      expect(serverCommand).toEqual(['node', 'index.js']);
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe('result mapping with fake sandbox', () => {
    function runWithFakeSandboxResult(
      fakeResult: Awaited<ReturnType<SandboxRunner['runWithServer']>>,
    ) {
      const ws = mkdtempSync(join(tmpRoot, 'ws-map-'));
      writeFileSync(join(ws, 'index.js'), 'console.log(1);');
      const sandbox: SandboxRunner = {
        run() {
          return Promise.reject(new Error('unused'));
        },
        startContainer() {
          return Promise.reject(new Error('unused'));
        },
        runWithServer() {
          return Promise.resolve(fakeResult);
        },
        verifySupport() {
          return Promise.resolve();
        },
        removeStaleSandboxes() {
          return Promise.resolve(0);
        },
      };
      const runner = createNodeCrudRunner({
        sandbox,
        harnessDir: HARNESS_DIR,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
        imageExists: () => Promise.resolve(true),
      });
      return runner.run({ workspaceDir: ws });
    }

    it('maps timed-out harness to outcome timed_out and harness_timeout and omits server logs', async () => {
      const logCanary = 'CANARY_SERVER_LOG_TIMED_OUT';
      const res = await runWithFakeSandboxResult({
        harness: {
          exitCode: null,
          signal: 'SIGKILL',
          timedOut: true,
          oomKilled: false,
          outputTruncated: false,
          stdout: '',
          stderr: '',
          durationMs: 90_000,
        },
        server: {
          exitedEarly: false,
          exitCode: null,
          oomKilled: false,
          logs: logCanary,
          logsTruncated: false,
        },
      });
      expect(res.outcome).toBe('timed_out');
      expect(res.findings.some((f) => f.code === 'harness_timeout')).toBe(true);
      expect(JSON.stringify(res)).not.toContain(logCanary);
    });

    it('maps early server exit to server_exited_early and omits server logs', async () => {
      const logCanary = 'CANARY_SERVER_LOG_EARLY';
      const res = await runWithFakeSandboxResult({
        harness: null,
        server: {
          exitedEarly: true,
          exitCode: 1,
          oomKilled: false,
          logs: logCanary,
          logsTruncated: false,
        },
      });
      expect(res.outcome).toBe('completed');
      expect(res.report).toBeNull();
      expect(res.findings.some((f) => f.code === 'server_exited_early')).toBe(true);
      expect(res.findings.some((f) => f.code === 'harness_failed')).toBe(true);
      expect(JSON.stringify(res)).not.toContain(logCanary);
    });

    it('maps server oomKilled to server_out_of_memory', async () => {
      const res = await runWithFakeSandboxResult({
        harness: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          oomKilled: false,
          outputTruncated: false,
          stdout: `${REPORT_MARKER} ${JSON.stringify({
            schemaVersion: 1,
            harness: { id: 'node-crud', version: '1.0.0' },
            port: 3000,
            serverReady: true,
            readyMs: 10,
            tests: [],
          })}\n`,
          stderr: '',
          durationMs: 100,
        },
        server: {
          exitedEarly: false,
          exitCode: 137,
          oomKilled: true,
          logs: 'oom',
          logsTruncated: false,
        },
      });
      expect(res.findings.some((f) => f.code === 'server_out_of_memory')).toBe(true);
    });

    it('maps harness crash to harness_failed with report null', async () => {
      const res = await runWithFakeSandboxResult({
        harness: {
          exitCode: 1,
          signal: null,
          timedOut: false,
          oomKilled: false,
          outputTruncated: false,
          stdout: 'crash',
          stderr: 'err',
          durationMs: 20,
        },
        server: {
          exitedEarly: false,
          exitCode: 0,
          oomKilled: false,
          logs: '',
          logsTruncated: false,
        },
      });
      expect(res.outcome).toBe('completed');
      expect(res.report).toBeNull();
      expect(res.findings.some((f) => f.code === 'harness_failed')).toBe(true);
    });

    it('maps wrong port to wrong_port finding', async () => {
      const res = await runWithFakeSandboxResult({
        harness: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          oomKilled: false,
          outputTruncated: false,
          stdout: `${REPORT_MARKER} ${JSON.stringify({
            schemaVersion: 1,
            harness: { id: 'node-crud', version: '1.0.0' },
            port: 4000,
            serverReady: true,
            readyMs: 10,
            tests: [],
          })}\n`,
          stderr: '',
          durationMs: 50,
        },
        server: {
          exitedEarly: false,
          exitCode: 0,
          oomKilled: false,
          logs: '',
          logsTruncated: false,
        },
      });
      expect(res.findings.some((f) => f.code === 'wrong_port')).toBe(true);
    });

    it('maps serverReady false to server_not_listening finding', async () => {
      const res = await runWithFakeSandboxResult({
        harness: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          oomKilled: false,
          outputTruncated: false,
          stdout: `${REPORT_MARKER} ${JSON.stringify({
            schemaVersion: 1,
            harness: { id: 'node-crud', version: '1.0.0' },
            port: null,
            serverReady: false,
            readyMs: null,
            tests: [],
          })}\n`,
          stderr: '',
          durationMs: 50,
        },
        server: {
          exitedEarly: false,
          exitCode: 0,
          oomKilled: false,
          logs: '',
          logsTruncated: false,
        },
      });
      expect(res.findings.some((f) => f.code === 'server_not_listening')).toBe(true);
    });
  });
});
