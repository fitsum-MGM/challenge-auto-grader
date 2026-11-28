import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const validEnv = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  JWT_SECRET: '0123456789abcdef0123456789abcdef',
};

describe('loadConfig', () => {
  it('parses valid input and converts PORT to a number', () => {
    const config = loadConfig({ ...validEnv, PORT: '4000' });

    expect(config.PORT).toBe(4000);
  });

  it('applies defaults for NODE_ENV, PORT, LOG_LEVEL, and JWT_TTL_SECONDS', () => {
    const config = loadConfig(validEnv);

    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.JWT_TTL_SECONDS).toBe(900);
  });

  it('throws ConfigError when DATABASE_URL is missing', () => {
    expect(() => loadConfig({ REDIS_URL: 'redis://x', JWT_SECRET: validEnv.JWT_SECRET })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ REDIS_URL: 'redis://x', JWT_SECRET: validEnv.JWT_SECRET })).toThrow(
      'DATABASE_URL',
    );
  });

  it('throws ConfigError that lists EVERY invalid variable, not just the first', () => {
    try {
      loadConfig({});
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('REDIS_URL');
      expect(message).toContain('JWT_SECRET');
    }
  });

  it('rejects an invalid LOG_LEVEL value', () => {
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow('LOG_LEVEL');
  });

  it('throws ConfigError when JWT_SECRET is missing', () => {
    const { JWT_SECRET: _, ...envWithoutJwt } = validEnv;
    expect(() => loadConfig(envWithoutJwt)).toThrow(ConfigError);
    expect(() => loadConfig(envWithoutJwt)).toThrow('JWT_SECRET');
  });

  it('rejects a 31-character JWT_SECRET and does not include the secret value in the error', () => {
    const shortSecret = 'short-secret-value-31-chars-len';
    expect(shortSecret).toHaveLength(31);

    try {
      loadConfig({ ...validEnv, JWT_SECRET: shortSecret });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as ConfigError).message;
      expect(message).toContain('JWT_SECRET');
      expect(message).not.toContain(shortSecret);
    }
  });

  it('accepts a 32-character JWT_SECRET', () => {
    const exactSecret = 'a'.repeat(32);
    const config = loadConfig({ ...validEnv, JWT_SECRET: exactSecret });
    expect(config.JWT_SECRET).toBe(exactSecret);
  });

  it('rejects non-numeric JWT_TTL_SECONDS', () => {
    expect(() => loadConfig({ ...validEnv, JWT_TTL_SECONDS: 'not-a-number' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, JWT_TTL_SECONDS: 'not-a-number' })).toThrow(
      'JWT_TTL_SECONDS',
    );
  });
});
