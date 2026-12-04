import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ApiError, fetchApiJson } from './api-client';
import { SESSION_COOKIE_NAME } from './config';

export interface SessionUser {
  id: string;
  email: string;
  role: 'admin' | 'reviewer';
}

export interface SessionContext {
  user: SessionUser;
  token: string;
}

export async function getSession(): Promise<SessionContext | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return null;
  }

  try {
    const user = await fetchApiJson<SessionUser>('/auth/me', { token });
    return { user, token };
  } catch (err: unknown) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      return null;
    }
    throw err;
  }
}

export async function requireSession(): Promise<SessionContext> {
  const session = await getSession();
  if (!session) {
    redirect('/login');
  }
  return session;
}
