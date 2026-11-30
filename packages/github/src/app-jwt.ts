import type { KeyObject } from 'node:crypto';
import { SignJWT } from 'jose';

export interface CreateAppJwtOptions {
  appId: number;
  privateKey: KeyObject;
  now?: () => number;
}

const CLOCK_SKEW_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 540;

/**
 * Signs a short-lived RS256 GitHub App JWT with only iss, iat, and exp claims.
 */
export async function createAppJwt(options: CreateAppJwtOptions): Promise<string> {
  const nowSeconds = Math.floor((options.now ?? (() => Math.floor(Date.now() / 1000)))());

  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(String(options.appId))
    .setIssuedAt(nowSeconds - CLOCK_SKEW_SECONDS)
    .setExpirationTime(nowSeconds + JWT_LIFETIME_SECONDS)
    .sign(options.privateKey);
}
