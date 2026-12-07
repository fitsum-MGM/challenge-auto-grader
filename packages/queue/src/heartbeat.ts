import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';

export const WORKER_HEARTBEAT_PREFIX = 'grader:worker:heartbeat:';
export const DEFAULT_HEARTBEAT_TTL_SECONDS = 30;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_PING_TIMEOUT_MS = 2_000;

export interface HeartbeatLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface StartWorkerHeartbeatOptions<T = unknown> {
  queue: Queue<T>;
  workerId?: string;
  ttlSeconds?: number;
  intervalMs?: number;
  logger?: HeartbeatLogger;
}

export interface WorkerHeartbeatLoop {
  workerId: string;
  stop(): void;
}

/**
 * Write a lightweight worker heartbeat key to Redis with a short TTL.
 */
export async function writeWorkerHeartbeat<T>(
  queue: Queue<T>,
  workerId: string,
  ttlSeconds: number = DEFAULT_HEARTBEAT_TTL_SECONDS,
): Promise<void> {
  const client = await queue.backend.client;
  await client.set(`${WORKER_HEARTBEAT_PREFIX}${workerId}`, new Date().toISOString(), {
    EX: ttlSeconds,
  });
}

/**
 * Count active worker heartbeat keys in Redis using non-blocking SCAN.
 */
export async function countActiveWorkers<T>(queue: Queue<T>): Promise<number> {
  const client = await queue.backend.client;
  const keys = new Set<string>();
  let cursor = '0';

  do {
    const [nextCursor, batch] = await client.scan(cursor, {
      MATCH: `${WORKER_HEARTBEAT_PREFIX}*`,
      COUNT: 100,
    });
    cursor = nextCursor;
    for (const key of batch) {
      keys.add(key);
    }
  } while (cursor !== '0');

  return keys.size;
}

/**
 * Verify Redis connectivity with `PING` bounded by `timeoutMs`.
 */
export async function pingRedis<T>(
  queue: Queue<T>,
  timeoutMs: number = DEFAULT_PING_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Redis ping timed out'));
    }, timeoutMs);
  });

  try {
    const client = await queue.backend.client;
    const maybePing = (client as unknown as { ping?: () => Promise<unknown> }).ping;
    const checkPromise =
      typeof maybePing === 'function'
        ? maybePing.call(client)
        : client.get(`${WORKER_HEARTBEAT_PREFIX}ping`);
    await Promise.race([checkPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Periodically refresh the worker's Redis heartbeat key until `stop()` is called.
 */
export function startWorkerHeartbeatLoop<T>(
  options: StartWorkerHeartbeatOptions<T>,
): WorkerHeartbeatLoop {
  const workerId = options.workerId ?? randomUUID();
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_HEARTBEAT_TTL_SECONDS;
  const intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  let stopped = false;
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) {
      return;
    }
    inFlight = true;
    try {
      await writeWorkerHeartbeat(options.queue, workerId, ttlSeconds);
    } catch (err: unknown) {
      options.logger?.warn(
        { workerId, errorType: err instanceof Error ? err.name : 'Error' },
        'Failed to write worker heartbeat',
      );
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    workerId,
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
