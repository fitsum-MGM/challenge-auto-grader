import { createHmac, timingSafeEqual } from 'node:crypto';

const SIGNATURE_HEADER_PATTERN = /^sha256=[0-9a-f]{64}$/;
const SIGNATURE_PREFIX = 'sha256=';

/**
 * Verifies a GitHub webhook X-Hub-Signature-256 header against the raw request bytes.
 * Never throws; returns false for any invalid, malformed, or mismatched input.
 */
export function verifyGithubSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
): boolean {
  try {
    if (
      !Buffer.isBuffer(rawBody) ||
      typeof header !== 'string' ||
      typeof secret !== 'string' ||
      secret.length === 0
    ) {
      return false;
    }

    if (!SIGNATURE_HEADER_PATTERN.test(header)) {
      return false;
    }

    const providedHex = header.slice(SIGNATURE_PREFIX.length);
    const providedDigest = Buffer.from(providedHex, 'hex');
    const expectedDigest = createHmac('sha256', secret).update(rawBody).digest();

    if (providedDigest.length !== expectedDigest.length) {
      return false;
    }

    return timingSafeEqual(expectedDigest, providedDigest);
  } catch {
    return false;
  }
}
