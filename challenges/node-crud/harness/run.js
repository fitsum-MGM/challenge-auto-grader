'use strict';

const { runHarness } = require('./harness.js');

const MARKER = 'GRADER_REPORT_V1';

async function main() {
  const rawPort = process.env.HARNESS_PORT;
  const expectedPort =
    rawPort !== undefined && /^\d+$/.test(rawPort) ? Number(rawPort) : 3000;
  const rawReadyTimeout = process.env.HARNESS_READY_TIMEOUT_MS;
  const readyTimeoutMs =
    rawReadyTimeout !== undefined && /^\d+$/.test(rawReadyTimeout)
      ? Number(rawReadyTimeout)
      : undefined;
  const rawTotalBudget = process.env.HARNESS_TOTAL_BUDGET_MS;
  const totalBudgetMs =
    rawTotalBudget !== undefined && /^\d+$/.test(rawTotalBudget)
      ? Number(rawTotalBudget)
      : undefined;
  const rawRequestTimeout = process.env.HARNESS_REQUEST_TIMEOUT_MS;
  const requestTimeoutMs =
    rawRequestTimeout !== undefined && /^\d+$/.test(rawRequestTimeout)
      ? Number(rawRequestTimeout)
      : undefined;

  const report = await runHarness({
    expectedPort,
    readyTimeoutMs,
    totalBudgetMs,
    requestTimeoutMs,
  });

  process.stdout.write(`${MARKER} ${JSON.stringify(report)}\n`);
}

main().catch(() => {
  const fallback = {
    schemaVersion: 1,
    harness: { id: 'node-crud', version: '1.0.0' },
    port: null,
    serverReady: false,
    readyMs: null,
    tests: [],
  };
  process.stdout.write(`${MARKER} ${JSON.stringify(fallback)}\n`);
});
