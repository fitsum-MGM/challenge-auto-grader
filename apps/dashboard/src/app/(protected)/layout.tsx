import type { ReactNode } from 'react';
import { DashboardNav } from '@/components/dashboard-nav';
import navStyles from '@/components/dashboard-nav.module.css';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export default async function ProtectedLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();

  return (
    <>
      <DashboardNav user={session.user} />
      <main className={navStyles.main}>{children}</main>
    </>
  );
}
