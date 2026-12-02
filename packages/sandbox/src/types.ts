export interface SandboxLimits {
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  tmpfsMb?: number;
}

export interface EffectiveSandboxLimits {
  memoryMb: number;
  cpus: number;
  pids: number;
  timeoutMs: number;
  maxOutputBytes: number;
  tmpfsMb: number;
}

export const SANDBOX_LIMIT_DEFAULTS: EffectiveSandboxLimits = {
  memoryMb: 256,
  cpus: 1,
  pids: 128,
  timeoutMs: 30_000,
  maxOutputBytes: 262_144,
  tmpfsMb: 64,
};

export const SANDBOX_LIMIT_MAXIMA: EffectiveSandboxLimits = {
  memoryMb: 1024,
  cpus: 2,
  pids: 256,
  timeoutMs: 600_000,
  maxOutputBytes: 1_048_576,
  tmpfsMb: 256,
};

export type SandboxNetworkMode = { kind: 'none' } | { kind: 'container'; name: string };

export interface SandboxRunInput {
  image: string;
  command: string[];
  workspaceDir: string;
  env?: Record<string, string>;
  limits?: SandboxLimits;
  networkMode?: SandboxNetworkMode;
  signal?: AbortSignal;
}

export type SandboxInput = SandboxRunInput;

export interface SandboxResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  oomKilled: boolean;
  outputTruncated: boolean;
  /** UTF-8 decoded stdout from the container. UNTRUSTED candidate output. */
  stdout: string;
  /** UTF-8 decoded stderr from the container. UNTRUSTED candidate output. */
  stderr: string;
  durationMs: number;
}

export interface SandboxLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface CreateSandboxRunnerOptions {
  root: string;
  dockerBinary?: string;
  logger?: SandboxLogger;
}

export interface SandboxContainerState {
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
}

export interface SandboxContainerLogs {
  /** UTF-8 decoded container logs. UNTRUSTED output. */
  text: string;
  truncated: boolean;
}

export interface SandboxContainer {
  name: string;
  isRunning(): Promise<boolean>;
  getLogs(maxBytes?: number): Promise<SandboxContainerLogs>;
  getState(): Promise<SandboxContainerState>;
  stop(): Promise<void>;
}

export interface RunWithServerInput {
  server: SandboxRunInput;
  harness: SandboxRunInput;
  logsMaxBytes?: number;
  signal?: AbortSignal;
}

export interface RunWithServerResult {
  harness: SandboxResult | null;
  server: {
    exitedEarly: boolean;
    exitCode: number | null;
    oomKilled: boolean;
    /** UTF-8 decoded server logs. UNTRUSTED output. */
    logs: string;
    logsTruncated: boolean;
  };
}

export interface SandboxRunner {
  run(input: SandboxRunInput): Promise<SandboxResult>;
  startContainer(input: SandboxRunInput): Promise<SandboxContainer>;
  runWithServer(input: RunWithServerInput): Promise<RunWithServerResult>;
  verifySupport(): Promise<void>;
  removeStaleSandboxes(olderThanSeconds: number): Promise<number>;
}

/**
 * Thrown when sandbox input (image, command, env, workspaceDir, limits) fails validation.
 */
export class SandboxInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxInputError';
  }
}

/**
 * Thrown when Docker preflight verification fails or security flags are not enforced.
 */
export class SandboxPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxPreflightError';
  }
}
