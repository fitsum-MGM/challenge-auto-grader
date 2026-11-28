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
  JWT_TTL_SECONDS: z.coerce
    .number()
    .int('JWT_TTL_SECONDS must be an integer')
    .min(60, 'JWT_TTL_SECONDS must be between 60 and 86400')
    .max(86400, 'JWT_TTL_SECONDS must be between 60 and 86400')
    .default(900),
});

export type Config = z.infer<typeof configSchema>;

/**
 * Parses and validates environment variables into a typed Config.
 * Throws ConfigError whose message lists EVERY invalid/missing variable.
 * Pure function — does not read process.env itself.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = configSchema.safeParse(env);

  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`);
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }

  return result.data;
}
