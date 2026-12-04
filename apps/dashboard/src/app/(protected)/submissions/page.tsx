import type {
  ChallengeListResponse,
  SubmissionListResponse,
  SubmissionSortBy,
} from '@grader/shared';
import { fetchApiJson } from '@/lib/api-client';
import { requireSession } from '@/lib/session';
import { buildSubmissionsApiQuery } from '@/lib/submissions-format';
import { SubmissionsBrowser } from './submissions-browser';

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

export default async function SubmissionsPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}) {
  const session = await requireSession();
  const params = await searchParams;

  const challengeId = firstString(params.challengeId);
  const status = firstString(params.status);
  const minScore = firstString(params.minScore);
  const search = firstString(params.search);
  const rawSortBy = firstString(params.sortBy);
  const sortBy: SubmissionSortBy = rawSortBy === 'created_at' ? 'created_at' : 'score_total';
  const parsedPage = Number.parseInt(firstString(params.page), 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const apiQuery = buildSubmissionsApiQuery({
    challengeId,
    status,
    minScore,
    search,
    sortBy,
    page,
  });

  const [challengesRes, submissionsRes] = await Promise.all([
    fetchApiJson<ChallengeListResponse>('/challenges', { token: session.token }),
    fetchApiJson<SubmissionListResponse>(`/submissions?${apiQuery}`, { token: session.token }),
  ]);

  return (
    <SubmissionsBrowser
      challenges={challengesRes.items}
      data={submissionsRes}
      initialFilters={{
        challengeId,
        status,
        minScore,
        search,
        sortBy,
        page,
      }}
    />
  );
}
