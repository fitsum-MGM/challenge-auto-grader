import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';

describe('password hashing and verification', () => {
  it('verifies a matching password as true and a wrong password as false', async () => {
    const password = 'correct-horse-battery-staple';
    const stored = await hashPassword(password);

    expect(await verifyPassword(password, stored)).toBe(true);
    expect(await verifyPassword('wrong-password', stored)).toBe(false);
  });

  it('produces different hashes for the same password due to random salts and both verify', async () => {
    const password = 'same-password-123';
    const hashA = await hashPassword(password);
    const hashB = await hashPassword(password);

    expect(hashA).not.toBe(hashB);
    expect(await verifyPassword(password, hashA)).toBe(true);
    expect(await verifyPassword(password, hashB)).toBe(true);
  });

  it('produces a self-describing string that does not contain the plaintext password', async () => {
    const password = 'my-secret-password-phrase';
    const stored = await hashPassword(password);

    expect(stored).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[^$]+\$[^$]+$/);
    expect(stored).not.toContain(password);
  });

  it.each<{ label: string; getStored: () => string | Promise<string> }>([
    { label: 'empty string', getStored: () => '' },
    { label: 'locked placeholder', getStored: () => '!locked-no-login' },
    { label: 'garbage', getStored: () => 'garbage' },
    {
      label: 'truncated real hash',
      getStored: async () => {
        const realHash = await hashPassword('valid-password');
        return realHash.slice(0, Math.floor(realHash.length / 2));
      },
    },
    {
      label: 'hash with tampered cost parameters',
      getStored: async () => {
        const realHash = await hashPassword('valid-password');
        const parts = realHash.split('$');
        return [parts[0], parts[1], parts[2], 'm=32768,t=2,p=1', parts[4], parts[5]].join('$');
      },
    },
    {
      label: 'hash with out-of-bounds tampered parameters',
      getStored: async () => {
        const realHash = await hashPassword('valid-password');
        const parts = realHash.split('$');
        return [parts[0], parts[1], parts[2], 'm=0,t=0,p=0', parts[4], parts[5]].join('$');
      },
    },
  ])('returns false and never throws when verifying against $label', async ({ getStored }) => {
    const stored = await getStored();
    const result = await verifyPassword('valid-password', stored);
    expect(result).toBe(false);
  });

  it('rejects an empty password and a 1025-character password in hashPassword', async () => {
    await expect(hashPassword('')).rejects.toThrow(Error);
    await expect(hashPassword('a'.repeat(1025))).rejects.toThrow(Error);
  });

  it('round-trips Unicode passwords including Amharic characters', async () => {
    const amharicPassword = 'የይለፍ-ቃል-2026-🔑';
    const stored = await hashPassword(amharicPassword);

    expect(await verifyPassword(amharicPassword, stored)).toBe(true);
    expect(await verifyPassword('የይለፍ-ቃል-2025', stored)).toBe(false);
  });
});
