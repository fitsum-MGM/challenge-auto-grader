import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSandboxRunner, type SandboxRunner } from './index.js';

const execFileAsync = promisify(execFile);
const IMAGE = 'node:26-slim';

describe.runIf(process.env.SANDBOX_TESTS === '1')('sandbox Docker integration tests', () => {
  let rootDir: string;
  let workspaceDir: string;
  let runner: SandboxRunner;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'sandbox-docker-root-'));
    workspaceDir = join(rootDir, 'ws');
    mkdtempSync(join(rootDir, 'unused'));
    // Create workspace directory under rootDir
    rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = mkdtempSync(join(rootDir, 'ws-'));
    runner = createSandboxRunner({ root: rootDir });
  });

  afterEach(async () => {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-aq',
      '--filter',
      'label=grader.sandbox=1',
    ]);
    expect(stdout.trim()).toBe('');
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('runs a trivial node command and returns exitCode 0 and stdout', async () => {
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', "console.log('hi')"],
      workspaceDir,
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('hi\n');
    expect(res.timedOut).toBe(false);
    expect(res.oomKilled).toBe(false);
  });

  it('reports non-zero exit code and captures stderr', async () => {
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', "console.error('boom'); process.exit(7);"],
      workspaceDir,
    });

    expect(res.exitCode).toBe(7);
    expect(res.stderr).toContain('boom');
  });

  it('times out an infinite loop within 5 seconds', async () => {
    const startedAt = Date.now();
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', 'while(true){}'],
      workspaceDir,
      limits: { timeoutMs: 1500 },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(res.timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('blocks network connections and DNS resolution inside the container', async () => {
    const script = `
      const net = require('node:net');
      const dns = require('node:dns/promises');
      (async () => {
        let dnsFailed = false;
        try { await dns.lookup('example.com'); } catch { dnsFailed = true; }
        const netFailed = await new Promise((resolve) => {
          const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 1000 });
          s.on('error', () => resolve(true));
          s.on('timeout', () => { s.destroy(); resolve(true); });
          s.on('connect', () => { s.destroy(); resolve(false); });
        });
        console.log(JSON.stringify({ dnsFailed, netFailed }));
      })();
    `;
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', script],
      workspaceDir,
    });

    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({ dnsFailed: true, netFailed: true });
  });

  it('enforces read-only /workspace and / and bounded writable /tmp', async () => {
    const script = `
      const fs = require('node:fs');
      function tryWrite(path, bytes) {
        try {
          fs.writeFileSync(path, Buffer.alloc(bytes));
          return true;
        } catch {
          return false;
        }
      }
      const ws = tryWrite('/workspace/test.txt', 10);
      const rootFs = tryWrite('/test.txt', 10);
      const tmpOk = tryWrite('/tmp/ok.txt', 1024);
      const tmpTooBig = tryWrite('/tmp/too-big.bin', 12 * 1024 * 1024);
      console.log(JSON.stringify({ ws, rootFs, tmpOk, tmpTooBig }));
    `;
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', script],
      workspaceDir,
      limits: { tmpfsMb: 8 },
    });

    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      ws: false,
      rootFs: false,
      tmpOk: true,
      tmpTooBig: false,
    });
  });

  it('runs as UID 65534 with zero effective capabilities', async () => {
    const script = `
      const fs = require('node:fs');
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const capLine = status.split('\\n').find((l) => l.startsWith('CapEff:')) || '';
      console.log(JSON.stringify({ uid: process.getuid(), capEff: capLine.split(':')[1]?.trim() }));
    `;
    const res = await runner.run({
      image: IMAGE,
      command: ['node', '-e', script],
      workspaceDir,
    });

    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      uid: 65534,
      capEff: '0000000000000000',
    });
  });

  it('isolates host docker socket and host environment variables', async () => {
    process.env.SANDBOX_CANARY_HOST_SECRET = 'do-not-expose-in-container';
    try {
      const script = `
        const fs = require('node:fs');
        console.log(JSON.stringify({
          hasDockerSock: fs.existsSync('/var/run/docker.sock'),
          hasCanary: typeof process.env.SANDBOX_CANARY_HOST_SECRET !== 'undefined',
        }));
      `;
      const res = await runner.run({
        image: IMAGE,
        command: ['node', '-e', script],
        workspaceDir,
      });

      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual({
        hasDockerSock: false,
        hasCanary: false,
      });
    } finally {
      delete process.env.SANDBOX_CANARY_HOST_SECRET;
    }
  });

  it('truncates output floods at maxOutputBytes and kills the container promptly', async () => {
    const maxOutputBytes = 4096;
    const res = await runner.run({
      image: IMAGE,
      command: [
        'node',
        '-e',
        "const b = 'x'.repeat(8192); while(true) { process.stdout.write(b); }",
      ],
      workspaceDir,
      limits: { maxOutputBytes, timeoutMs: 10_000 },
    });

    expect(res.outputTruncated).toBe(true);
    const totalBytes =
      Buffer.byteLength(res.stdout, 'utf8') + Buffer.byteLength(res.stderr, 'utf8');
    expect(totalBytes).toBeLessThanOrEqual(maxOutputBytes);
    expect(res.durationMs).toBeLessThan(8000);
  });

  it('kills unbounded memory allocation with oomKilled true within timeout', async () => {
    await runner.verifySupport();
    const res = await runner.run({
      image: IMAGE,
      command: [
        'node',
        '-e',
        'const chunks = []; while (true) { chunks.push(Buffer.alloc(16 * 1024 * 1024, 1)); }',
      ],
      workspaceDir,
      limits: { memoryMb: 128, pids: 32, timeoutMs: 10_000 },
    });

    expect(res.oomKilled).toBe(true);
    expect(res.timedOut).toBe(false);
  });

  it('runs five concurrent sandboxes and returns each run its own output', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        runner.run({
          image: IMAGE,
          command: ['node', '-e', `console.log('run-${n}')`],
          workspaceDir,
        }),
      ),
    );

    expect(results.map((r) => r.stdout.trim())).toEqual([
      'run-1',
      'run-2',
      'run-3',
      'run-4',
      'run-5',
    ]);
  });

  it('removeStaleSandboxes removes labeled containers older than threshold and leaves unlabeled alone', async () => {
    const labeledName = `grader-sandbox-stale-${Date.now()}`;
    const unlabeledName = `unlabeled-keep-${Date.now()}`;

    await execFileAsync('docker', [
      'create',
      '--name',
      labeledName,
      '--label',
      'grader.sandbox=1',
      IMAGE,
      'true',
    ]);
    await execFileAsync('docker', ['create', '--name', unlabeledName, IMAGE, 'true']);

    try {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const removed = await runner.removeStaleSandboxes(1);
      expect(removed).toBeGreaterThanOrEqual(1);

      const { stdout: labeledPs } = await execFileAsync('docker', [
        'ps',
        '-aq',
        '--filter',
        `name=^/${labeledName}$`,
      ]);
      expect(labeledPs.trim()).toBe('');

      const { stdout: unlabeledPs } = await execFileAsync('docker', [
        'ps',
        '-aq',
        '--filter',
        `name=^/${unlabeledName}$`,
      ]);
      expect(unlabeledPs.trim()).not.toBe('');
    } finally {
      await execFileAsync('docker', ['rm', '-f', unlabeledName]).catch(() => undefined);
    }
  });

  it('passes preflight verification against the real Docker daemon', async () => {
    await expect(runner.verifySupport()).resolves.toBeUndefined();
  });
});
