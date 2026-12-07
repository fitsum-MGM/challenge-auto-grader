import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadWorkerConfig } from './config.js';

const validEnv = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  JWT_SECRET: '0123456789abcdef0123456789abcdef',
  GITHUB_WEBHOOK_SECRET: 'fedcba9876543210fedcba9876543210',
};

describe('loadConfig', () => {
  it('parses valid input and converts PORT to a number', () => {
    const config = loadConfig({ ...validEnv, PORT: '4000' });

    expect(config.PORT).toBe(4000);
  });

  it('applies defaults for NODE_ENV, PORT, LOG_LEVEL, and JWT_TTL_SECONDS', () => {
    const config = loadConfig(validEnv);

    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.JWT_TTL_SECONDS).toBe(900);
    expect(config.LOGIN_RATE_LIMIT_MAX).toBe(10);
    expect(config.LOGIN_RATE_LIMIT_WINDOW_SECONDS).toBe(900);
    expect(config.TRUST_PROXY).toBe(0);
    expect(config.SUBMISSION_LIMIT_PER_HOUR).toBe(20);
  });

  it('throws ConfigError when DATABASE_URL is missing', () => {
    expect(() => loadConfig({ REDIS_URL: 'redis://x', JWT_SECRET: validEnv.JWT_SECRET })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ REDIS_URL: 'redis://x', JWT_SECRET: validEnv.JWT_SECRET })).toThrow(
      'DATABASE_URL',
    );
  });

  it('throws ConfigError that lists EVERY invalid variable, not just the first', () => {
    try {
      loadConfig({});
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('REDIS_URL');
      expect(message).toContain('JWT_SECRET');
      expect(message).toContain('GITHUB_WEBHOOK_SECRET');
    }
  });

  it('rejects an invalid LOG_LEVEL value', () => {
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow('LOG_LEVEL');
  });

  it('throws ConfigError when JWT_SECRET is missing', () => {
    const { JWT_SECRET: _, ...envWithoutJwt } = validEnv;
    expect(() => loadConfig(envWithoutJwt)).toThrow(ConfigError);
    expect(() => loadConfig(envWithoutJwt)).toThrow('JWT_SECRET');
  });

  it('rejects a 31-character JWT_SECRET and does not include the secret value in the error', () => {
    const shortSecret = 'short-secret-value-31-chars-len';
    expect(shortSecret).toHaveLength(31);

    try {
      loadConfig({ ...validEnv, JWT_SECRET: shortSecret });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('JWT_SECRET');
      expect(message).not.toContain(shortSecret);
    }
  });

  it('accepts a 32-character JWT_SECRET', () => {
    const exactSecret = 'a'.repeat(32);
    const config = loadConfig({ ...validEnv, JWT_SECRET: exactSecret });
    expect(config.JWT_SECRET).toBe(exactSecret);
  });

  it('throws ConfigError when GITHUB_WEBHOOK_SECRET is missing', () => {
    const { GITHUB_WEBHOOK_SECRET: _, ...envWithoutWebhookSecret } = validEnv;
    expect(() => loadConfig(envWithoutWebhookSecret)).toThrow(ConfigError);
    expect(() => loadConfig(envWithoutWebhookSecret)).toThrow('GITHUB_WEBHOOK_SECRET');
  });

  it('rejects a 31-character GITHUB_WEBHOOK_SECRET and does not include the secret value in the error', () => {
    const shortSecret = 'short-webhook-secret-31-chars-x';
    expect(shortSecret).toHaveLength(31);

    try {
      loadConfig({ ...validEnv, GITHUB_WEBHOOK_SECRET: shortSecret });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('GITHUB_WEBHOOK_SECRET');
      expect(message).not.toContain(shortSecret);
    }
  });

  it('accepts a 32-character GITHUB_WEBHOOK_SECRET', () => {
    const exactSecret = 'b'.repeat(32);
    const config = loadConfig({ ...validEnv, GITHUB_WEBHOOK_SECRET: exactSecret });
    expect(config.GITHUB_WEBHOOK_SECRET).toBe(exactSecret);
  });

  it('rejects non-numeric JWT_TTL_SECONDS', () => {
    expect(() => loadConfig({ ...validEnv, JWT_TTL_SECONDS: 'not-a-number' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, JWT_TTL_SECONDS: 'not-a-number' })).toThrow(
      'JWT_TTL_SECONDS',
    );
  });

  it('validates LOGIN_RATE_LIMIT_MAX bounds and rejects non-numeric values', () => {
    expect(loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_MAX: '1' }).LOGIN_RATE_LIMIT_MAX).toBe(1);
    expect(loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_MAX: '100' }).LOGIN_RATE_LIMIT_MAX).toBe(100);

    for (const bad of ['0', '101', 'abc']) {
      expect(() => loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_MAX: bad })).toThrow(ConfigError);
      expect(() => loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_MAX: bad })).toThrow(
        'LOGIN_RATE_LIMIT_MAX',
      );
    }
  });

  it('validates LOGIN_RATE_LIMIT_WINDOW_SECONDS bounds and rejects non-numeric values', () => {
    expect(
      loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_WINDOW_SECONDS: '1' })
        .LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    ).toBe(1);
    expect(
      loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_WINDOW_SECONDS: '86400' })
        .LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    ).toBe(86400);

    for (const bad of ['0', '86401', 'abc']) {
      expect(() => loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_WINDOW_SECONDS: bad })).toThrow(
        ConfigError,
      );
      expect(() => loadConfig({ ...validEnv, LOGIN_RATE_LIMIT_WINDOW_SECONDS: bad })).toThrow(
        'LOGIN_RATE_LIMIT_WINDOW_SECONDS',
      );
    }
  });

  it('validates TRUST_PROXY bounds and rejects non-numeric values', () => {
    expect(loadConfig({ ...validEnv, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(0);
    expect(loadConfig({ ...validEnv, TRUST_PROXY: '10' }).TRUST_PROXY).toBe(10);

    for (const bad of ['-1', '11', 'abc']) {
      expect(() => loadConfig({ ...validEnv, TRUST_PROXY: bad })).toThrow(ConfigError);
      expect(() => loadConfig({ ...validEnv, TRUST_PROXY: bad })).toThrow('TRUST_PROXY');
    }
  });

  it('validates SUBMISSION_LIMIT_PER_HOUR bounds (1..1000) and rejects non-numeric', () => {
    expect(
      loadConfig({ ...validEnv, SUBMISSION_LIMIT_PER_HOUR: '1' }).SUBMISSION_LIMIT_PER_HOUR,
    ).toBe(1);
    expect(
      loadConfig({ ...validEnv, SUBMISSION_LIMIT_PER_HOUR: '1000' }).SUBMISSION_LIMIT_PER_HOUR,
    ).toBe(1000);

    for (const bad of ['0', '-1', '1001', '1.5', 'abc', '']) {
      expect(() => loadConfig({ ...validEnv, SUBMISSION_LIMIT_PER_HOUR: bad })).toThrow(
        ConfigError,
      );
      expect(() => loadConfig({ ...validEnv, SUBMISSION_LIMIT_PER_HOUR: bad })).toThrow(
        'SUBMISSION_LIMIT_PER_HOUR',
      );
    }
  });
});

const validWorkerEnv = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
};

describe('loadWorkerConfig', () => {
  it('succeeds without API-only secrets and applies defaults', () => {
    const config = loadWorkerConfig(validWorkerEnv);

    expect(config.NODE_ENV).toBe('development');
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.DATABASE_URL).toBe('postgres://x');
    expect(config.REDIS_URL).toBe('redis://x');
    expect(config.WORKER_CONCURRENCY).toBe(2);
    expect(config.JOB_TIMEOUT_SECONDS).toBe(300);
    expect(config.RECONCILE_INTERVAL_SECONDS).toBe(60);
    expect(config.RECONCILE_AFTER_SECONDS).toBe(300);
  });

  it('accepts WORKER_CONCURRENCY bounds 1 and 16', () => {
    expect(
      loadWorkerConfig({ ...validWorkerEnv, WORKER_CONCURRENCY: '1' }).WORKER_CONCURRENCY,
    ).toBe(1);
    expect(
      loadWorkerConfig({ ...validWorkerEnv, WORKER_CONCURRENCY: '16' }).WORKER_CONCURRENCY,
    ).toBe(16);
  });

  it('rejects WORKER_CONCURRENCY out of bounds, non-integer, or non-numeric', () => {
    for (const bad of ['0', '-1', '17', '1.5', 'abc', '']) {
      expect(() => loadWorkerConfig({ ...validWorkerEnv, WORKER_CONCURRENCY: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it('validates JOB_TIMEOUT_SECONDS bounds (1..3600) and rejects non-numeric', () => {
    expect(
      loadWorkerConfig({ ...validWorkerEnv, JOB_TIMEOUT_SECONDS: '1' }).JOB_TIMEOUT_SECONDS,
    ).toBe(1);
    expect(
      loadWorkerConfig({ ...validWorkerEnv, JOB_TIMEOUT_SECONDS: '3600' }).JOB_TIMEOUT_SECONDS,
    ).toBe(3600);

    for (const bad of ['0', '-1', '3601', '1.5', 'abc', '']) {
      expect(() => loadWorkerConfig({ ...validWorkerEnv, JOB_TIMEOUT_SECONDS: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it('validates RECONCILE_INTERVAL_SECONDS bounds (5..3600) and rejects non-numeric', () => {
    expect(
      loadWorkerConfig({ ...validWorkerEnv, RECONCILE_INTERVAL_SECONDS: '5' })
        .RECONCILE_INTERVAL_SECONDS,
    ).toBe(5);
    expect(
      loadWorkerConfig({ ...validWorkerEnv, RECONCILE_INTERVAL_SECONDS: '3600' })
        .RECONCILE_INTERVAL_SECONDS,
    ).toBe(3600);

    for (const bad of ['4', '0', '3601', '5.5', 'abc', '']) {
      expect(() =>
        loadWorkerConfig({ ...validWorkerEnv, RECONCILE_INTERVAL_SECONDS: bad }),
      ).toThrow(ConfigError);
    }
  });

  it('validates RECONCILE_AFTER_SECONDS bounds (5..86400) and rejects non-numeric', () => {
    expect(
      loadWorkerConfig({ ...validWorkerEnv, RECONCILE_AFTER_SECONDS: '5' }).RECONCILE_AFTER_SECONDS,
    ).toBe(5);
    expect(
      loadWorkerConfig({ ...validWorkerEnv, RECONCILE_AFTER_SECONDS: '86400' })
        .RECONCILE_AFTER_SECONDS,
    ).toBe(86400);

    for (const bad of ['4', '0', '86401', '5.5', 'abc', '']) {
      expect(() => loadWorkerConfig({ ...validWorkerEnv, RECONCILE_AFTER_SECONDS: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it('lists every missing/invalid variable by name and never prints values', () => {
    const secretUrl = 'redis://super-secret-password@host:6379';
    try {
      loadWorkerConfig({
        DATABASE_URL: '',
        REDIS_URL: '',
        WORKER_CONCURRENCY: 'not-a-number',
        EXTRA_SECRET: secretUrl,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('REDIS_URL');
      expect(message).toContain('WORKER_CONCURRENCY');
      expect(message).not.toContain('not-a-number');
      expect(message).not.toContain(secretUrl);
    }
  });

  it('defaults WORKER_HANDLER to demo and requires no runner variables in demo mode', () => {
    const config = loadWorkerConfig(validWorkerEnv);
    expect(config.WORKER_HANDLER).toBe('demo');
    expect(config.NODE_CRUD_DEPS_IMAGE).toBe('grader-node-crud-deps:1');
    expect(config.NODE_CRUD_HARNESS_IMAGE).toBe('node:26-slim');
  });

  it('requires SANDBOX_ROOT, GITHUB_APP_ID, and GITHUB_APP_PRIVATE_KEY when WORKER_HANDLER is runner and never prints values', () => {
    const badKey = 'not-a-valid-pem-secret-value';
    try {
      loadWorkerConfig({
        ...validWorkerEnv,
        WORKER_HANDLER: 'runner',
        SANDBOX_ROOT: 'relative/path',
        GITHUB_APP_ID: '0',
        GITHUB_APP_PRIVATE_KEY: badKey,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('SANDBOX_ROOT');
      expect(message).toContain('GITHUB_APP_ID');
      expect(message).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(message).not.toContain('relative/path');
      expect(message).not.toContain(badKey);
    }
  });

  it('accepts valid runner mode configuration', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const config = loadWorkerConfig({
      ...validWorkerEnv,
      WORKER_HANDLER: 'runner',
      SANDBOX_ROOT: '/var/lib/grader/sandboxes',
      GITHUB_APP_ID: '12345',
      GITHUB_APP_PRIVATE_KEY: privateKey,
    });

    expect(config.WORKER_HANDLER).toBe('runner');
    expect(config.SANDBOX_ROOT).toBe('/var/lib/grader/sandboxes');
    expect(config.GITHUB_APP_ID).toBe('12345');
  });

  it('defaults GITHUB_FEEDBACK_ENABLED to false and FEEDBACK_CONCURRENCY to 2', () => {
    const config = loadWorkerConfig(validWorkerEnv);
    expect(config.GITHUB_FEEDBACK_ENABLED).toBe(false);
    expect(config.FEEDBACK_CONCURRENCY).toBe(2);
  });

  it('rejects non-boolean strings such as "yes" for GITHUB_FEEDBACK_ENABLED', () => {
    expect(() => loadWorkerConfig({ ...validWorkerEnv, GITHUB_FEEDBACK_ENABLED: 'yes' })).toThrow(
      ConfigError,
    );
  });

  it('validates FEEDBACK_CONCURRENCY bounds (1..8)', () => {
    expect(
      loadWorkerConfig({ ...validWorkerEnv, FEEDBACK_CONCURRENCY: '1' }).FEEDBACK_CONCURRENCY,
    ).toBe(1);
    expect(
      loadWorkerConfig({ ...validWorkerEnv, FEEDBACK_CONCURRENCY: '8' }).FEEDBACK_CONCURRENCY,
    ).toBe(8);

    for (const bad of ['0', '9', '1.5', 'abc', '']) {
      expect(() => loadWorkerConfig({ ...validWorkerEnv, FEEDBACK_CONCURRENCY: bad })).toThrow(
        ConfigError,
      );
    }
  });

  it('requires GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY when GITHUB_FEEDBACK_ENABLED=true without printing values', () => {
    const secretCanary = 'invalid-pem-secret-canary';
    try {
      loadWorkerConfig({
        ...validWorkerEnv,
        GITHUB_FEEDBACK_ENABLED: 'true',
        GITHUB_APP_PRIVATE_KEY: secretCanary,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('GITHUB_APP_ID');
      expect(message).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(message).not.toContain(secretCanary);
    }
  });

  it('defaults DATA_RETENTION_DAYS to 90 and RETENTION_SWEEP_INTERVAL_MS to 24h', () => {
    const workerConfig = loadWorkerConfig(validWorkerEnv);
    expect(workerConfig.DATA_RETENTION_DAYS).toBe(90);
    expect(workerConfig.RETENTION_SWEEP_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);

    for (const bad of ['0', '-1', '3651', '1.5', 'abc', '']) {
      expect(() => loadWorkerConfig({ ...validWorkerEnv, DATA_RETENTION_DAYS: bad })).toThrow(
        ConfigError,
      );
    }
  });
});

describe('retention and CORS API config', () => {
  it('defaults DATA_RETENTION_DAYS to 90 and rejects wildcard CORS_ORIGIN in production', () => {
    const config = loadConfig(validEnv);
    expect(config.DATA_RETENTION_DAYS).toBe(90);
    expect(config.CORS_ORIGIN).toBeUndefined();

    expect(() => loadConfig({ ...validEnv, NODE_ENV: 'production', CORS_ORIGIN: '*' })).toThrow(
      ConfigError,
    );

    expect(
      loadConfig({
        ...validEnv,
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://dashboard.example.com',
      }).CORS_ORIGIN,
    ).toBe('https://dashboard.example.com');
  });
});
