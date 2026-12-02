export interface RunHarnessOptions {
  baseUrl?: string;
  port?: number;
  expectedPort?: number;
  readyTimeoutMs?: number;
  totalBudgetMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  random?: () => number;
}

export interface HarnessTestResult {
  id: string;
  requirement: string;
  level: 'required' | 'recommended';
  status: 'passed' | 'failed' | 'error' | 'skipped';
  durationMs: number;
  code?: string;
  expected?: number;
  actual?: number;
}

export interface HarnessReportOutput {
  schemaVersion: 1;
  harness: {
    id: string;
    version: string;
  };
  port: number | null;
  serverReady: boolean;
  readyMs: number | null;
  tests: HarnessTestResult[];
}

export const ACCEPTED_STATUSES: Record<string, number[] | { min: number; max: number }>;
export const MAX_RESPONSE_BYTES: number;
export function parseProcNetTcpPorts(content: string): number[];
export function runHarness(options?: RunHarnessOptions): Promise<HarnessReportOutput>;
