import type { ScoreResult } from '@grader/scoring';
import { describe, expect, it } from 'vitest';
import {
  COMMENT_MARKER,
  FeedbackInputError,
  FeedbackRenderError,
  renderFeedback,
  type FeedbackMode,
  type FeedbackPhase,
} from './index.js';
import { assertSafeFeedbackOutputForTest } from './render.js';

function makeScore(overrides?: {
  total?: number;
  tests?: ScoreResult['categories']['functional']['details']['tests'];
  hygieneNotes?: ScoreResult['categories']['hygiene']['notes'];
  penaltiesApplied?: ScoreResult['categories']['hygiene']['details']['penaltiesApplied'];
}): ScoreResult {
  const tests = overrides?.tests ?? [
    { id: 'req-health', level: 'required', status: 'passed', points: 2, earned: 2 },
    { id: 'req-create', level: 'required', status: 'passed', points: 2, earned: 2 },
    { id: 'req-delete', level: 'required', status: 'failed', points: 2, earned: 0 },
    { id: 'rec-sort', level: 'recommended', status: 'passed', points: 1, earned: 1 },
    { id: 'rec-filter', level: 'recommended', status: 'failed', points: 1, earned: 0 },
  ];

  const passedCount = tests.filter((t) => t.status === 'passed').length;

  return {
    scoringVersion: 1,
    total: overrides?.total ?? 87.5,
    partial: true,
    unmeasured: ['quality', 'documentation'],
    notes: [],
    tests: {
      passed: passedCount,
      total: tests.length,
    },
    categories: {
      functional: {
        status: 'measured',
        weight: 50,
        effectiveWeight: 66.67,
        score: 70,
        contribution: 46.67,
        notes: [],
        details: {
          earnedPoints: 5,
          possiblePoints: 8,
          tests,
        },
      },
      checklist: {
        status: 'measured',
        weight: 15,
        effectiveWeight: 20,
        score: 100,
        contribution: 20,
        notes: [],
        details: {
          satisfied: ['R1'],
          unsatisfied: [],
        },
      },
      hygiene: {
        status: 'measured',
        weight: 10,
        effectiveWeight: 13.33,
        score: 100,
        contribution: 13.33,
        notes: overrides?.hygieneNotes ?? [],
        details: {
          penaltiesApplied: overrides?.penaltiesApplied ?? [],
        },
      },
      quality: {
        status: 'not_measured',
        weight: 20,
        effectiveWeight: 0,
        score: null,
        contribution: 0,
        notes: ['not_measured_yet'],
        details: {},
      },
      documentation: {
        status: 'not_measured',
        weight: 5,
        effectiveWeight: 0,
        score: null,
        contribution: 0,
        notes: ['not_measured_yet'],
        details: {},
      },
    },
  };
}

describe('renderFeedback', () => {
  describe('status mapping across phases and modes', () => {
    const activeModes: Exclude<FeedbackMode, 'off'>[] = ['status_only', 'summary', 'detailed'];
    const expectedStatuses: Record<
      FeedbackPhase,
      { state: 'pending' | 'success' | 'error'; description: string }
    > = {
      running: { state: 'pending', description: 'Automated review in progress' },
      completed: { state: 'success', description: 'Automated review completed' },
      not_evaluated: {
        state: 'error',
        description: 'Automated review could not be completed; a reviewer will follow up',
      },
    };

    for (const mode of activeModes) {
      for (const phase of ['running', 'completed', 'not_evaluated'] as const) {
        it(`maps phase "${phase}" in mode "${mode}" to expected status and never "failure"`, () => {
          const result = renderFeedback(
            { phase, score: phase === 'completed' ? makeScore() : undefined },
            { mode },
          );
          expect(result.status).toEqual(expectedStatuses[phase]);
          expect(result.status?.state).not.toBe('failure');
          expect(result.status?.description.length).toBeLessThanOrEqual(140);
        });
      }
    }
  });

  describe('mode and phase comment visibility', () => {
    it('mode off returns status null and comment null', () => {
      expect(renderFeedback({ phase: 'completed', score: makeScore() }, { mode: 'off' })).toEqual({
        status: null,
        comment: null,
      });
    });

    it('mode status_only returns status and null comment', () => {
      const result = renderFeedback(
        { phase: 'completed', score: makeScore() },
        { mode: 'status_only' },
      );
      expect(result.status).toEqual({
        state: 'success',
        description: 'Automated review completed',
      });
      expect(result.comment).toBeNull();
    });

    it('phase running never has a comment even in detailed mode', () => {
      const result = renderFeedback({ phase: 'running' }, { mode: 'detailed' });
      expect(result.status).toEqual({
        state: 'pending',
        description: 'Automated review in progress',
      });
      expect(result.comment).toBeNull();
    });
  });

  describe('summary mode comment', () => {
    it('starts with COMMENT_MARKER, includes exact check counts, omits test ids, and omits total score 87.5', () => {
      const score = makeScore({ total: 87.5 });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'summary' });

      expect(result.comment).not.toBeNull();
      const comment = result.comment ?? '';
      expect(comment.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
      expect(comment).toContain('**Automated review**');
      expect(comment).toContain('Required checks: 2 of 3');
      expect(comment).toContain('Recommended checks: 1 of 2');
      expect(comment).not.toContain('req-health');
      expect(comment).not.toContain('req-create');
      expect(comment).not.toContain('req-delete');
      expect(comment).not.toContain('rec-sort');
      expect(comment).not.toContain('rec-filter');
      expect(comment).not.toContain('87.5');
      expect(comment).not.toContain('87.50');
      expect(comment).not.toContain('88');
    });

    it('omits total score 100 in summary mode', () => {
      const score = makeScore({
        total: 100,
        tests: [
          { id: 'req-one', level: 'required', status: 'passed', points: 2, earned: 2 },
          { id: 'rec-one', level: 'recommended', status: 'passed', points: 1, earned: 1 },
        ],
      });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'summary' });
      const comment = result.comment ?? '';
      expect(comment).toContain('Required checks: 1 of 1');
      expect(comment).toContain('Recommended checks: 1 of 1');
      expect(comment).not.toContain('100');
    });
  });

  describe('detailed mode comment', () => {
    it('lists every test id with PASS or FAIL mark and omits total score', () => {
      const score = makeScore({ total: 87.5 });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'detailed' });
      const comment = result.comment ?? '';

      expect(comment).toContain('The check list below is provided for information only.');
      expect(comment).toContain('- PASS `req-health`');
      expect(comment).toContain('- PASS `req-create`');
      expect(comment).toContain('- FAIL `req-delete`');
      expect(comment).toContain('- PASS `rec-sort`');
      expect(comment).toContain('- FAIL `rec-filter`');
      expect(comment).not.toContain('87.5');
      expect(comment).not.toContain('87.50');
      expect(comment).not.toContain('88');
    });
  });

  describe('not_evaluated comment', () => {
    it('renders the fixed apology text with no reason codes', () => {
      const result = renderFeedback({ phase: 'not_evaluated' }, { mode: 'summary' });
      expect(result.comment).toBe(
        [
          COMMENT_MARKER,
          '**Automated review**',
          '',
          'This submission could not be evaluated automatically. A reviewer will follow up.',
        ].join('\n'),
      );
    });

    it('renders polite size-limit message when failureReason is repo_too_large', () => {
      const result = renderFeedback(
        { phase: 'not_evaluated', failureReason: 'repo_too_large' },
        { mode: 'summary' },
      );
      expect(result.comment).toContain(
        'This repository exceeds the maximum allowed size limit for automated grading.',
      );
    });
  });

  describe('findings and notes mapping', () => {
    const expectedSentences: Array<{
      code: ScoreResult['categories']['hygiene']['notes'][number];
      sentence: string;
    }> = [
      {
        code: 'committed_node_modules',
        sentence:
          'Dependencies appear to be committed in the repository instead of installed from the lockfile.',
      },
      {
        code: 'extra_dependency',
        sentence: 'Additional dependencies were detected beyond the challenge baseline.',
      },
      {
        code: 'missing_entry',
        sentence: 'The expected application entrypoint was not found.',
      },
      {
        code: 'wrong_port',
        sentence: 'The application did not listen on the expected port.',
      },
      {
        code: 'server_exited_early',
        sentence: 'The application process exited before checks could complete.',
      },
      {
        code: 'server_not_listening',
        sentence: 'The application did not start listening within the startup window.',
      },
    ];

    for (const entry of expectedSentences) {
      it(`maps finding code "${entry.code}" to its fixed sentence`, () => {
        const score = makeScore({ hygieneNotes: [entry.code] });
        const result = renderFeedback({ phase: 'completed', score }, { mode: 'summary' });
        expect(result.comment).toContain(entry.sentence);
      });
    }

    it('ignores unknown finding codes', () => {
      const score = makeScore({
        hygieneNotes: [
          'unknown_internal_code' as unknown as ScoreResult['categories']['hygiene']['notes'][number],
        ],
      });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'summary' });
      expect(result.comment).not.toContain('unknown_internal_code');
      expect(result.comment).not.toContain('**Notes**');
    });

    it('never prints item names for extra_dependency even with hostile package names', () => {
      const hostilePkg = '@evil/pkg-<script>';
      const score = makeScore({
        hygieneNotes: ['extra_dependency'],
        penaltiesApplied: [
          {
            code: 'extra_dependency',
            points: 15,
            items: [hostilePkg],
          },
        ],
      });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'detailed' });
      const comment = result.comment ?? '';
      expect(comment).toContain(
        'Additional dependencies were detected beyond the challenge baseline.',
      );
      expect(comment).not.toContain(hostilePkg);
      expect(comment).not.toContain('evil');
      expect(comment).not.toContain('script');
    });
  });

  describe('hostile inputs and final self-check', () => {
    const hostileIds = [
      '`backtick`',
      '@user',
      '#12',
      'http://x.example',
      '<img>',
      '[link](https://evil.example)',
      'a'.repeat(300),
    ];

    for (const hostileId of hostileIds) {
      it(`drops hostile test id "${hostileId.slice(0, 24)}" from detailed output`, () => {
        const score = makeScore({
          tests: [
            { id: 'req-safe', level: 'required', status: 'passed', points: 2, earned: 2 },
            { id: hostileId, level: 'required', status: 'failed', points: 2, earned: 0 },
          ],
        });
        const result = renderFeedback({ phase: 'completed', score }, { mode: 'detailed' });
        const comment = result.comment ?? '';
        expect(comment).toContain('- PASS `req-safe`');
        expect(comment).not.toContain(hostileId);
      });
    }

    it('self-check throws FeedbackRenderError on unsafe output strings', () => {
      expect(() =>
        assertSafeFeedbackOutputForTest({
          status: { state: 'success', description: 'Automated review completed' },
          comment: `${COMMENT_MARKER}\nHello @attacker`,
        }),
      ).toThrow(FeedbackRenderError);

      expect(() =>
        assertSafeFeedbackOutputForTest({
          status: { state: 'success', description: 'Automated review completed' },
          comment: `${COMMENT_MARKER}\nSee https://evil.example`,
        }),
      ).toThrow(FeedbackRenderError);

      expect(() =>
        assertSafeFeedbackOutputForTest({
          status: { state: 'success', description: 'Automated review completed' },
          comment: `${COMMENT_MARKER}\nStray \`backtick with space\``,
        }),
      ).toThrow(FeedbackRenderError);

      expect(() =>
        assertSafeFeedbackOutputForTest(
          {
            status: { state: 'success', description: 'Automated review completed' },
            comment: `${COMMENT_MARKER}\nTotal is 87.5`,
          },
          makeScore({ total: 87.5 }),
        ),
      ).toThrow(FeedbackRenderError);
    });
  });

  describe('determinism and length bounds', () => {
    it('produces identical output across 100 renders of the same input', () => {
      const score = makeScore({ hygieneNotes: ['extra_dependency'] });
      const first = renderFeedback({ phase: 'completed', score }, { mode: 'detailed' });
      for (let i = 0; i < 100; i += 1) {
        expect(renderFeedback({ phase: 'completed', score }, { mode: 'detailed' })).toEqual(first);
      }
    });

    it('truncates 200 tests in detailed mode below 4000 characters with "and N more" without cutting code spans', () => {
      const tests: ScoreResult['categories']['functional']['details']['tests'] = Array.from(
        { length: 200 },
        (_, i) => ({
          id: `req-check-number-${String(i).padStart(3, '0')}-verification`,
          level: 'required' as const,
          status: 'passed' as const,
          points: 2,
          earned: 2,
        }),
      );
      const score = makeScore({ total: 100, tests });
      const result = renderFeedback({ phase: 'completed', score }, { mode: 'detailed' });
      const comment = result.comment ?? '';

      expect(comment.length).toBeLessThanOrEqual(4000);
      expect(comment).toMatch(/- and \d+ more$/);
      const backtickCount = (comment.match(/`/g) ?? []).length;
      expect(backtickCount % 2).toBe(0);
    });
  });

  describe('input validation', () => {
    it('throws FeedbackInputError when phase is completed without a score', () => {
      expect(() => renderFeedback({ phase: 'completed' }, { mode: 'summary' })).toThrow(
        FeedbackInputError,
      );
    });
  });

  describe('quality, hygiene, and documentation summaries', () => {
    it('renders privacy-safe quality and documentation summaries without leaking candidate text or HTML', () => {
      const score = makeScore({ total: 82 });
      score.partial = false;
      score.unmeasured = [];
      score.categories.quality = {
        status: 'measured',
        weight: 20,
        effectiveWeight: 20,
        score: 70,
        contribution: 14,
        notes: [],
        details: {
          errorCount: 2,
          warningCount: 1,
          maxComplexity: 14,
          averageComplexity: 14,
          highComplexityFiles: ['src/evil_<script>.js'],
          findings: ['2 lint error(s)', '1 high-complexity file(s)'],
        },
      };
      score.categories.hygiene.details = {
        penaltiesApplied: [],
        findings: [
          'Committed .env file detected (-30 pts)',
          '1 potential secret(s) detected (-40 pts)',
        ],
      };
      score.categories.documentation = {
        status: 'measured',
        weight: 5,
        effectiveWeight: 5,
        score: 0,
        contribution: 0,
        notes: [],
        details: {
          hasReadme: false,
          hasSetupInstructions: false,
          findings: ['Missing README.md at repository root'],
        },
      };

      const result = renderFeedback({ phase: 'completed', score }, { mode: 'summary' });
      const comment = result.comment ?? '';

      expect(comment).toContain('| Code quality: issues detected |');
      expect(comment).toContain('| Documentation: missing README |');
      expect(comment).toContain('Static analysis detected lint errors in the submission.');
      expect(comment).toContain(
        'One or more source files exceed the cyclomatic complexity threshold.',
      );
      expect(comment).toContain('Committed environment files were detected in the repository.');
      expect(comment).toContain('Potential hardcoded secrets were detected in the repository.');
      expect(comment).toContain('No README file was found at the repository root.');
      expect(comment).not.toContain('evil_');
      expect(comment).not.toContain('<script>');
      expect(comment).not.toContain('82');
    });

    it('renders flaky test stability row without leaking numeric total score', () => {
      const score = makeScore();
      const result = renderFeedback(
        {
          phase: 'completed',
          score,
          flakyRetry: {
            flakyDetected: true,
            initialPassed: 1,
            initialTotal: 4,
            retryPassed: 4,
            retryTotal: 4,
          },
        },
        { mode: 'summary' },
      );

      expect(result.comment).toContain(
        '| Test stability: flaky test detected (initial 1 of 4, retry 4 of 4) |',
      );
      expect(result.comment).not.toContain('87.5');
    });
  });
});
