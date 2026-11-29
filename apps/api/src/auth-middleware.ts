import { verifyAccessToken } from '@grader/auth';
import type { PrismaClient, UserRole } from '@grader/db';
import type { NextFunction, Request, Response } from 'express';
import type { AuthLogger } from './app.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthenticatedUser;
  }
}

export interface AuthMiddlewareDeps {
  db: PrismaClient;
  jwtSecret: string;
  logger: AuthLogger;
}

export interface AuthMiddleware {
  requireAuth: (req: Request, res: Response, next: NextFunction) => Promise<void>;
  requireRole: (...roles: UserRole[]) => (req: Request, res: Response, next: NextFunction) => void;
}

function sendUnauthorized(res: Response): void {
  res
    .status(401)
    .set('WWW-Authenticate', 'Bearer')
    .set('Cache-Control', 'no-store')
    .json({ error: 'unauthorized' });
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (typeof headerValue !== 'string') {
    return null;
  }

  const parts = headerValue.split(' ');
  if (parts.length !== 2) {
    return null;
  }

  const [scheme, token] = parts;
  if (scheme.toLowerCase() !== 'bearer' || token.length === 0 || /\s/.test(token)) {
    return null;
  }

  return token;
}

/**
 * Creates Express authentication and role-authorization middlewares.
 */
export function createAuthMiddleware(deps: AuthMiddlewareDeps): AuthMiddleware {
  const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      sendUnauthorized(res);
      return;
    }

    let userId: string;
    try {
      const claims = await verifyAccessToken(token, deps.jwtSecret);
      userId = claims.userId;
    } catch {
      sendUnauthorized(res);
      return;
    }

    let user: AuthenticatedUser | null;
    try {
      user = await deps.db.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, role: true },
      });
    } catch (err) {
      deps.logger.error(
        {
          method: req.method,
          path: req.path,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Database lookup failed during authentication',
      );
      res.status(500).set('Cache-Control', 'no-store').json({ error: 'internal_error' });
      return;
    }

    if (!user) {
      sendUnauthorized(res);
      return;
    }

    req.user = user;
    next();
  };

  const requireRole =
    (...roles: UserRole[]) =>
    (req: Request, res: Response, next: NextFunction): void => {
      if (!req.user) {
        sendUnauthorized(res);
        return;
      }

      if (!roles.includes(req.user.role)) {
        res.status(403).set('Cache-Control', 'no-store').json({ error: 'forbidden' });
        return;
      }

      next();
    };

  return { requireAuth, requireRole };
}
