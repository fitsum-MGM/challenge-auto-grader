import express from 'express';

/**
 * Creates and configures the Express application.
 * No side effects — does not call listen().
 */
export function createApp(): express.Express {
  const app = express();

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  return app;
}
