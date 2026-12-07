import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './index.js';

describe('createLogger redaction', () => {
  it('redacts token, secret, password, and authorization keys while preserving grading context', () => {
    const chunks: string[] = [];
    const dest = new Writable({
      write(chunk: Buffer | string, _encoding, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = createLogger('worker', 'info', dest);
    logger.info(
      {
        submission_id: 'sub-123',
        run_id: 'run-456',
        challenge: 'example-org/go-tasks-api',
        token: 'ghs_super_secret_token',
        clientSecret: 'super_secret_value',
        password: 'my-password',
        headers: {
          authorization: 'Bearer abcdef123456',
        },
      },
      'Grading run started',
    );

    const output = chunks.join('');
    expect(output).not.toContain('ghs_super_secret_token');
    expect(output).not.toContain('super_secret_value');
    expect(output).not.toContain('my-password');
    expect(output).not.toContain('Bearer abcdef123456');

    const parsed = JSON.parse(output) as Record<string, unknown>;
    expect(parsed.submission_id).toBe('sub-123');
    expect(parsed.run_id).toBe('run-456');
    expect(parsed.challenge).toBe('example-org/go-tasks-api');
    expect(parsed.token).toBe('[REDACTED]');
    expect(parsed.clientSecret).toBe('[REDACTED]');
    expect(parsed.password).toBe('[REDACTED]');
    expect((parsed.headers as Record<string, unknown>).authorization).toBe('[REDACTED]');
  });
});
