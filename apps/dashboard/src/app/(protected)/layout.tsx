import type { ReactNode } from 'react';
import type { SimilarityFlagListResponse } from '@grader/shared';
import { DashboardNav } from '@/components/dashboard-nav';
import navStyles from '@/components/dashboard-nav.module.css';
import { fetchApiJson } from '@/lib/api-client';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export default async function ProtectedLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();

  let unreviewedFlagsCount = 0;
  try {
    const flagsRes = await fetchApiJson<SimilarityFlagListResponse>(
      '/similarity/flags?reviewed=false',
      { token: session.token },
    );
    unreviewedFlagsCount = flagsRes.unreviewedCount;
  } catch {
    // Keep layout resilient if similarity flag count fetch fails transiently.
  }

  return (
    <>
      <DashboardNav user={session.user} unreviewedFlagsCount={unreviewedFlagsCount} />
      <main className={navStyles.main}>{children}</main>
    </>
  );
}
