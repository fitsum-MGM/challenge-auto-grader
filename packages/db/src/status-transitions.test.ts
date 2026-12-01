import { describe, expect, it } from 'vitest';
import { SubmissionStatus } from './generated/prisma/client.js';
import { isAllowedTransition } from './status-transitions.js';

const ALL_STATUSES = Object.values(SubmissionStatus);

const ALLOWED_PAIRS = new Set<string>([
  `${SubmissionStatus.queued}->${SubmissionStatus.running}`,
  `${SubmissionStatus.running}->${SubmissionStatus.queued}`,
  `${SubmissionStatus.running}->${SubmissionStatus.completed}`,
  `${SubmissionStatus.running}->${SubmissionStatus.failed}`,
  `${SubmissionStatus.running}->${SubmissionStatus.timed_out}`,
  `${SubmissionStatus.running}->${SubmissionStatus.error}`,
]);

const ALL_PAIRS: Array<{ from: SubmissionStatus; to: SubmissionStatus; expected: boolean }> =
  ALL_STATUSES.flatMap((from) =>
    ALL_STATUSES.map((to) => ({
      from,
      to,
      expected: ALLOWED_PAIRS.has(`${from}->${to}`),
    })),
  );

describe('isAllowedTransition', () => {
  it('covers all 36 (from, to) status pairs with exactly 6 allowed transitions', () => {
    expect(ALL_PAIRS).toHaveLength(36);
    expect(ALL_PAIRS.filter((pair) => pair.expected)).toHaveLength(6);
  });

  it.each(ALL_PAIRS)('returns $expected for $from -> $to', ({ from, to, expected }) => {
    expect(isAllowedTransition(from, to)).toBe(expected);
  });
});
