import { NextResponse } from 'next/server';
import { isSecureCookieEnabled, SESSION_COOKIE_NAME } from '@/lib/config';

export function POST(): NextResponse {
  const response = NextResponse.json(
    { ok: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );

  response.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureCookieEnabled(),
    path: '/',
    maxAge: 0,
  });

  return response;
}
