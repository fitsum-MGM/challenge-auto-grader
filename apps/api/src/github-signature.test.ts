import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyGithubSignature } from './github-signature.js';

function sign(payload: string | Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

describe('verifyGithubSignature', () => {
  it('accepts the documented GitHub test vector', () => {
    const secret = "It's a Secret to Everybody";
    const payload = Buffer.from('Hello, World!', 'utf8');
    const signature = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

    expect(verifyGithubSignature(payload, signature, secret)).toBe(true);
  });

  it('returns false and never throws when header is undefined', () => {
    expect(verifyGithubSignature(Buffer.from('Hello, World!'), undefined, 'secret')).toBe(false);
  });

  it('returns false and never throws when header is an empty string', () => {
    expect(verifyGithubSignature(Buffer.from('Hello, World!'), '', 'secret')).toBe(false);
  });

  it('returns false and never throws for a sha1= signature', () => {
    const payload = Buffer.from('Hello, World!');
    const sha1Hex = createHmac('sha1', 'secret').update(payload).digest('hex');

    expect(verifyGithubSignature(payload, `sha1=${sha1Hex}`, 'secret')).toBe(false);
  });

  it('returns false and never throws for sha256= with wrong length', () => {
    const payload = Buffer.from('Hello, World!');
    const valid = sign(payload, 'secret');

    expect(verifyGithubSignature(payload, valid.slice(0, -2), 'secret')).toBe(false);
    expect(verifyGithubSignature(payload, `${valid}00`, 'secret')).toBe(false);
    expect(verifyGithubSignature(payload, 'sha256=', 'secret')).toBe(false);
  });

  it('returns false and never throws for non-hex characters', () => {
    const payload = Buffer.from('Hello, World!');
    const nonHex = `sha256=${'g'.repeat(64)}`;

    expect(verifyGithubSignature(payload, nonHex, 'secret')).toBe(false);
  });

  it('returns false and never throws for uppercase hex', () => {
    const payload = Buffer.from('Hello, World!');
    const upper = sign(payload, 'secret').replace(/^sha256=(.+)$/, (_, h: string) => {
      return `sha256=${h.toUpperCase()}`;
    });

    expect(verifyGithubSignature(payload, upper, 'secret')).toBe(false);
  });

  it('returns false for a valid signature computed for another body', () => {
    const secret = 'test-webhook-secret-at-least-32-chars';
    const otherSig = sign('{"zen":"other"}', secret);

    expect(verifyGithubSignature(Buffer.from('{"zen":"actual"}'), otherSig, secret)).toBe(false);
  });

  it('returns false for a valid signature computed with another secret', () => {
    const payload = Buffer.from('{"zen":"keep it logically awesome"}');
    const otherSig = sign(payload, 'wrong-webhook-secret-at-least-32-chars');

    expect(verifyGithubSignature(payload, otherSig, 'right-webhook-secret-at-least-32-chars')).toBe(
      false,
    );
  });
});
