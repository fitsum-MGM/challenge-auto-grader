import { generateKeyPairSync } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { createAppJwt } from './app-jwt.js';

describe('createAppJwt', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherPair = generateKeyPairSync('rsa', { modulusLength: 2048 });

  it('sets RS256 header and exact iss, iat, and exp claims', async () => {
    const fixedNow = 1_700_000_000;
    const token = await createAppJwt({
      appId: 12345,
      privateKey,
      now: () => fixedNow,
    });

    const header = decodeProtectedHeader(token);
    expect(header.alg).toBe('RS256');

    const { payload } = await jwtVerify(token, publicKey, {
      currentDate: new Date(fixedNow * 1000),
    });

    expect(payload.iss).toBe('12345');
    expect(payload.iat).toBe(fixedNow - 60);
    expect(payload.exp).toBe(fixedNow + 540);
    expect((payload.exp as number) - (payload.iat as number)).toBeLessThanOrEqual(600);
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'iss']);
  });

  it('fails verification when verified with a different public key', async () => {
    const fixedNow = 1_700_000_000;
    const token = await createAppJwt({
      appId: 12345,
      privateKey,
      now: () => fixedNow,
    });

    await expect(
      jwtVerify(token, otherPair.publicKey, {
        currentDate: new Date(fixedNow * 1000),
      }),
    ).rejects.toThrow();
  });
});
