import { createHash, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@grader/db';
import type { SubmissionQueueStatsProvider, SubmissionQueueCounts } from '@grader/queue';
import type { Request } from 'express';

export interface MetricsWindowCounts {
  byStatus: Record<string, number>;
  byFailureReason: Record<string, number>;
}

export interface OperationalMetrics {
  queue: SubmissionQueueCounts;
  runs: {
    allTime: MetricsWindowCounts;
    last24h: MetricsWindowCounts;
  };
  durationMs: {
    count: number;
    avg: number;
    p50: number;
    p95: number;
  };
  sandboxTimeouts: number;
  githubApiErrors: number;
}

export interface CollectMetricsDeps {
  db: PrismaClient;
  queue: SubmissionQueueStatsProvider;
  now?: () => Date;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time comparison for an incoming metrics token header (`X-Metrics-Token` or `Bearer`).
 */
export function isMetricsTokenValid(req: Request, expectedToken: string | undefined): boolean {
  if (!expectedToken) {
    return false;
  }

  let candidate: string | undefined;
  const headerToken = req.headers['x-metrics-token'];
  if (typeof headerToken === 'string' && headerToken.length > 0) {
    candidate = headerToken;
  } else {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      candidate = authHeader.slice('Bearer '.length).trim();
    }
  }

  if (!candidate) {
    return false;
  }

  return timingSafeEqual(sha256(candidate), sha256(expectedToken));
}

function computePercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function accumulateRuns(
  rows: ReadonlyArray<{
    status: string;
    failureReason: string | null;
  }>,
): MetricsWindowCounts {
  const byStatus: Record<string, number> = {};
  const byFailureReason: Record<string, number> = {};

  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    if (row.failureReason !== null) {
      byFailureReason[row.failureReason] = (byFailureReason[row.failureReason] ?? 0) + 1;
    }
  }

  return { byStatus, byFailureReason };
}

/**
 * Collect live BullMQ queue depth and PostgreSQL grading run metrics.
 */
export async function collectOperationalMetrics(
  deps: CollectMetricsDeps,
): Promise<OperationalMetrics> {
  const now = deps.now ? deps.now() : new Date();
  const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [queue, allRuns] = await Promise.all([
    deps.queue.getSubmissionQueueCounts(),
    deps.db.gradingRun.findMany({
      select: {
        status: true,
        failureReason: true,
        startedAt: true,
        finishedAt: true,
      },
    }),
  ]);

  const recentRuns = allRuns.filter(
    (r) =>
      (r.startedAt !== null && r.startedAt >= cutoff24h) ||
      (r.finishedAt !== null && r.finishedAt >= cutoff24h),
  );

  const durations: number[] = [];
  let sandboxTimeouts = 0;
  let githubApiErrors = 0;

  for (const run of allRuns) {
    if (run.status === 'timed_out' || run.failureReason === 'timed_out') {
      sandboxTimeouts += 1;
    }
    if (run.failureReason === 'github_api_error') {
      githubApiErrors += 1;
    }
    if (run.status === 'completed' && run.startedAt !== null && run.finishedAt !== null) {
      const ms = run.finishedAt.getTime() - run.startedAt.getTime();
      if (ms >= 0) {
        durations.push(ms);
      }
    }
  }

  durations.sort((a, b) => a - b);
  const avg =
    durations.length === 0
      ? 0
      : Math.round(durations.reduce((sum, val) => sum + val, 0) / durations.length);

  return {
    queue,
    runs: {
      allTime: accumulateRuns(allRuns),
      last24h: accumulateRuns(recentRuns),
    },
    durationMs: {
      count: durations.length,
      avg,
      p50: computePercentile(durations, 0.5),
      p95: computePercentile(durations, 0.95),
    },
    sandboxTimeouts,
    githubApiErrors,
  };
}

function escapePromLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/**
 * Format operational metrics in Prometheus text exposition format.
 */
export function formatPrometheusMetrics(metrics: OperationalMetrics): string {
  const lines: string[] = [
    '# HELP grader_queue_depth Number of jobs in the submission queue by state.',
    '# TYPE grader_queue_depth gauge',
    `grader_queue_depth{state="waiting"} ${metrics.queue.waiting}`,
    `grader_queue_depth{state="active"} ${metrics.queue.active}`,
    `grader_queue_depth{state="delayed"} ${metrics.queue.delayed}`,
    `grader_queue_depth{state="completed"} ${metrics.queue.completed}`,
    `grader_queue_depth{state="failed"} ${metrics.queue.failed}`,
    '# HELP grader_runs_total Total grading runs grouped by window and status.',
    '# TYPE grader_runs_total gauge',
  ];

  for (const [status, count] of Object.entries(metrics.runs.allTime.byStatus)) {
    lines.push(`grader_runs_total{window="all_time",status="${escapePromLabel(status)}"} ${count}`);
  }
  for (const [status, count] of Object.entries(metrics.runs.last24h.byStatus)) {
    lines.push(`grader_runs_total{window="last_24h",status="${escapePromLabel(status)}"} ${count}`);
  }

  lines.push(
    '# HELP grader_runs_by_failure_reason_total Total grading runs grouped by window and failure_reason.',
    '# TYPE grader_runs_by_failure_reason_total gauge',
  );
  for (const [reason, count] of Object.entries(metrics.runs.allTime.byFailureReason)) {
    lines.push(
      `grader_runs_by_failure_reason_total{window="all_time",failure_reason="${escapePromLabel(reason)}"} ${count}`,
    );
  }
  for (const [reason, count] of Object.entries(metrics.runs.last24h.byFailureReason)) {
    lines.push(
      `grader_runs_by_failure_reason_total{window="last_24h",failure_reason="${escapePromLabel(reason)}"} ${count}`,
    );
  }

  lines.push(
    '# HELP grader_job_duration_ms Completed grading run duration in milliseconds.',
    '# TYPE grader_job_duration_ms gauge',
    `grader_job_duration_ms{stat="avg"} ${metrics.durationMs.avg}`,
    `grader_job_duration_ms{quantile="0.5"} ${metrics.durationMs.p50}`,
    `grader_job_duration_ms{quantile="0.95"} ${metrics.durationMs.p95}`,
    '# HELP grader_sandbox_timeouts_total Total sandbox timeout runs.',
    '# TYPE grader_sandbox_timeouts_total counter',
    `grader_sandbox_timeouts_total ${metrics.sandboxTimeouts}`,
    '# HELP grader_github_api_errors_total Total grading runs failed due to GitHub API errors.',
    '# TYPE grader_github_api_errors_total counter',
    `grader_github_api_errors_total ${metrics.githubApiErrors}`,
  );

  return `${lines.join('\n')}\n`;
}
