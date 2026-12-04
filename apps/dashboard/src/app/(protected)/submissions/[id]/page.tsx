import { notFound } from 'next/navigation';
import type { SubmissionDetailResponse } from '@grader/shared';
import { SubmissionDetailView } from '@/components/submission-detail-view';
import { ApiError, fetchApiJson } from '@/lib/api-client';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function SubmissionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireSession();
  const { id } = await params;

  if (!UUID_REGEX.test(id)) {
    notFound();
  }

  let detail: SubmissionDetailResponse;
  try {
    detail = await fetchApiJson<SubmissionDetailResponse>(`/submissions/${id}`, {
      token: session.token,
    });
  } catch (err: unknown) {
    if (err instanceof ApiError && err.status === 404) {
      notFound();
    }
    throw err;
  }

  return <SubmissionDetailView detail={detail} />;
}
