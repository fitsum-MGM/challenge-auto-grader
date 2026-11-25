import pino from 'pino';

/**
 * Creates a structured JSON logger bound to a service name.
 * Level is controlled at runtime via LOG_LEVEL to avoid rebuilds.
 */
export function createLogger(name: string): pino.Logger {
  return pino({
    level: process.env['LOG_LEVEL'] ?? 'info',
    // pino emits JSON by default; no transport needed.
    base: { service: name },
  });
}
