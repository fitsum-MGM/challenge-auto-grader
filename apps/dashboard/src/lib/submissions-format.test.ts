import { describe, expect, it } from 'vitest';
import {
  buildSubmissionsApiQuery,
  formatSubmissionScore,
  getStatusBadgeInfo,
} from './submissions-format';

describe('submissions-format helpers', () => {
  it('distinguishes environment failures (timed_out, error) from candidate code failures', () => {
    expect(getStatusBadgeInfo('timed_out')).toEqual({
      label: 'Timed Out (Env)',
      tone: 'warning',
      isEnvironmentFailure: true,
    });
    expect(getStatusBadgeInfo('error')).toEqual({
      label: 'Runner Error',
      tone: 'warning',
      isEnvironmentFailure: true,
    });
    expect(getStatusBadgeInfo('failed')).toEqual({
      label: 'Failed',
      tone: 'danger',
      isEnvironmentFailure: false,
    });
    expect(getStatusBadgeInfo('completed')).toEqual({
      label: 'Completed',
      tone: 'success',
      isEnvironmentFailure: false,
    });
  });

  it('formats automated and adjusted effective scores accurately', () => {
    expect(formatSubmissionScore(null, null)).toEqual({
      automatedText: '—',
      effectiveText: null,
      hasAdjustment: false,
    });

    expect(formatSubmissionScore(84.5, 84.5)).toEqual({
      automatedText: '84.5',
      effectiveText: null,
      hasAdjustment: false,
    });

    expect(formatSubmissionScore(80, 85)).toEqual({
      automatedText: '80.0',
      effectiveText: '85.0',
      hasAdjustment: true,
    });
  });

  it('builds sanitized query strings for /submissions API', () => {
    const query = buildSubmissionsApiQuery({
      challengeId: '11111111-1111-1111-1111-111111111111',
      status: 'completed',
      minScore: '70',
      search: '  octocat  ',
      sortBy: 'score_total',
      page: 2,
    });

    const params = new URLSearchParams(query);
    expect(params.get('challengeId')).toBe('11111111-1111-1111-1111-111111111111');
    expect(params.get('status')).toBe('completed');
    expect(params.get('minScore')).toBe('70');
    expect(params.get('search')).toBe('octocat');
    expect(params.get('sortBy')).toBe('score_total');
    expect(params.get('sortOrder')).toBe('desc');
    expect(params.get('page')).toBe('2');
    expect(params.get('limit')).toBe('20');
  });
});
