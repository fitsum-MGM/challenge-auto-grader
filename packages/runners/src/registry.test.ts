import { describe, expect, it } from 'vitest';
import {
  DuplicateRunnerError,
  RunnerNotFoundError,
  createRunnerRegistry,
  type ChallengeRunner,
} from './index.js';

function makeStubRunner(id: string): ChallengeRunner {
  return {
    id,
    run() {
      return Promise.resolve({
        outcome: 'completed',
        report: null,
        findings: [],
      });
    },
  };
}

describe('RunnerRegistry', () => {
  it('registers and retrieves a runner by id', () => {
    const registry = createRunnerRegistry();
    const runner = makeStubRunner('http-api');
    registry.register(runner);

    expect(registry.has('http-api')).toBe(true);
    expect(registry.get('http-api')).toBe(runner);
  });

  it('registers and resolves go-api runner', () => {
    const registry = createRunnerRegistry();
    const goRunner = makeStubRunner('go-api');
    registry.register(goRunner);

    expect(registry.has('go-api')).toBe(true);
    expect(registry.get('go-api')).toBe(goRunner);
  });

  it('throws DuplicateRunnerError on duplicate registration', () => {
    const registry = createRunnerRegistry();
    registry.register(makeStubRunner('http-api'));

    expect(() => registry.register(makeStubRunner('http-api'))).toThrow(DuplicateRunnerError);
  });

  it.each<[string, string]>([
    ['unknown valid id', 'nonexistent-runner'],
    ['path traversal', '../x'],
    ['space', 'a b'],
    ['empty string', ''],
    ['33 characters', 'a'.repeat(33)],
    ['__proto__', '__proto__'],
    ['constructor', 'constructor'],
  ])('throws RunnerNotFoundError for %s without echoing the input', (_label, badType) => {
    const registry = createRunnerRegistry();
    registry.register(makeStubRunner('http-api'));

    let caught: unknown;
    try {
      registry.get(badType);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RunnerNotFoundError);
    if (badType.length > 0) {
      expect((caught as RunnerNotFoundError).message).not.toContain(badType);
    }
    expect(registry.has(badType)).toBe(false);
  });
});
