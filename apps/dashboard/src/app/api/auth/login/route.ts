import { NextResponse } from 'next/server';
import { getApiBaseUrl, isSecureCookieEnabled, SESSION_COOKIE_NAME } from '@/lib/config';

interface LoginApiSuccess {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}

export async function POST(request: Request): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  if (typeof body !== 'object' || body === null) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const { email, password } = body as { email?: unknown; password?: unknown };
  if (
    typeof email !== 'string' ||
    email.trim().length === 0 ||
    typeof password !== 'string' ||
    password.length === 0
  ) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${getApiBaseUrl()}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email: email.trim(), password }),
      cache: 'no-store',
    });
  } catch {
    return NextResponse.json({ error: 'service_unavailable' }, { status: 502 });
  }

  if (!upstream.ok) {
    let errorCode = 'invalid_credentials';
    try {
      const errBody = (await upstream.json()) as { error?: unknown };
      if (typeof errBody.error === 'string' && errBody.error.length > 0) {
        errorCode = errBody.error;
      }
    } catch {
      // Ignore non-JSON upstream error responses.
    }
    return NextResponse.json(
      { error: errorCode },
      { status: upstream.status, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const data = (await upstream.json()) as LoginApiSuccess;
  const response = NextResponse.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );

  response.cookies.set(SESSION_COOKIE_NAME, data.accessToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureCookieEnabled(),
    path: '/',
    maxAge: typeof data.expiresIn === 'number' && data.expiresIn > 0 ? data.expiresIn : 900,
  });

  return response;
}
