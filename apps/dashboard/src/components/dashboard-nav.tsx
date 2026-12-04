'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { SessionUser } from '@/lib/session';
import styles from './dashboard-nav.module.css';

export function DashboardNav({ user }: { user: SessionUser }) {
  const router = useRouter();
  const [loggingOut, setLoggingOut] = useState(false);

  async function handleLogout(): Promise<void> {
    setLoggingOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
      router.push('/login');
      router.refresh();
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Link href="/submissions" className={styles.brand}>
            Challenge Auto-Grader
          </Link>
          <div className={styles.userControls}>
            <span className={styles.userEmail}>{user.email}</span>
            <span className={styles.roleBadge}>{user.role}</span>
            <button
              type="button"
              className={styles.logoutButton}
              disabled={loggingOut}
              onClick={() => {
                void handleLogout();
              }}
            >
              {loggingOut ? 'Signing out...' : 'Log out'}
            </button>
          </div>
        </div>
      </header>
      <div className={styles.advisoryBanner} role="status">
        <div className={styles.advisoryInner}>
          <strong>Advisory Score — Human Review Required:</strong>
          <span>
            Automated scores and similarity flags are advisory signals only and must be reviewed by
            a human evaluator before making hiring decisions.
          </span>
        </div>
      </div>
    </>
  );
}
