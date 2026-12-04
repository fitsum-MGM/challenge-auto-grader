import type {
  ChallengeListResponse,
  SimilarityFlagListResponse,
  SimilarityReviewFilter,
} from '@grader/shared';
import { SimilarityFlagsBrowser } from '@/components/similarity-flags-browser';
import { fetchApiJson } from '@/lib/api-client';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

type RawSearchParams = Record<string, string | string[] | undefined>;

function firstString(value: string | string[] | undefined): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return '';
}

export default async function SimilarityPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  const session = await requireSession();
  const params = await searchParams;

  const challengeId = firstString(params.challengeId);
  const rawReviewed = firstString(params.reviewed);
  const reviewed: SimilarityReviewFilter =
    rawReviewed === 'true' || rawReviewed === 'all' ? rawReviewed : 'false';

  const query = new URLSearchParams();
  if (challengeId) {
    query.set('challengeId', challengeId);
  }
  query.set('reviewed', reviewed);

  const [challengesRes, flagsRes] = await Promise.all([
    fetchApiJson<ChallengeListResponse>('/challenges', { token: session.token }),
    fetchApiJson<SimilarityFlagListResponse>(`/similarity/flags?${query.toString()}`, {
      token: session.token,
    }),
  ]);

  return (
    <SimilarityFlagsBrowser
      challenges={challengesRes.items}
      items={flagsRes.items}
      initialChallengeId={challengeId}
      initialReviewed={reviewed}
    />
  );
}
