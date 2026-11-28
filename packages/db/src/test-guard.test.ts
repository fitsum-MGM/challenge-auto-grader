import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from './generated/prisma/client.js';
import { truncateAllTables } from './test-guard.js';

describe('truncateAllTables', () => {
  it('refuses to run and does not issue TRUNCATE when current_database() is "grader"', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ current_database: 'grader' }]);
    const executeRawUnsafe = vi.fn().mockResolvedValue(0);
    const fakeClient = {
      $queryRaw: queryRaw,
      $executeRawUnsafe: executeRawUnsafe,
    } as unknown as PrismaClient;

    await expect(truncateAllTables(fakeClient)).rejects.toThrow();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('proceeds to TRUNCATE when current_database() is "grader_test"', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ current_database: 'grader_test' }]);
    const executeRawUnsafe = vi.fn().mockResolvedValue(0);
    const fakeClient = {
      $queryRaw: queryRaw,
      $executeRawUnsafe: executeRawUnsafe,
    } as unknown as PrismaClient;

    await expect(truncateAllTables(fakeClient)).resolves.toBeUndefined();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(executeRawUnsafe).toHaveBeenCalledTimes(1);
    expect(executeRawUnsafe.mock.calls[0]?.[0]).toContain('TRUNCATE TABLE');
  });
});
