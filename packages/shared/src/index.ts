export {
  ConfigError,
  loadConfig,
  loadWorkerConfig,
  type Config,
  type WorkerConfig,
} from './config.js';
export {
  CategoryScoreSchema,
  QualityComplexityResultSchema,
  QualityDocumentationResultSchema,
  QualityHygieneResultSchema,
  QualityLintResultSchema,
  QualityResultSchema,
  type CategoryScore,
  type QualityComplexityResult,
  type QualityDocumentationResult,
  type QualityHygieneResult,
  type QualityLintResult,
  type QualityResult,
} from './quality.js';

import pino from 'pino';

/**
 * Creates a structured JSON logger bound to a service name.
 * @param level - Pino log level; defaults to 'info' if omitted.
 */
export function createLogger(name: string, level?: string): pino.Logger {
  return pino({
    level: level ?? 'info',
    // pino emits JSON by default; no transport needed.
    base: { service: name },
  });
}
