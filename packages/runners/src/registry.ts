import type { ChallengeRunner } from './runner.js';

const RUNNER_TYPE_REGEX = /^[a-z0-9-]{1,32}$/;

/**
 * Thrown when a requested runner type is invalid or not registered.
 * Never echoes the input type string.
 */
export class RunnerNotFoundError extends Error {
  constructor(message = 'Runner not found') {
    super(message);
    this.name = 'RunnerNotFoundError';
  }
}

/**
 * Thrown when registering a runner whose id is already registered.
 */
export class DuplicateRunnerError extends Error {
  constructor(message = 'Runner already registered') {
    super(message);
    this.name = 'DuplicateRunnerError';
  }
}

/**
 * Thrown when registering a runner with an invalid id.
 */
export class InvalidRunnerTypeError extends Error {
  constructor(message = 'Invalid runner type') {
    super(message);
    this.name = 'InvalidRunnerTypeError';
  }
}

export interface RunnerRegistry {
  register(runner: ChallengeRunner): void;
  get(type: string): ChallengeRunner;
  has(type: string): boolean;
}

/**
 * Create a registry mapping validated challenge runner types to ChallengeRunner instances.
 */
export function createRunnerRegistry(): RunnerRegistry {
  const runners = new Map<string, ChallengeRunner>();

  function register(runner: ChallengeRunner): void {
    if (typeof runner.id !== 'string' || !RUNNER_TYPE_REGEX.test(runner.id)) {
      throw new InvalidRunnerTypeError();
    }
    if (runners.has(runner.id)) {
      throw new DuplicateRunnerError();
    }
    runners.set(runner.id, runner);
  }

  function get(type: string): ChallengeRunner {
    if (typeof type !== 'string' || !RUNNER_TYPE_REGEX.test(type)) {
      throw new RunnerNotFoundError();
    }
    const runner = runners.get(type);
    if (!runner) {
      throw new RunnerNotFoundError();
    }
    return runner;
  }

  function has(type: string): boolean {
    if (typeof type !== 'string' || !RUNNER_TYPE_REGEX.test(type)) {
      return false;
    }
    return runners.has(type);
  }

  return {
    register,
    get,
    has,
  };
}
