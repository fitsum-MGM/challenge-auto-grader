import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getApiBaseUrl, SESSION_COOKIE_NAME } from '@/lib/config';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  _request: Request,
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

  let upstream: Response;
  try {
    upstream = await fetch(`${getApiBaseUrl()}/submissions/${id}/regrade`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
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
