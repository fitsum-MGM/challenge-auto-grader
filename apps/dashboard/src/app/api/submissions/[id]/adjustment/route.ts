import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getApiBaseUrl, SESSION_COOKIE_NAME } from '@/lib/config';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await context.params;
  if (!UUID_REGEX.test(id)) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${getApiBaseUrl()}/submissions/${id}/adjustment`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    return NextResponse.json({ error: 'service_unavailable' }, { status: 502 });
  }

  let payload: unknown = { error: 'request_failed' };
  try {
    payload = await upstream.json();
  } catch {
    // Ignore non-JSON upstream responses.
  }

  return NextResponse.json(payload, {
    status: upstream.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
