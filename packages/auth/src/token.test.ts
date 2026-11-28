import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidTokenError } from './errors.js';
import { signAccessToken, verifyAccessToken } from './token.js';

const TEST_SECRET = 'a-very-strong-test-secret-at-least-32-chars';
const OTHER_SECRET = 'another-strong-test-secret-at-least-32-chars';

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

async function expectInvalidTokenError(
  promise: Promise<unknown>,
  leakedValues: string[] = [],
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(InvalidTokenError);
  if (caught instanceof Error) {
    const serialized = String(caught);
    for (const leaked of leakedValues) {
      expect(caught.message).not.toContain(leaked);
      expect(serialized).not.toContain(leaked);
    }
  }
}

describe('access token signing and verification', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('signs and verifies a token returning the same userId and role', async () => {
    const adminToken = await signAccessToken({ userId: 'user-1', role: 'admin' }, TEST_SECRET);
    const reviewerToken = await signAccessToken(
      { userId: 'user-2', role: 'reviewer' },
      TEST_SECRET,
    );

    await expect(verifyAccessToken(adminToken, TEST_SECRET)).resolves.toEqual({
      userId: 'user-1',
      role: 'admin',
    });
    await expect(verifyAccessToken(reviewerToken, TEST_SECRET)).resolves.toEqual({
      userId: 'user-2',
      role: 'reviewer',
    });
  });

  it('rejects a token signed with a different secret', async () => {
    const token = await signAccessToken({ userId: 'user-1', role: 'admin' }, TEST_SECRET);

    await expectInvalidTokenError(verifyAccessToken(token, OTHER_SECRET), [OTHER_SECRET, token]);
  });

  it('rejects an expired token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const token = await signAccessToken({ userId: 'user-1', role: 'reviewer' }, TEST_SECRET, {
      expiresInSeconds: 1,
    });

    vi.advanceTimersByTime(2000);

    await expectInvalidTokenError(verifyAccessToken(token, TEST_SECRET), [TEST_SECRET, token]);
  });

  it('rejects a token with a modified payload', async () => {
    const token = await signAccessToken({ userId: 'user-1', role: 'reviewer' }, TEST_SECRET);
    const [header, , signature] = token.split('.');

    const tamperedPayload = toBase64Url(
      JSON.stringify({
        userId: 'user-1',
        role: 'admin',
        iss: 'grader-api',
        aud: 'grader-api',
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    );
    const modifiedPayloadToken = `${header}.${tamperedPayload}.${signature}`;

    await expectInvalidTokenError(verifyAccessToken(modifiedPayloadToken, TEST_SECRET), [
      TEST_SECRET,
      modifiedPayloadToken,
    ]);
  });

  it('rejects a token with a modified signature', async () => {
    const token = await signAccessToken({ userId: 'user-1', role: 'reviewer' }, TEST_SECRET);
    const [header, payload, signature] = token.split('.');

    const modifiedSigChar = signature[0] === 'a' ? 'b' : 'a';
    const modifiedSignatureToken = `${header}.${payload}.${modifiedSigChar}${signature.slice(1)}`;

    await expectInvalidTokenError(verifyAccessToken(modifiedSignatureToken, TEST_SECRET), [
      TEST_SECRET,
      modifiedSignatureToken,
    ]);
  });

  it('rejects a token using alg: none', async () => {
    const header = toBase64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const payload = toBase64Url(
      JSON.stringify({
        userId: 'user-1',
        role: 'admin',
        iss: 'grader-api',
        aud: 'grader-api',
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    );
    const algNoneToken = `${header}.${payload}.`;

    await expectInvalidTokenError(verifyAccessToken(algNoneToken, TEST_SECRET), [
      TEST_SECRET,
      algNoneToken,
    ]);
  });

  it('rejects a token with the wrong audience', async () => {
    const secretKey = new TextEncoder().encode(TEST_SECRET);

    const wrongAudienceToken = await new SignJWT({ userId: 'user-1', role: 'admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setIssuer('grader-api')
      .setAudience('other-service')
      .setExpirationTime('15m')
      .sign(secretKey);

    await expectInvalidTokenError(verifyAccessToken(wrongAudienceToken, TEST_SECRET), [
      TEST_SECRET,
      wrongAudienceToken,
    ]);
  });

  it('rejects a token with the wrong issuer', async () => {
    const secretKey = new TextEncoder().encode(TEST_SECRET);

    const wrongIssuerToken = await new SignJWT({ userId: 'user-1', role: 'admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setIssuer('other-issuer')
      .setAudience('grader-api')
      .setExpirationTime('15m')
      .sign(secretKey);

    await expectInvalidTokenError(verifyAccessToken(wrongIssuerToken, TEST_SECRET), [
      TEST_SECRET,
      wrongIssuerToken,
    ]);
  });

  it('rejects a payload with an unknown role', async () => {
    const secretKey = new TextEncoder().encode(TEST_SECRET);
    const unknownRoleToken = await new SignJWT({ userId: 'user-1', role: 'superadmin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setIssuer('grader-api')
      .setAudience('grader-api')
      .setExpirationTime('15m')
      .sign(secretKey);

    await expectInvalidTokenError(verifyAccessToken(unknownRoleToken, TEST_SECRET), [
      TEST_SECRET,
      unknownRoleToken,
    ]);
  });

  it('rejects secrets shorter than 32 characters in signAccessToken', async () => {
    const shortSecret = 'x'.repeat(31);

    await expectInvalidTokenError(
      signAccessToken({ userId: 'user-1', role: 'admin' }, shortSecret),
      [shortSecret],
    );
  });

  it('rejects secrets shorter than 32 characters in verifyAccessToken', async () => {
    const shortSecret = 'x'.repeat(31);
    const validToken = await signAccessToken({ userId: 'user-1', role: 'admin' }, TEST_SECRET);

    await expectInvalidTokenError(verifyAccessToken(validToken, shortSecret), [
      shortSecret,
      validToken,
    ]);
  });

  it('never leaks the secret or token in err.message or String(err) across failure modes', async () => {
    const shortSecret = 'short-secret-under-32-chars';
    const validToken = await signAccessToken({ userId: 'user-1', role: 'admin' }, TEST_SECRET);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const expiringToken = await signAccessToken(
      { userId: 'user-1', role: 'reviewer' },
      TEST_SECRET,
      {
        expiresInSeconds: 1,
      },
    );
    vi.advanceTimersByTime(2000);
    vi.useRealTimers();

    const [header, payload, signature] = validToken.split('.');
    const tamperedToken = `${header}.${payload}.${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;

    const failures: Array<{ run: () => Promise<unknown>; secret: string; token?: string }> = [
      {
        run: () => verifyAccessToken(validToken, OTHER_SECRET),
        secret: OTHER_SECRET,
        token: validToken,
      },
      {
        run: () => verifyAccessToken(expiringToken, TEST_SECRET),
        secret: TEST_SECRET,
        token: expiringToken,
      },
      {
        run: () => verifyAccessToken(tamperedToken, TEST_SECRET),
        secret: TEST_SECRET,
        token: tamperedToken,
      },
      {
        run: () => signAccessToken({ userId: 'user-1', role: 'admin' }, shortSecret),
        secret: shortSecret,
      },
      {
        run: () => verifyAccessToken(validToken, shortSecret),
        secret: shortSecret,
        token: validToken,
      },
    ];

    for (const failure of failures) {
      let caught: unknown;
      try {
        await failure.run();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(InvalidTokenError);
      const err = caught as InvalidTokenError;
      expect(err.message).not.toContain(failure.secret);
      expect(String(err)).not.toContain(failure.secret);
      if (failure.token) {
        expect(err.message).not.toContain(failure.token);
        expect(String(err)).not.toContain(failure.token);
      }
    }
  });
});
