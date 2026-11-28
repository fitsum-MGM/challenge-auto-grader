/**
 * Raised when an access token is malformed, expired, has an invalid signature
 * or claims, or is signed/verified with an invalid secret.
 * Never exposes internal JWT library details, secrets, or raw token strings.
 */
export class InvalidTokenError extends Error {
  constructor(message = 'Invalid or expired token') {
    super(message);
    this.name = 'InvalidTokenError';
  }
}
