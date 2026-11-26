import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const validEnv = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
};

describe('loadConfig', () => {
  it('parses valid input and converts PORT to a number', () => {
    const config = loadConfig({ ...validEnv, PORT: '4000' });

    expect(config.PORT).toBe(4000);
  });

  it('applies defaults for NODE_ENV, PORT, and LOG_LEVEL', () => {
    const config = loadConfig(validEnv);

    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
  });

  it('throws ConfigError when DATABASE_URL is missing', () => {
    expect(() => loadConfig({ REDIS_URL: 'redis://x' })).toThrow(ConfigError);
    expect(() => loadConfig({ REDIS_URL: 'redis://x' })).toThrow('DATABASE_URL');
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
    }
  });

  it('rejects an invalid LOG_LEVEL value', () => {
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, LOG_LEVEL: 'bogus' })).toThrow('LOG_LEVEL');
  });
});
