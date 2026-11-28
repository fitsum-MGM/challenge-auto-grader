import { SignJWT, jwtVerify } from 'jose';
import { InvalidTokenError } from './errors.js';

export type TokenRole = 'admin' | 'reviewer';

export interface AccessTokenPayload {
  userId: string;
  role: TokenRole;
}

export interface SignAccessTokenOptions {
  expiresInSeconds?: number;
}

const TOKEN_ISSUER = 'grader-api';
const TOKEN_AUDIENCE = 'grader-api';
const TOKEN_ALGORITHM = 'HS256';
const DEFAULT_EXPIRES_IN_SECONDS = 900;
const MIN_SECRET_LENGTH = 32;

function getSecretKey(secret: string): Uint8Array {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new InvalidTokenError('Invalid token configuration');
  }
  return new TextEncoder().encode(secret);
}

function isValidRole(value: unknown): value is TokenRole {
  return value === 'admin' || value === 'reviewer';
}

/**
 * Signs an HS256 access token with issuer and audience set to "grader-api".
 * Rejects secrets shorter than 32 characters.
 */
export async function signAccessToken(
  payload: AccessTokenPayload,
  secret: string,
  options?: SignAccessTokenOptions,
): Promise<string> {
  const secretKey = getSecretKey(secret);

  if (
    typeof payload.userId !== 'string' ||
    payload.userId.length === 0 ||
    !isValidRole(payload.role)
  ) {
    throw new InvalidTokenError('Invalid token payload');
  }

  const expiresInSeconds = options?.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS;
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
    throw new InvalidTokenError('Invalid token expiration');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);

  return new SignJWT({ userId: payload.userId, role: payload.role })
    .setProtectedHeader({ alg: TOKEN_ALGORITHM })
    .setIssuedAt(nowSeconds)
    .setIssuer(TOKEN_ISSUER)
    .setAudience(TOKEN_AUDIENCE)
    .setExpirationTime(nowSeconds + expiresInSeconds)
    .sign(secretKey);
}

/**
 * Verifies an HS256 access token, pinning algorithm, issuer, audience, and expiry,
 * and validates the payload shape. Throws InvalidTokenError for any failure without
 * exposing internal library details, secrets, or tokens.
 */
export async function verifyAccessToken(
  token: string,
  secret: string,
): Promise<AccessTokenPayload> {
  const secretKey = getSecretKey(secret);

  if (typeof token !== 'string' || token.length === 0) {
    throw new InvalidTokenError();
  }

  let verifiedPayload: Record<string, unknown>;
  try {
    const result = await jwtVerify(token, secretKey, {
      algorithms: [TOKEN_ALGORITHM],
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
    });
    verifiedPayload = result.payload;
  } catch {
    // Intentionally discard jose's internal error message so no internal details leak.
    throw new InvalidTokenError();
  }

  const { userId, role } = verifiedPayload;
  if (typeof userId !== 'string' || userId.length === 0 || !isValidRole(role)) {
    throw new InvalidTokenError();
  }

  return { userId, role };
}
