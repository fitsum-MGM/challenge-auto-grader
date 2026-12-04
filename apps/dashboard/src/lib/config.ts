export const SESSION_COOKIE_NAME = 'grader_session';

export function getApiBaseUrl(): string {
  const raw = process.env.API_BASE_URL ?? 'http://127.0.0.1:3000';
  return raw.replace(/\/+$/, '');
}

export function isSecureCookieEnabled(): boolean {
  if (process.env.COOKIE_SECURE === 'false') {
    return false;
  }
  return process.env.NODE_ENV === 'production';
}
