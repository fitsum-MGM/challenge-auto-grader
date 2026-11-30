import { createPrivateKey, type KeyObject } from 'node:crypto';
import { GithubConfigError } from './errors.js';

export interface GithubAppConfig {
  appId: number;
  privateKey: KeyObject;
}

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const MIN_RSA_MODULUS_BITS = 2048;

function parseAppId(raw: string): number | null {
  if (!POSITIVE_INT_PATTERN.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function normalizePem(raw: string): string {
  const unescaped = raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
  if (unescaped.includes('-----BEGIN ')) {
    return unescaped;
  }
  const decoded = Buffer.from(raw, 'base64').toString('utf8');
  return decoded.includes('\\n') ? decoded.replace(/\\n/g, '\n') : decoded;
}

function parseRsaPrivateKey(raw: string): KeyObject | null {
  if (raw.length === 0) {
    return null;
  }
  try {
    const pem = normalizePem(raw);
    if (!pem.includes('-----BEGIN ')) {
      return null;
    }
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') {
      return null;
    }
    const modulusLength = key.asymmetricKeyDetails?.modulusLength;
    if (modulusLength === undefined || modulusLength < MIN_RSA_MODULUS_BITS) {
      return null;
    }
    return key;
  } catch {
    return null;
  }
}

/**
 * Parses and validates GitHub App configuration from environment variables.
 * Returns null when both GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are unset or empty.
 * Throws GithubConfigError listing only offending variable names when invalid or partial.
 */
export function loadGithubAppConfig(
  env: Record<string, string | undefined>,
): GithubAppConfig | null {
  const rawAppId = env.GITHUB_APP_ID?.trim() ?? '';
  const rawPrivateKey = env.GITHUB_APP_PRIVATE_KEY?.trim() ?? '';

  if (rawAppId === '' && rawPrivateKey === '') {
    return null;
  }

  const invalidVars: string[] = [];

  const appId = rawAppId === '' ? null : parseAppId(rawAppId);
  if (appId === null) {
    invalidVars.push('GITHUB_APP_ID');
  }

  const privateKey = rawPrivateKey === '' ? null : parseRsaPrivateKey(rawPrivateKey);
  if (privateKey === null) {
    invalidVars.push('GITHUB_APP_PRIVATE_KEY');
  }

  if (invalidVars.length > 0 || appId === null || privateKey === null) {
    throw new GithubConfigError(invalidVars);
  }

  return { appId, privateKey };
}
