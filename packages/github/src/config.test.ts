import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadGithubAppConfig } from './config.js';
import { GithubConfigError } from './errors.js';

describe('loadGithubAppConfig', () => {
  const { privateKey: rsa2048 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8Pem = rsa2048.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pkcs1Pem = rsa2048.export({ type: 'pkcs1', format: 'pem' }).toString();

  const { privateKey: rsa1024 } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const rsa1024Pem = rsa1024.export({ type: 'pkcs8', format: 'pem' }).toString();

  const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPem = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('returns null when neither GITHUB_APP_ID nor GITHUB_APP_PRIVATE_KEY is set', () => {
    expect(loadGithubAppConfig({})).toBeNull();
    expect(loadGithubAppConfig({ GITHUB_APP_ID: '', GITHUB_APP_PRIVATE_KEY: '   ' })).toBeNull();
  });

  it('accepts a PKCS#8 RSA 2048-bit PEM with real newlines', () => {
    const config = loadGithubAppConfig({
      GITHUB_APP_ID: '98765',
      GITHUB_APP_PRIVATE_KEY: pkcs8Pem,
    });

    expect(config).not.toBeNull();
    expect(config?.appId).toBe(98765);
    expect(config?.privateKey.asymmetricKeyType).toBe('rsa');
  });

  it('accepts a PKCS#1 RSA 2048-bit PEM', () => {
    const config = loadGithubAppConfig({
      GITHUB_APP_ID: '123',
      GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
    });

    expect(config).not.toBeNull();
    expect(config?.appId).toBe(123);
    expect(config?.privateKey.asymmetricKeyType).toBe('rsa');
  });

  it('accepts a PEM with literal \\n sequences', () => {
    const escapedPem = pkcs8Pem.replace(/\n/g, '\\n');
    const config = loadGithubAppConfig({
      GITHUB_APP_ID: '456',
      GITHUB_APP_PRIVATE_KEY: escapedPem,
    });

    expect(config).not.toBeNull();
    expect(config?.appId).toBe(456);
  });

  it('accepts a base64-encoded PEM', () => {
    const b64Pem = Buffer.from(pkcs8Pem, 'utf8').toString('base64');
    const config = loadGithubAppConfig({
      GITHUB_APP_ID: '789',
      GITHUB_APP_PRIVATE_KEY: b64Pem,
    });

    expect(config).not.toBeNull();
    expect(config?.appId).toBe(789);
  });

  it('rejects an EC private key with GithubConfigError', () => {
    expect(() =>
      loadGithubAppConfig({
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: ecPem,
      }),
    ).toThrow(GithubConfigError);
  });

  it('rejects a 1024-bit RSA key with GithubConfigError', () => {
    expect(() =>
      loadGithubAppConfig({
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: rsa1024Pem,
      }),
    ).toThrow(GithubConfigError);
  });

  it('rejects garbage and empty private key with GithubConfigError without leaking the value', () => {
    const garbage = 'not-a-valid-private-key-secret-xyz';

    try {
      loadGithubAppConfig({
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: garbage,
      });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(GithubConfigError);
      const configErr = err as GithubConfigError;
      expect(configErr.invalidVariables).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(configErr.message).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(configErr.message).not.toContain(garbage);
    }

    expect(() =>
      loadGithubAppConfig({
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: '',
      }),
    ).toThrow(GithubConfigError);
  });

  it('rejects invalid GITHUB_APP_ID values ("abc", "0", "-5")', () => {
    for (const badId of ['abc', '0', '-5']) {
      try {
        loadGithubAppConfig({
          GITHUB_APP_ID: badId,
          GITHUB_APP_PRIVATE_KEY: pkcs8Pem,
        });
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(GithubConfigError);
        const configErr = err as GithubConfigError;
        expect(configErr.invalidVariables).toContain('GITHUB_APP_ID');
        expect(configErr.message).not.toContain(pkcs8Pem);
      }
    }
  });

  it('rejects when only one of the two variables is set', () => {
    expect(() => loadGithubAppConfig({ GITHUB_APP_ID: '123' })).toThrow(GithubConfigError);
    expect(() => loadGithubAppConfig({ GITHUB_APP_PRIVATE_KEY: pkcs8Pem })).toThrow(
      GithubConfigError,
    );
  });
});
