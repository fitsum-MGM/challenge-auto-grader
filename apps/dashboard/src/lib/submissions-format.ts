import type { SubmissionSortBy, SubmissionStatusDto } from '@grader/shared';

export type StatusTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

export interface StatusBadgeInfo {
  label: string;
  tone: StatusTone;
  isEnvironmentFailure: boolean;
}

export function getStatusBadgeInfo(status: SubmissionStatusDto): StatusBadgeInfo {
  switch (status) {
    case 'completed':
      return { label: 'Completed', tone: 'success', isEnvironmentFailure: false };
    case 'running':
      return { label: 'Running', tone: 'info', isEnvironmentFailure: false };
    case 'queued':
      return { label: 'Queued', tone: 'neutral', isEnvironmentFailure: false };
    case 'failed':
      return { label: 'Failed', tone: 'danger', isEnvironmentFailure: false };
    case 'timed_out':
      return { label: 'Timed Out (Env)', tone: 'warning', isEnvironmentFailure: true };
    case 'error':
      return { label: 'Runner Error', tone: 'warning', isEnvironmentFailure: true };
  }
}

export interface FormattedScore {
  automatedText: string;
  effectiveText: string | null;
  hasAdjustment: boolean;
}

export function formatSubmissionScore(
  scoreTotal: number | null,
  effectiveScore?: number | null,
): FormattedScore {
  if (scoreTotal === null) {
    return { automatedText: '—', effectiveText: null, hasAdjustment: false };
  }

  const automatedText = scoreTotal.toFixed(1);
  if (
    effectiveScore !== undefined &&
    effectiveScore !== null &&
    Math.abs(effectiveScore - scoreTotal) >= 0.01
  ) {
    return {
      automatedText,
      effectiveText: effectiveScore.toFixed(1),
      hasAdjustment: true,
    };
  }

  return { automatedText, effectiveText: null, hasAdjustment: false };
}

export interface SubmissionsFilterState {
  challengeId?: string;
  status?: string;
  minScore?: string;
  search?: string;
  sortBy?: SubmissionSortBy;
  page?: number;
}

export function buildSubmissionsApiQuery(filters: SubmissionsFilterState): string {
  const params = new URLSearchParams();
  if (filters.challengeId) {
    params.set('challengeId', filters.challengeId);
  }
  if (filters.status) {
    params.set('status', filters.status);
  }
  if (filters.minScore !== undefined && filters.minScore.trim() !== '') {
    const parsed = Number(filters.minScore);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
      params.set('minScore', String(parsed));
    }
  }
  if (filters.search && filters.search.trim() !== '') {
    params.set('search', filters.search.trim());
  }

  const sortBy: SubmissionSortBy = filters.sortBy === 'created_at' ? 'created_at' : 'score_total';
  params.set('sortBy', sortBy);
  params.set('sortOrder', 'desc');
  params.set('page', String(filters.page && filters.page > 0 ? filters.page : 1));
  params.set('limit', '20');

  return params.toString();
}
