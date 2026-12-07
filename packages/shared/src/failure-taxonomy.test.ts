import { describe, expect, it } from 'vitest';
import {
  FAILURE_REASONS,
  FAILURE_REASON_DESCRIPTIONS,
  describeFailureReason,
  isFailureReason,
} from './index.js';

describe('failure-taxonomy', () => {
  it('provides descriptions and infrastructure flags for every FailureReason', () => {
    for (const reason of FAILURE_REASONS) {
      expect(isFailureReason(reason)).toBe(true);
      const info = describeFailureReason(reason);
      expect(info).toEqual(FAILURE_REASON_DESCRIPTIONS[reason]);
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.description.length).toBeGreaterThan(0);
    }
  });

  it('distinguishes infrastructure errors from candidate failures', () => {
    expect(describeFailureReason('timed_out').isInfrastructureError).toBe(true);
    expect(describeFailureReason('sandbox_error').isInfrastructureError).toBe(true);
    expect(describeFailureReason('github_api_error').isInfrastructureError).toBe(true);
    expect(describeFailureReason('repo_too_large').isInfrastructureError).toBe(false);
    expect(describeFailureReason('install_failed').isInfrastructureError).toBe(false);
  });

  it('falls back to unknown_error for unrecognized or nullish reasons', () => {
    expect(isFailureReason('something_else')).toBe(false);
    expect(describeFailureReason('something_else').reason).toBe('unknown_error');
    expect(describeFailureReason(null).reason).toBe('unknown_error');
    expect(describeFailureReason(undefined).reason).toBe('unknown_error');
  });
});
