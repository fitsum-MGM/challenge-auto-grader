import type { HandlerResult, SubmissionHandler } from './handler.js';

export interface DemoHandlerLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface CreateDemoHandlerOptions {
  delayMs?: number;
  logger: DemoHandlerLogger;
}

/**
 * DEMO-ONLY handler: logs a warning and returns { outcome: 'completed' } without
 * cloning repositories, running tests, or executing candidate code.
 */
export function createDemoHandler(options: CreateDemoHandlerOptions): SubmissionHandler {
  return async ({ submissionId, runId, signal }): Promise<HandlerResult> => {
    options.logger.warn(
      { submissionId, runId, demo: true },
      'DEMO HANDLER: no grading is performed',
    );

    if (options.delayMs !== undefined && options.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }

    return { outcome: 'completed' };
  };
}
