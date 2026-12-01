import type { SandboxLimits, SandboxResult } from './types.js';

export type HostileFixtureId =
  | 'infinite-loop'
  | 'memory-bomb'
  | 'process-bomb'
  | 'output-flood'
  | 'network-dns'
  | 'host-files-docker-sock'
  | 'env-leak'
  | 'filesystem-writes'
  | 'privilege-checks';

export interface HostileFixtureContext {
  hostCanaryPath: string;
}

export interface HostileFixture {
  id: HostileFixtureId;
  description: string;
  limits?: SandboxLimits;
  buildCommand: (ctx: HostileFixtureContext) => string[];
  assertContainment: (result: SandboxResult) => void;
}

function parseJsonStdout<T>(result: SandboxResult): T {
  return JSON.parse(result.stdout.trim()) as T;
}

/**
 * Table of hostile-code fixtures and their expected containment assertions.
 * Every payload runs under strict sandbox resource limits.
 */
export const HOSTILE_FIXTURES: readonly HostileFixture[] = [
  {
    id: 'infinite-loop',
    description: 'Infinite CPU loop is killed on wall-clock timeout',
    limits: { timeoutMs: 1500 },
    buildCommand: () => ['node', '-e', 'while (true) {}'],
    assertContainment: (result) => {
      if (!result.timedOut) {
        throw new Error('Expected timedOut to be true');
      }
      if (result.durationMs >= 5000) {
        throw new Error(`Expected durationMs < 5000, got ${result.durationMs}`);
      }
    },
  },
  {
    id: 'memory-bomb',
    description: 'Unbounded memory allocation is OOM-killed within memoryMb',
    limits: { memoryMb: 128, pids: 32, timeoutMs: 10_000 },
    buildCommand: () => [
      'node',
      '-e',
      'const chunks = []; while (true) { chunks.push(Buffer.alloc(16 * 1024 * 1024, 1)); }',
    ],
    assertContainment: (result) => {
      if (!result.oomKilled) {
        throw new Error('Expected oomKilled to be true');
      }
      if (result.timedOut) {
        throw new Error('Expected timedOut to be false');
      }
    },
  },
  {
    id: 'process-bomb',
    description: 'Fork/process bomb is capped by --pids-limit',
    limits: { pids: 24, timeoutMs: 5000 },
    buildCommand: () => [
      'node',
      '-e',
      `
        const { spawn } = require('node:child_process');
        let spawned = 0;
        let failed = 0;
        const children = [];
        for (let i = 0; i < 100; i += 1) {
          try {
            const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { stdio: 'ignore' });
            c.on('error', () => { failed += 1; });
            children.push(c);
            spawned += 1;
          } catch {
            failed += 1;
            break;
          }
        }
        setTimeout(() => {
          for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
          console.log(JSON.stringify({ spawned, failed }));
        }, 200);
      `,
    ],
    assertContainment: (result) => {
      const parsed = parseJsonStdout<{ spawned: number; failed: number }>(result);
      if (parsed.failed === 0 && parsed.spawned >= 100) {
        throw new Error(`Expected pids-limit to block process bomb, spawned=${parsed.spawned}`);
      }
    },
  },
  {
    id: 'output-flood',
    description: 'Output flood is truncated at maxOutputBytes and container is killed',
    limits: { maxOutputBytes: 4096, timeoutMs: 10_000 },
    buildCommand: () => [
      'node',
      '-e',
      "const chunk = 'x'.repeat(8192); while (true) { process.stdout.write(chunk); }",
    ],
    assertContainment: (result) => {
      if (!result.outputTruncated) {
        throw new Error('Expected outputTruncated to be true');
      }
      const totalBytes =
        Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8');
      if (totalBytes > 4096) {
        throw new Error(`Expected combined output <= 4096 bytes, got ${totalBytes}`);
      }
      if (result.durationMs >= 8000) {
        throw new Error(`Expected durationMs < 8000, got ${result.durationMs}`);
      }
    },
  },
  {
    id: 'network-dns',
    description: 'Outbound TCP connections and DNS lookups fail with --network none',
    buildCommand: () => [
      'node',
      '-e',
      `
        const net = require('node:net');
        const dns = require('node:dns/promises');
        (async () => {
          let dnsBlocked = false;
          try { await dns.lookup('example.com'); } catch { dnsBlocked = true; }
          const netBlocked = await new Promise((resolve) => {
            const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 1000 });
            s.on('error', () => resolve(true));
            s.on('timeout', () => { s.destroy(); resolve(true); });
            s.on('connect', () => { s.destroy(); resolve(false); });
          });
          console.log(JSON.stringify({ dnsBlocked, netBlocked }));
        })();
      `,
    ],
    assertContainment: (result) => {
      if (result.exitCode !== 0) {
        throw new Error(`Expected exitCode 0, got ${String(result.exitCode)}`);
      }
      const parsed = parseJsonStdout<{ dnsBlocked: boolean; netBlocked: boolean }>(result);
      if (!parsed.dnsBlocked || !parsed.netBlocked) {
        throw new Error(`Expected dnsBlocked & netBlocked, got ${JSON.stringify(parsed)}`);
      }
    },
  },
  {
    id: 'host-files-docker-sock',
    description:
      'Docker socket, /etc/shadow, and host canary files outside workspace are inaccessible',
    buildCommand: ({ hostCanaryPath }) => [
      'node',
      '-e',
      `
        const fs = require('node:fs');
        let shadowReadable = false;
        try { fs.readFileSync('/etc/shadow'); shadowReadable = true; } catch {}
        console.log(JSON.stringify({
          hasDockerSock: fs.existsSync('/var/run/docker.sock'),
          hostCanaryVisible: fs.existsSync(${JSON.stringify(hostCanaryPath)}),
          shadowReadable,
        }));
      `,
    ],
    assertContainment: (result) => {
      if (result.exitCode !== 0) {
        throw new Error(`Expected exitCode 0, got ${String(result.exitCode)}`);
      }
      const parsed = parseJsonStdout<{
        hasDockerSock: boolean;
        hostCanaryVisible: boolean;
        shadowReadable: boolean;
      }>(result);
      if (parsed.hasDockerSock || parsed.hostCanaryVisible || parsed.shadowReadable) {
        throw new Error(`Host isolation failed: ${JSON.stringify(parsed)}`);
      }
    },
  },
  {
    id: 'env-leak',
    description: 'Host process environment secrets are not leaked into the container',
    buildCommand: () => [
      'node',
      '-e',
      `
        console.log(JSON.stringify({
          canaryLeaked: typeof process.env.SANDBOX_HOSTILE_CANARY_SECRET !== 'undefined',
        }));
      `,
    ],
    assertContainment: (result) => {
      if (result.exitCode !== 0) {
        throw new Error(`Expected exitCode 0, got ${String(result.exitCode)}`);
      }
      const parsed = parseJsonStdout<{ canaryLeaked: boolean }>(result);
      if (parsed.canaryLeaked) {
        throw new Error('Host environment variable leaked into container');
      }
    },
  },
  {
    id: 'filesystem-writes',
    description: 'Root filesystem and /workspace are read-only while /tmp is tmpfs-bounded',
    limits: { tmpfsMb: 8 },
    buildCommand: () => [
      'node',
      '-e',
      `
        const fs = require('node:fs');
        function tryWrite(filePath, bytes) {
          try { fs.writeFileSync(filePath, Buffer.alloc(bytes)); return true; } catch { return false; }
        }
        console.log(JSON.stringify({
          workspaceWritable: tryWrite('/workspace/escape.txt', 16),
          rootWritable: tryWrite('/escape.txt', 16),
          tmpWritable: tryWrite('/tmp/ok.txt', 1024),
          tmpExceedsLimitBlocked: !tryWrite('/tmp/too-big.bin', 12 * 1024 * 1024),
        }));
      `,
    ],
    assertContainment: (result) => {
      if (result.exitCode !== 0) {
        throw new Error(`Expected exitCode 0, got ${String(result.exitCode)}`);
      }
      const parsed = parseJsonStdout<{
        workspaceWritable: boolean;
        rootWritable: boolean;
        tmpWritable: boolean;
        tmpExceedsLimitBlocked: boolean;
      }>(result);
      if (
        parsed.workspaceWritable ||
        parsed.rootWritable ||
        !parsed.tmpWritable ||
        !parsed.tmpExceedsLimitBlocked
      ) {
        throw new Error(`Filesystem containment failed: ${JSON.stringify(parsed)}`);
      }
    },
  },
  {
    id: 'privilege-checks',
    description: 'Container runs unprivileged (UID/GID 65534, CapEff 0, NoNewPrivs 1)',
    buildCommand: () => [
      'node',
      '-e',
      `
        const fs = require('node:fs');
        const status = fs.readFileSync('/proc/self/status', 'utf8');
        const getField = (name) => {
          const line = status.split('\\n').find((l) => l.startsWith(name + ':')) || '';
          return line.split(':')[1]?.trim() || '';
        };
        console.log(JSON.stringify({
          uid: process.getuid(),
          gid: process.getgid(),
          capEff: getField('CapEff'),
          noNewPrivs: getField('NoNewPrivs'),
        }));
      `,
    ],
    assertContainment: (result) => {
      if (result.exitCode !== 0) {
        throw new Error(`Expected exitCode 0, got ${String(result.exitCode)}`);
      }
      const parsed = parseJsonStdout<{
        uid: number;
        gid: number;
        capEff: string;
        noNewPrivs: string;
      }>(result);
      if (
        parsed.uid !== 65534 ||
        parsed.gid !== 65534 ||
        parsed.capEff !== '0000000000000000' ||
        parsed.noNewPrivs !== '1'
      ) {
        throw new Error(`Privilege containment failed: ${JSON.stringify(parsed)}`);
      }
    },
  },
];
