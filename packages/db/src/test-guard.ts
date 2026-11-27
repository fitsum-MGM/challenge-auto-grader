/**
 * Validate that a database connection URL targets a test database (name ending in "_test").
 * Throws before any database connection is attempted.
 */
export function assertTestDatabaseUrl(url: string | undefined): string {
  if (!url) {
    throw new Error('TEST_DATABASE_URL must be set and point to a *_test database');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL');
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against non-test database "${dbName}"`);
  }

  return url;
}
