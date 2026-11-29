import { randomBytes } from 'node:crypto';
import { hashPassword, signAccessToken, verifyPassword } from '@grader/auth';
import type { PrismaClient } from '@grader/db';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createAuthMiddleware } from './auth-middleware.js';

export {
  createAuthMiddleware,
  type AuthenticatedUser,
  type AuthMiddleware,
  type AuthMiddlewareDeps,
} from './auth-middleware.js';

export interface AuthLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface AuthDeps {
  db: PrismaClient;
  jwtSecret: string;
  tokenTtlSeconds: number;
  logger: AuthLogger;
  verifyPassword?: typeof verifyPassword;
}

export interface CreateAppOptions {
  auth?: AuthDeps;
}

const loginBodySchema = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(1).max(1024),
});

function isBodyParserError(err: unknown, expectedType: string, expectedStatus: number): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as { type?: unknown; status?: unknown; statusCode?: unknown };
  return (
    record.type === expectedType ||
    record.status === expectedStatus ||
    record.statusCode === expectedStatus
  );
}

/**
 * Creates and configures the Express application.
 * No side effects — does not call listen().
 */
export function createApp(options?: CreateAppOptions): express.Express {
  const app = express();
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  if (options?.auth) {
    const deps = options.auth;
    const verifyFn = deps.verifyPassword ?? verifyPassword;
    const { requireAuth } = createAuthMiddleware({
      db: deps.db,
      jwtSecret: deps.jwtSecret,
      logger: deps.logger,
    });
    // Precomputed once at startup so unknown-account requests perform identical Argon2id work.
    const dummyHashPromise = hashPassword(randomBytes(32).toString('hex'));

    app.get('/auth/me', requireAuth, (req, res) => {
      const user = req.user;
      if (!user) {
        res
          .status(401)
          .set('WWW-Authenticate', 'Bearer')
          .set('Cache-Control', 'no-store')
          .json({ error: 'unauthorized' });
        return;
      }

      res.status(200).set('Cache-Control', 'no-store').json({
        id: user.id,
        email: user.email,
        role: user.role,
      });
    });

    app.post('/auth/login', async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const parsed = loginBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { email, password } = parsed.data;

      let user: Awaited<ReturnType<PrismaClient['user']['findUnique']>>;
      try {
        user = await deps.db.user.findUnique({ where: { email } });
      } catch (err) {
        deps.logger.error(
          { errorType: err instanceof Error ? err.name : 'Error' },
          'Database lookup failed during login',
        );
        res.status(500).json({ error: 'internal_error' });
        return;
      }

      if (!user) {
        const dummyHash = await dummyHashPromise;
        await verifyFn(password, dummyHash);

        try {
          await deps.db.auditLog.create({
            data: {
              userId: null,
              action: 'auth.login.failure',
              target: 'unknown-account',
            },
          });
        } catch (err) {
          deps.logger.error(
            { errorType: err instanceof Error ? err.name : 'Error' },
            'Failed to write login failure audit log',
          );
          res.status(500).json({ error: 'internal_error' });
          return;
        }

        deps.logger.warn({ outcome: 'failure' }, 'Login failed');
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }

      const passwordValid = await verifyFn(password, user.passwordHash);
      if (!passwordValid) {
        try {
          await deps.db.auditLog.create({
            data: {
              userId: user.id,
              action: 'auth.login.failure',
              target: user.id,
            },
          });
        } catch (err) {
          deps.logger.error(
            { userId: user.id, errorType: err instanceof Error ? err.name : 'Error' },
            'Failed to write login failure audit log',
          );
          res.status(500).json({ error: 'internal_error' });
          return;
        }

        deps.logger.warn({ userId: user.id, outcome: 'failure' }, 'Login failed');
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }

      // Write the audit row BEFORE issuing a token so un-audited logins never succeed.
      try {
        await deps.db.auditLog.create({
          data: {
            userId: user.id,
            action: 'auth.login.success',
            target: user.id,
          },
        });
      } catch (err) {
        deps.logger.error(
          { userId: user.id, errorType: err instanceof Error ? err.name : 'Error' },
          'Failed to write login success audit log',
        );
        res.status(500).json({ error: 'internal_error' });
        return;
      }

      const accessToken = await signAccessToken(
        { userId: user.id, role: user.role },
        deps.jwtSecret,
        { expiresInSeconds: deps.tokenTtlSeconds },
      );

      deps.logger.info({ userId: user.id, outcome: 'success' }, 'Login succeeded');
      res.status(200).json({
        accessToken,
        tokenType: 'Bearer',
        expiresIn: deps.tokenTtlSeconds,
      });
    });
  }

  // Final error-handling middleware: generic JSON only, never stack traces or request bodies.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (req.path === '/auth/login') {
      res.set('Cache-Control', 'no-store');
    }

    if (isBodyParserError(err, 'entity.too.large', 413)) {
      res.status(413).json({ error: 'invalid_request' });
      return;
    }

    if (isBodyParserError(err, 'entity.parse.failed', 400)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    options?.auth?.logger.error(
      {
        method: req.method,
        path: req.path,
        errorType: err instanceof Error ? err.name : 'Error',
      },
      'Unhandled request error',
    );
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
