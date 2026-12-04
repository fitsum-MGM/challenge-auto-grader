import Link from 'next/link';
import type { SubmissionComparisonResponse } from '@grader/shared';
import { SubmissionCompareView } from '@/components/submission-compare-view';
import styles from '@/components/submission-compare.module.css';
import { ApiError, fetchApiJson } from '@/lib/api-client';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstString(value: string | string[] | undefined): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return '';
}

export default async function CompareSubmissionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const a = firstString(params.a);
  const b = firstString(params.b);

  if (!UUID_REGEX.test(a) || !UUID_REGEX.test(b) || a === b) {
    return (
      <div>
        <div className={styles.breadcrumb}>
          <Link href="/submissions">← Back to Submissions</Link>
        </div>
        <div className={styles.errorCard} role="alert">
          Please select two distinct submissions to compare.
        </div>
      </div>
    );
  }

  let comparison: SubmissionComparisonResponse;
  try {
    comparison = await fetchApiJson<SubmissionComparisonResponse>(
      `/submissions/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`,
      { token: session.token },
    );
  } catch (err: unknown) {
    if (err instanceof ApiError && (err.status === 400 || err.status === 404)) {
      const message =
        err.code === 'challenge_mismatch'
          ? 'Only submissions from the same challenge can be compared side-by-side.'
          : 'One or both selected submissions could not be found.';
      return (
        <div>
          <div className={styles.breadcrumb}>
            <Link href="/submissions">← Back to Submissions</Link>
          </div>
          <div className={styles.errorCard} role="alert">
            {message}
          </div>
        </div>
      );
    }
    throw err;
  }

  return <SubmissionCompareView data={comparison} />;
}
