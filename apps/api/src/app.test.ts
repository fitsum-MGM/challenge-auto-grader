import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

describe('GET /health', () => {
  it('returns 200 and { status: ok }', async () => {
    const response = await request(createApp()).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('returns 404 for an unknown route', async () => {
    const response = await request(createApp()).get('/nonexistent');

    expect(response.status).toBe(404);
  });
});
