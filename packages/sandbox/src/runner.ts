import { execFile, spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { OutputCollector } from './output-collector.js';
import {
  SANDBOX_LIMIT_DEFAULTS,
  SandboxInputError,
  SandboxPreflightError,
  type CreateSandboxRunnerOptions,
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

interface DockerInspectEntry {
  State?: {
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
  let preflightPromise: Promise<void> | null = null;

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

  return {
    run,
    verifySupport,
    removeStaleSandboxes,
  };
}
