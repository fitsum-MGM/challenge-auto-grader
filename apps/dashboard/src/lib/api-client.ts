import { getApiBaseUrl } from './config';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`API request failed with status ${status}: ${code}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export async function fetchApiJson<T>(
  path: string,
  options?: {
    token?: string;
    method?: 'GET' | 'POST';
    body?: unknown;
  },
): Promise<T> {
  const url = `${getApiBaseUrl()}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method: options?.method ?? 'GET',
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    cache: 'no-store',
  });

  if (!response.ok) {
    let errorCode = 'request_failed';
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === 'string' && payload.error.length > 0) {
        errorCode = payload.error;
      }
    } catch {
      // Ignore non-JSON error bodies and fall back to generic error code.
    }
    throw new ApiError(response.status, errorCode);
  }

  return (await response.json()) as T;
}
