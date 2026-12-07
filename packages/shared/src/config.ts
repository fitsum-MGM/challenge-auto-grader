import { createPrivateKey } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

/**
 * Custom error thrown when environment configuration is invalid.
 * The message lists every invalid or missing variable.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL must not be empty'),
  REDIS_URL: z.string().min(1, 'REDIS_URL must not be empty'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  GITHUB_WEBHOOK_SECRET: z.string().min(32, 'GITHUB_WEBHOOK_SECRET must be at least 32 characters'),
  JWT_TTL_SECONDS: z.coerce
    .number()
    .int('JWT_TTL_SECONDS must be an integer')
    .min(60, 'JWT_TTL_SECONDS must be between 60 and 86400')
    .max(86400, 'JWT_TTL_SECONDS must be between 60 and 86400')
    .default(900),
  LOGIN_RATE_LIMIT_MAX: z.coerce
    .number()
    .int('LOGIN_RATE_LIMIT_MAX must be an integer')
    .min(1, 'LOGIN_RATE_LIMIT_MAX must be between 1 and 100')
    .max(100, 'LOGIN_RATE_LIMIT_MAX must be between 1 and 100')
    .default(10),
  LOGIN_RATE_LIMIT_WINDOW_SECONDS: z.coerce
    .number()
    .int('LOGIN_RATE_LIMIT_WINDOW_SECONDS must be an integer')
    .min(1, 'LOGIN_RATE_LIMIT_WINDOW_SECONDS must be between 1 and 86400')
    .max(86400, 'LOGIN_RATE_LIMIT_WINDOW_SECONDS must be between 1 and 86400')
    .default(900),
  TRUST_PROXY: z.coerce
    .number()
    .int('TRUST_PROXY must be an integer')
    .min(0, 'TRUST_PROXY must be between 0 and 10')
    .max(10, 'TRUST_PROXY must be between 0 and 10')
    .default(0),
  SUBMISSION_LIMIT_PER_HOUR: z.coerce
    .number()
    .int('SUBMISSION_LIMIT_PER_HOUR must be an integer')
    .min(1, 'SUBMISSION_LIMIT_PER_HOUR must be between 1 and 1000')
    .max(1000, 'SUBMISSION_LIMIT_PER_HOUR must be between 1 and 1000')
    .default(20),
  METRICS_TOKEN: z.string().min(16, 'METRICS_TOKEN must be at least 16 characters').optional(),
  DATA_RETENTION_DAYS: z.coerce
    .number()
    .int('DATA_RETENTION_DAYS must be an integer')
    .min(1, 'DATA_RETENTION_DAYS must be between 1 and 3650')
    .max(3650, 'DATA_RETENTION_DAYS must be between 1 and 3650')
    .default(90),
  CORS_ORIGIN: z.string().trim().min(1, 'CORS_ORIGIN must not be empty').optional(),
});

const apiConfigSchema = configSchema.superRefine((data, ctx) => {
  if (data.NODE_ENV === 'production' && data.CORS_ORIGIN === '*') {
    ctx.addIssue({
      code: 'custom',
      path: ['CORS_ORIGIN'],
      message: 'CORS_ORIGIN cannot be "*" in production',
    });
  }
});

export type Config = z.infer<typeof apiConfigSchema>;

const workerConfigBaseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL must not be empty'),
  REDIS_URL: z.string().min(1, 'REDIS_URL must not be empty'),
  WORKER_CONCURRENCY: z.coerce
    .number()
    .int('WORKER_CONCURRENCY must be an integer')
    .min(1, 'WORKER_CONCURRENCY must be between 1 and 16')
    .max(16, 'WORKER_CONCURRENCY must be between 1 and 16')
    .default(2),
  JOB_TIMEOUT_SECONDS: z.coerce
    .number()
    .int('JOB_TIMEOUT_SECONDS must be an integer')
    .min(1, 'JOB_TIMEOUT_SECONDS must be between 1 and 3600')
    .max(3600, 'JOB_TIMEOUT_SECONDS must be between 1 and 3600')
    .default(300),
  RECONCILE_INTERVAL_SECONDS: z.coerce
    .number()
    .int('RECONCILE_INTERVAL_SECONDS must be an integer')
    .min(5, 'RECONCILE_INTERVAL_SECONDS must be between 5 and 3600')
    .max(3600, 'RECONCILE_INTERVAL_SECONDS must be between 5 and 3600')
    .default(60),
  RECONCILE_AFTER_SECONDS: z.coerce
    .number()
    .int('RECONCILE_AFTER_SECONDS must be an integer')
    .min(5, 'RECONCILE_AFTER_SECONDS must be between 5 and 86400')
    .max(86400, 'RECONCILE_AFTER_SECONDS must be between 5 and 86400')
    .default(300),
  WORKER_HANDLER: z.enum(['demo', 'runner']).default('demo'),
  SANDBOX_ROOT: z.string().optional(),
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  NODE_CRUD_DEPS_IMAGE: z.string().min(1).default('grader-node-crud-deps:1'),
  NODE_CRUD_HARNESS_IMAGE: z.string().min(1).default('node:26-slim'),
  GITHUB_FEEDBACK_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  FEEDBACK_CONCURRENCY: z.coerce
    .number()
    .int('FEEDBACK_CONCURRENCY must be an integer')
    .min(1, 'FEEDBACK_CONCURRENCY must be between 1 and 8')
    .max(8, 'FEEDBACK_CONCURRENCY must be between 1 and 8')
    .default(2),
  STALE_RUN_THRESHOLD_MS: z.coerce
    .number()
    .int('STALE_RUN_THRESHOLD_MS must be an integer')
    .min(1000, 'STALE_RUN_THRESHOLD_MS must be at least 1000')
    .max(86_400_000, 'STALE_RUN_THRESHOLD_MS must be at most 86400000')
    .default(15 * 60 * 1000),
  STALE_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int('STALE_SWEEP_INTERVAL_MS must be an integer')
    .min(1000, 'STALE_SWEEP_INTERVAL_MS must be at least 1000')
    .max(3_600_000, 'STALE_SWEEP_INTERVAL_MS must be at most 3600000')
    .default(60 * 1000),
  MAX_REPO_SIZE_KB: z.coerce
    .number()
    .int('MAX_REPO_SIZE_KB must be an integer')
    .min(1, 'MAX_REPO_SIZE_KB must be at least 1')
    .max(1_048_576, 'MAX_REPO_SIZE_KB must be at most 1048576')
    .default(51_200),
  MAX_GITHUB_RETRIES: z.coerce
    .number()
    .int('MAX_GITHUB_RETRIES must be an integer')
    .min(0, 'MAX_GITHUB_RETRIES must be between 0 and 10')
    .max(10, 'MAX_GITHUB_RETRIES must be between 0 and 10')
    .default(4),
  DATA_RETENTION_DAYS: z.coerce
    .number()
    .int('DATA_RETENTION_DAYS must be an integer')
    .min(1, 'DATA_RETENTION_DAYS must be between 1 and 3650')
    .max(3650, 'DATA_RETENTION_DAYS must be between 1 and 3650')
    .default(90),
  RETENTION_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int('RETENTION_SWEEP_INTERVAL_MS must be an integer')
    .min(1000, 'RETENTION_SWEEP_INTERVAL_MS must be between 1000 and 604800000')
    .max(604_800_000, 'RETENTION_SWEEP_INTERVAL_MS must be between 1000 and 604800000')
    .default(24 * 60 * 60 * 1000),
});

const workerConfigSchema = workerConfigBaseSchema.superRefine((data, ctx) => {
  if (data.WORKER_HANDLER === 'runner') {
    if (
      !data.SANDBOX_ROOT ||
      data.SANDBOX_ROOT.includes('\0') ||
      !isAbsolute(data.SANDBOX_ROOT) ||
      data.SANDBOX_ROOT.split(/[\\/]/).includes('..')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['SANDBOX_ROOT'],
        message: 'SANDBOX_ROOT must be an absolute path when WORKER_HANDLER=runner',
      });
    }
  }

  if (data.WORKER_HANDLER === 'runner' || data.GITHUB_FEEDBACK_ENABLED) {
    if (!data.GITHUB_APP_ID || !/^[1-9]\d*$/.test(data.GITHUB_APP_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['GITHUB_APP_ID'],
        message:
          'GITHUB_APP_ID must be a positive integer when WORKER_HANDLER=runner or GITHUB_FEEDBACK_ENABLED=true',
      });
    }

    if (!data.GITHUB_APP_PRIVATE_KEY || data.GITHUB_APP_PRIVATE_KEY.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['GITHUB_APP_PRIVATE_KEY'],
        message:
          'GITHUB_APP_PRIVATE_KEY must be set when WORKER_HANDLER=runner or GITHUB_FEEDBACK_ENABLED=true',
      });
    } else {
      try {
        const normalized = data.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n');
        createPrivateKey(normalized);
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_APP_PRIVATE_KEY'],
          message: 'GITHUB_APP_PRIVATE_KEY must be a valid PEM private key',
        });
      }
    }
  }
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;

function parseWithSchema<T>(schema: z.ZodType<T>, env: Record<string, string | undefined>): T {
  const result = schema.safeParse(env);

  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }

  return result.data;
}

/**
 * Parses and validates environment variables into a typed Config.
 * Throws ConfigError whose message lists EVERY invalid/missing variable.
 * Pure function — does not read process.env itself.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  return parseWithSchema(apiConfigSchema, env);
}

/**
 * Parses and validates worker environment variables into a typed WorkerConfig.
 * Does not require API-only variables (JWT_SECRET, GITHUB_WEBHOOK_SECRET, etc.).
 * Throws ConfigError whose message lists EVERY invalid/missing variable without values.
 */
export function loadWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  return parseWithSchema(workerConfigSchema, env);
}
