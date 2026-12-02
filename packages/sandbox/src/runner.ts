import { execFile, spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { OutputCollector, sliceValidUtf8Prefix } from './output-collector.js';
import {
  SANDBOX_LIMIT_DEFAULTS,
  SandboxInputError,
  SandboxPreflightError,
  type CreateSandboxRunnerOptions,
  type RunWithServerInput,
  type RunWithServerResult,
  type SandboxContainer,
  type SandboxContainerLogs,
  type SandboxContainerState,
  type SandboxNetworkMode,
  type SandboxResult,
  type SandboxRunInput,
  type SandboxRunner,
} from './types.js';
import {
  buildDockerArgs,
  buildDockerEnv,
  generateContainerName,
  validateRunInput,
} from './validation.js';

const execFileAsync = promisify(execFile);
const PREFLIGHT_IMAGE = 'node:26-slim';
const DEFAULT_LOGS_MAX_BYTES = 65_536;
const SERVER_WATCHDOG_GRACE_MS = 10_000;

interface DockerInspectEntry {
  State?: {
    Running?: boolean;
    OOMKilled?: boolean;
    ExitCode?: number;
  };
  Config?: {
    User?: string;
  };
  HostConfig?: {
    NetworkMode?: string;
    ReadonlyRootfs?: boolean;
    CapDrop?: string[] | null;
    SecurityOpt?: string[] | null;
    Memory?: number;
    PidsLimit?: number;
    NanoCpus?: number;
    Privileged?: boolean;
    PortBindings?: Record<string, unknown> | null;
  };
  Created?: string;
}

/**
 * Create a Docker-based sandbox runner rooted at `options.root`.
 */
export function createSandboxRunner(options: CreateSandboxRunnerOptions): SandboxRunner {
  let realRoot: string;
  try {
    realRoot = realpathSync(options.root);
    if (!statSync(realRoot).isDirectory()) {
      throw new SandboxInputError('Sandbox root is not a directory');
    }
  } catch (err: unknown) {
    if (err instanceof SandboxInputError) {
      throw err;
    }
    throw new SandboxInputError('Sandbox root directory does not exist');
  }

  const dockerBinary = options.dockerBinary ?? 'docker';
  const logger = options.logger;
  const runningContainers = new Set<string>();
  let preflightPromise: Promise<void> | null = null;

  function assertNetworkTargetOwned(networkMode?: SandboxNetworkMode): void {
    if (networkMode?.kind === 'container' && !runningContainers.has(networkMode.name)) {
      throw new SandboxInputError(
        'Target container is not a running sandbox managed by this runner',
      );
    }
  }

  async function execDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync(dockerBinary, args, {
      env: buildDockerEnv(),
      encoding: 'utf8',
    });
  }

  async function removeContainer(containerName: string): Promise<void> {
    try {
      await execDocker(['rm', '-f', containerName]);
    } catch (err: unknown) {
      logger?.warn(
        {
          containerName,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to remove sandbox container',
      );
    }
  }

  async function killContainer(containerName: string): Promise<void> {
    try {
      await execDocker(['kill', containerName]);
    } catch {
      // Container may have already exited before kill ran.
    }
  }

  async function verifySupportOnce(): Promise<void> {
    const containerName = generateContainerName();
    const createArgs = [
      'create',
      ...buildDockerArgs(
        {
          image: PREFLIGHT_IMAGE,
          command: ['true'],
          workspaceDir: realRoot,
        },
        containerName,
      ),
    ];

    try {
      await execDocker(createArgs);
      const { stdout } = await execDocker(['inspect', containerName]);
      const parsed = JSON.parse(stdout) as DockerInspectEntry[];
      const info = parsed[0];
      if (!info?.HostConfig || !info.Config) {
        throw new SandboxPreflightError('Docker inspect returned incomplete container metadata');
      }

      const hc = info.HostConfig;
      const expectedMemoryBytes = SANDBOX_LIMIT_DEFAULTS.memoryMb * 1024 * 1024;
      const expectedNanoCpus = SANDBOX_LIMIT_DEFAULTS.cpus * 1_000_000_000;
      const hasNoNewPrivileges =
        Array.isArray(hc.SecurityOpt) &&
        hc.SecurityOpt.some(
          (opt) => opt === 'no-new-privileges' || opt === 'no-new-privileges:true',
        );
      const hasPortBindings =
        hc.PortBindings !== null && hc.PortBindings !== undefined
          ? Object.keys(hc.PortBindings).length > 0
          : false;
      const userMatches = info.Config.User === '65534:65534' || info.Config.User === '65534';

      if (
        hc.NetworkMode !== 'none' ||
        hc.ReadonlyRootfs !== true ||
        !Array.isArray(hc.CapDrop) ||
        !hc.CapDrop.includes('ALL') ||
        !hasNoNewPrivileges ||
        hc.Memory !== expectedMemoryBytes ||
        hc.PidsLimit !== SANDBOX_LIMIT_DEFAULTS.pids ||
        hc.NanoCpus !== expectedNanoCpus ||
        hc.Privileged !== false ||
        hasPortBindings ||
        !userMatches
      ) {
        throw new SandboxPreflightError('Docker daemon did not enforce required sandbox flags');
      }
    } catch (err: unknown) {
      if (err instanceof SandboxPreflightError) {
        throw err;
      }
      throw new SandboxPreflightError('Docker sandbox preflight failed');
    } finally {
      await removeContainer(containerName);
    }
  }

  async function verifySupport(): Promise<void> {
    if (!preflightPromise) {
      preflightPromise = verifySupportOnce().catch((err: unknown) => {
        preflightPromise = null;
        throw err;
      });
    }
    return preflightPromise;
  }

  async function run(input: SandboxRunInput): Promise<SandboxResult> {
    const { realWorkspaceDir, effectiveLimits, clamped } = validateRunInput(input, realRoot);
    assertNetworkTargetOwned(input.networkMode);

    if (input.signal?.aborted) {
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        oomKilled: false,
        outputTruncated: false,
        stdout: '',
        stderr: '',
        durationMs: 0,
      };
    }

    await verifySupport();

    const containerName = generateContainerName();
    const args = [
      'run',
      ...buildDockerArgs(
        {
          ...input,
          workspaceDir: realWorkspaceDir,
          limits: effectiveLimits,
        },
        containerName,
      ),
    ];

    const startedAt = Date.now();
    let timedOut = false;
    let killInFlight: Promise<void> | null = null;

    const triggerKill = (): void => {
      if (!killInFlight) {
        killInFlight = killContainer(containerName);
      }
    };

    const awaitKill = (): Promise<void> | null => killInFlight;

    const collector = new OutputCollector(effectiveLimits.maxOutputBytes, triggerKill);
    const onAbort = (): void => {
      timedOut = true;
      triggerKill();
    };
    if (input.signal?.aborted) {
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        oomKilled: false,
        outputTruncated: false,
        stdout: '',
        stderr: '',
        durationMs: 0,
      };
    }
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const child = spawn(dockerBinary, args, {
        env: buildDockerEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.stdout.on('data', (chunk: Buffer) => {
        collector.appendStdout(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        collector.appendStderr(chunk);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        triggerKill();
      }, effectiveLimits.timeoutMs);

      const { exitCode, signal } = await new Promise<{
        exitCode: number | null;
        signal: string | null;
      }>((resolve, reject) => {
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (code, sig) => {
          clearTimeout(timer);
          resolve({ exitCode: code, signal: sig });
        });
      });

      const pendingKill = awaitKill();
      if (pendingKill) {
        await pendingKill;
      }

      let oomKilled = false;
      let inspectedExitCode = exitCode;
      try {
        const { stdout: inspectStdout } = await execDocker(['inspect', containerName]);
        const inspected = (JSON.parse(inspectStdout) as DockerInspectEntry[])[0];
        if (inspected?.State) {
          oomKilled = Boolean(inspected.State.OOMKilled);
          if (typeof inspected.State.ExitCode === 'number') {
            inspectedExitCode = inspected.State.ExitCode;
          }
        }
      } catch {
        // If inspect fails after exit, fall back to process exit code.
      }

      const durationMs = Date.now() - startedAt;
      logger?.info(
        {
          containerName,
          exitCode: inspectedExitCode,
          timedOut,
          oomKilled,
          outputTruncated: collector.outputTruncated,
          durationMs,
          limits: effectiveLimits,
          limitsClamped: clamped,
        },
        'Sandbox run completed',
      );

      return {
        exitCode: inspectedExitCode,
        signal,
        timedOut,
        oomKilled,
        outputTruncated: collector.outputTruncated,
        stdout: collector.stdout,
        stderr: collector.stderr,
        durationMs,
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      await removeContainer(containerName);
    }
  }

  async function removeStaleSandboxes(olderThanSeconds: number): Promise<number> {
    const { stdout } = await execDocker(['ps', '-aq', '--filter', 'label=grader.sandbox=1']);
    const ids = stdout
      .split(/\s+/)
      .map((id) => id.trim())
      .filter((id) => id.length > 0);

    if (ids.length === 0) {
      return 0;
    }

    const { stdout: inspectOut } = await execDocker(['inspect', ...ids]);
    const entries = JSON.parse(inspectOut) as Array<DockerInspectEntry & { Id?: string }>;
    const cutoffMs = Date.now() - olderThanSeconds * 1000;
    let removed = 0;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const createdMs = entry.Created ? Date.parse(entry.Created) : NaN;
      const targetId = entry.Id ?? ids[i];
      if (!Number.isNaN(createdMs) && createdMs < cutoffMs && targetId) {
        await removeContainer(targetId);
        removed += 1;
      }
    }

    return removed;
  }

  async function inspectContainerState(containerName: string): Promise<SandboxContainerState> {
    try {
      const { stdout } = await execDocker(['inspect', containerName]);
      const inspected = (JSON.parse(stdout) as DockerInspectEntry[])[0];
      const state = inspected?.State;
      return {
        running: Boolean(state?.Running),
        exitCode: typeof state?.ExitCode === 'number' ? state.ExitCode : null,
        oomKilled: Boolean(state?.OOMKilled),
      };
    } catch {
      return {
        running: false,
        exitCode: null,
        oomKilled: false,
      };
    }
  }

  async function readContainerLogs(
    containerName: string,
    maxBytes: number,
  ): Promise<SandboxContainerLogs> {
    if (
      typeof maxBytes !== 'number' ||
      !Number.isFinite(maxBytes) ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 0
    ) {
      throw new SandboxInputError('Invalid logs maxBytes');
    }

    const chunks: Buffer[] = [];
    let collectedBytes = 0;
    let truncated = false;

    await new Promise<void>((resolve, reject) => {
      const child = spawn(dockerBinary, ['logs', containerName], {
        env: buildDockerEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const handleChunk = (chunk: Buffer): void => {
        if (truncated || chunk.length === 0) {
          return;
        }
        const remaining = maxBytes - collectedBytes;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          collectedBytes += chunk.length;
          return;
        }
        // Keep one extra byte beyond maxBytes so sliceValidUtf8Prefix sees the overflow and trims incomplete trailing UTF-8.
        chunks.push(chunk.subarray(0, remaining + 1));
        collectedBytes += remaining + 1;
        truncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill('SIGTERM');
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);
      child.once('error', (err) => reject(err));
      child.once('close', () => resolve());
    });

    const combined = Buffer.concat(chunks);
    const valid = sliceValidUtf8Prefix(combined, maxBytes);
    return {
      text: valid.toString('utf8'),
      truncated,
    };
  }

  async function startContainer(input: SandboxRunInput): Promise<SandboxContainer> {
    const { realWorkspaceDir, effectiveLimits } = validateRunInput(input, realRoot);
    assertNetworkTargetOwned(input.networkMode);

    await verifySupport();

    const containerName = generateContainerName();
    const args = [
      'run',
      ...buildDockerArgs(
        {
          ...input,
          workspaceDir: realWorkspaceDir,
          limits: effectiveLimits,
        },
        containerName,
        { detach: true },
      ),
    ];

    const startedAt = Date.now();
    try {
      await execDocker(args);
    } catch (err: unknown) {
      await removeContainer(containerName);
      throw err;
    }

    runningContainers.add(containerName);
    logger?.info(
      {
        containerName,
        networkMode: input.networkMode?.kind ?? 'none',
        durationMs: Date.now() - startedAt,
      },
      'Sandbox server container started',
    );

    let stopPromise: Promise<void> | null = null;
    const stop = (): Promise<void> => {
      if (!stopPromise) {
        stopPromise = (async () => {
          const stopStartedAt = Date.now();
          try {
            await killContainer(containerName);
            await removeContainer(containerName);
          } finally {
            runningContainers.delete(containerName);
            logger?.info(
              {
                containerName,
                durationMs: Date.now() - stopStartedAt,
              },
              'Sandbox server container stopped',
            );
          }
        })();
      }
      return stopPromise;
    };

    return {
      name: containerName,
      isRunning: async () => (await inspectContainerState(containerName)).running,
      getState: () => inspectContainerState(containerName),
      getLogs: (maxBytes = DEFAULT_LOGS_MAX_BYTES) => readContainerLogs(containerName, maxBytes),
      stop,
    };
  }

  async function runWithServer(input: RunWithServerInput): Promise<RunWithServerResult> {
    const logsMaxBytes = input.logsMaxBytes ?? DEFAULT_LOGS_MAX_BYTES;
    if (
      typeof logsMaxBytes !== 'number' ||
      !Number.isFinite(logsMaxBytes) ||
      !Number.isInteger(logsMaxBytes) ||
      logsMaxBytes < 0
    ) {
      throw new SandboxInputError('Invalid logsMaxBytes');
    }

    validateRunInput(input.server, realRoot);
    assertNetworkTargetOwned(input.server.networkMode);

    const { effectiveLimits: harnessLimits } = validateRunInput(
      { ...input.harness, networkMode: { kind: 'none' } },
      realRoot,
    );

    if (input.signal?.aborted) {
      return {
        harness: {
          exitCode: null,
          signal: null,
          timedOut: true,
          oomKilled: false,
          outputTruncated: false,
          stdout: '',
          stderr: '',
          durationMs: 0,
        },
        server: {
          exitedEarly: false,
          exitCode: null,
          oomKilled: false,
          logs: '',
          logsTruncated: false,
        },
      };
    }

    const serverContainer = await startContainer(input.server);
    const onAbort = (): void => {
      void serverContainer.stop();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    const watchdog = setTimeout(() => {
      void serverContainer.stop();
    }, harnessLimits.timeoutMs + SERVER_WATCHDOG_GRACE_MS);

    try {
      const initialState = await serverContainer.getState();
      if (!initialState.running) {
        const { text: logs, truncated: logsTruncated } =
          await serverContainer.getLogs(logsMaxBytes);
        return {
          harness: null,
          server: {
            exitedEarly: true,
            exitCode: initialState.exitCode,
            oomKilled: initialState.oomKilled,
            logs,
            logsTruncated,
          },
        };
      }

      const harnessResult = await run({
        ...input.harness,
        networkMode: { kind: 'container', name: serverContainer.name },
        signal: input.signal,
      });

      const finalState = await serverContainer.getState();
      const { text: logs, truncated: logsTruncated } = await serverContainer.getLogs(logsMaxBytes);

      return {
        harness: harnessResult,
        server: {
          exitedEarly: false,
          exitCode: finalState.exitCode,
          oomKilled: finalState.oomKilled,
          logs,
          logsTruncated,
        },
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      clearTimeout(watchdog);
      await serverContainer.stop();
    }
  }

  return {
    run,
    startContainer,
    runWithServer,
    verifySupport,
    removeStaleSandboxes,
  };
}
