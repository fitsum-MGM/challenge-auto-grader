import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  SimilarityFlagListItemDto,
  SubmissionComparisonResponse,
  SubmissionDetailResponse,
} from '@grader/shared';
import { SimilarityFlagsBrowser } from './similarity-flags-browser';
import { SubmissionCompareView } from './submission-compare-view';
import { SubmissionDetailView } from './submission-detail-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
  }),
}));

function makeScoreBreakdown(lintErrors = 2, penaltyPoints = 15) {
  return {
    scoringVersion: 1,
    total: 74.5,
    partial: false,
    unmeasured: [],
    notes: [],
    tests: { passed: 8, total: 10 },
    categories: {
      functional: {
        status: 'measured',
        weight: 50,
        effectiveWeight: 50,
        score: 80,
        contribution: 40,
        notes: [],
        details: {
          earnedPoints: 8,
          possiblePoints: 10,
          tests: [
            {
              id: 't-create-item',
              level: 'required',
              status: 'passed',
              points: 5,
              earned: 5,
            },
          ],
        },
      },
      quality: {
        status: 'measured',
        weight: 20,
        effectiveWeight: 20,
        score: 75,
        contribution: 15,
        notes: [],
        details: {
          errorCount: lintErrors,
          warningCount: 3,
          maxComplexity: 11,
          averageComplexity: 3.45,
          highComplexityFiles: ['src/app.ts'],
          findings: ['2 lint errors in src/app.ts'],
        },
      },
      checklist: {
        status: 'measured',
        weight: 10,
        effectiveWeight: 10,
        score: 70,
        contribution: 7,
        notes: [],
        details: {
          satisfied: ['REQ-1'],
          unsatisfied: ['REQ-2'],
        },
      },
      hygiene: {
        status: 'measured',
        weight: 10,
        effectiveWeight: 10,
        score: 85,
        contribution: 8.5,
        notes: ['committed_node_modules'],
        details: {
          penaltiesApplied: [
            {
              code: 'committed_node_modules',
              points: penaltyPoints,
              items: ['node_modules/'],
            },
          ],
          findings: ['Remove node_modules from repository'],
        },
      },
      documentation: {
        status: 'measured',
        weight: 10,
        effectiveWeight: 10,
        score: 40,
        contribution: 4,
        notes: [],
        details: {
          hasReadme: true,
          hasSetupInstructions: false,
          findings: ['Add setup instructions to README.md'],
        },
      },
    },
  };
}

describe('SubmissionDetailView', () => {
  it('renders 5-category score breakdown, run history, adjustments, and escapes malicious raw logs', () => {
    const detail: SubmissionDetailResponse = {
      id: '11111111-1111-1111-1111-111111111111',
      challengeId: '22222222-2222-2222-2222-222222222222',
      candidateId: '33333333-3333-3333-3333-333333333333',
      prNumber: 14,
      commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      status: 'completed',
      createdAt: '2026-12-01T10:00:00.000Z',
      challenge: {
        id: '22222222-2222-2222-2222-222222222222',
        name: 'Node CRUD Challenge',
        repo: 'org/node-crud',
      },
      candidate: {
        id: '33333333-3333-3333-3333-333333333333',
        githubUsername: 'alice-dev',
        displayName: 'Alice',
      },
      gradingRuns: [
        {
          id: '44444444-4444-4444-4444-444444444441',
          status: 'completed',
          attempt: 2,
          startedAt: '2026-12-01T10:05:00.000Z',
          finishedAt: '2026-12-01T10:06:00.000Z',
          failureReason: null,
        },
        {
          id: '44444444-4444-4444-4444-444444444440',
          status: 'timed_out',
          attempt: 1,
          startedAt: '2026-12-01T10:00:00.000Z',
          finishedAt: '2026-12-01T10:05:00.000Z',
          failureReason: 'harness_timeout',
        },
      ],
      latestResult: {
        id: '55555555-5555-5555-5555-555555555555',
        runId: '44444444-4444-4444-4444-444444444441',
        testsPassed: 8,
        testsTotal: 10,
        quality: {},
        scoreTotal: 74.5,
        effectiveScore: 79.5,
        scoreBreakdown: makeScoreBreakdown(),
        rawLog: {
          content: '<script>alert("xss")</script><img src=x onerror="alert(1)">',
          truncated: false,
          logReference: null,
        },
        adjustments: [
          {
            id: '66666666-6666-6666-6666-666666666666',
            delta: 5,
            note: 'Clean error handling',
            reviewerId: '77777777-7777-7777-7777-777777777777',
            createdAt: '2026-12-01T11:00:00.000Z',
          },
        ],
      },
      similarityFlags: [],
    };

    const html = renderToStaticMarkup(<SubmissionDetailView detail={detail} />);

    // Header & scores
    expect(html).toContain('alice-dev — Node CRUD Challenge');
    expect(html).toContain('74.5');
    expect(html).toContain('79.5');
    expect(html).toContain('Re-grade Submission');

    // All 5 scoring categories & itemized findings
    expect(html).toContain('Functional Tests');
    expect(html).toContain('Code Quality');
    expect(html).toContain('Requirements Checklist');
    expect(html).toContain('Repository Hygiene');
    expect(html).toContain('Documentation');
    expect(html).toContain('t-create-item: passed (5/5 pts)');
    expect(html).toContain('2 lint errors in src/app.ts');
    expect(html).toContain('Unsatisfied: REQ-2');
    expect(html).toContain('Penalty committed_node_modules: -15 pts');
    expect(html).toContain('Add setup instructions to README.md');

    // Run history & adjustments
    expect(html).toContain('harness_timeout');
    expect(html).toContain('+5.00 pts');
    expect(html).toContain('Clean error handling');

    // Malicious HTML/script strings must be escaped inside <pre><code>
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });
});

describe('SubmissionCompareView', () => {
  it('renders side-by-side scores, pass rates, category sub-scores, quality metrics, and similarity flag', () => {
    const comparison: SubmissionComparisonResponse = {
      challenge: {
        id: '22222222-2222-2222-2222-222222222222',
        name: 'Node CRUD Challenge',
        repo: 'org/node-crud',
      },
      a: {
        submissionId: '11111111-1111-1111-1111-111111111111',
        prNumber: 14,
        commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 'completed',
        createdAt: '2026-12-01T10:00:00.000Z',
        candidate: {
          id: '33333333-3333-3333-3333-333333333333',
          githubUsername: 'alice-dev',
          displayName: 'Alice',
        },
        latestResult: {
          id: '55555555-5555-5555-5555-555555555551',
          runId: '44444444-4444-4444-4444-444444444441',
          testsPassed: 8,
          testsTotal: 10,
          automatedScore: 74.5,
          effectiveScore: 79.5,
          categories: {
            functional: {
              status: 'measured',
              weight: 50,
              effectiveWeight: 50,
              score: 80,
              contribution: 40,
            },
          },
          scoreBreakdown: makeScoreBreakdown(2, 15),
        },
      },
      b: {
        submissionId: '11111111-1111-1111-1111-111111111112',
        prNumber: 19,
        commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        status: 'completed',
        createdAt: '2026-12-01T10:15:00.000Z',
        candidate: {
          id: '33333333-3333-3333-3333-333333333334',
          githubUsername: 'bob-dev',
          displayName: 'Bob',
        },
        latestResult: {
          id: '55555555-5555-5555-5555-555555555552',
          runId: '44444444-4444-4444-4444-444444444442',
          testsPassed: 5,
          testsTotal: 10,
          automatedScore: 60,
          effectiveScore: 60,
          categories: {
            functional: {
              status: 'measured',
              weight: 50,
              effectiveWeight: 50,
              score: 50,
              contribution: 25,
            },
          },
          scoreBreakdown: makeScoreBreakdown(4, 0),
        },
      },
      similarityFlag: {
        id: '99999999-9999-9999-9999-999999999999',
        submissionAId: '11111111-1111-1111-1111-111111111111',
        submissionBId: '11111111-1111-1111-1111-111111111112',
        similarity: 0.912,
        details: {
          k: 5,
          windowSize: 4,
          matchedFingerprints: 24,
          overlappingFilePairs: [
            { fileA: 'src/orders.ts', fileB: 'src/invoice.ts', matchedFingerprints: 24 },
          ],
        },
        reviewed: false,
      },
    };

    const html = renderToStaticMarkup(<SubmissionCompareView data={comparison} />);

    expect(html).toContain('Side-by-Side Comparison');
    expect(html).toContain('alice-dev');
    expect(html).toContain('bob-dev');
    expect(html).toContain('8/10 (80%)');
    expect(html).toContain('5/10 (50%)');
    expect(html).toContain('74.5');
    expect(html).toContain('79.5');
    expect(html).toContain('60.0');
    expect(html).toContain('Similarity Flag Detected (91.2% similarity)');
    expect(html).toContain('Matched Fingerprints:');
    expect(html).toContain('src/orders.ts');
    expect(html).toContain('src/invoice.ts');
    expect(html).toContain('committed_node_modules (-15)');
    expect(html).toContain('Lint Errors');
    expect(html).toContain('Max Complexity');
  });
});

describe('SimilarityFlagsBrowser', () => {
  it('renders fairness disclaimer, flag cards, overlapping files, compare link, and Mark as Reviewed button', () => {
    const items: SimilarityFlagListItemDto[] = [
      {
        id: '99999999-9999-9999-9999-999999999999',
        challengeId: '22222222-2222-2222-2222-222222222222',
        challengeName: 'Node CRUD Challenge',
        submissionAId: '11111111-1111-1111-1111-111111111111',
        submissionBId: '11111111-1111-1111-1111-111111111112',
        candidateA: { id: 'a', githubUsername: 'alice-dev', prNumber: 14 },
        candidateB: { id: 'b', githubUsername: 'bob-dev', prNumber: 19 },
        similarity: 0.895,
        details: {
          k: 5,
          windowSize: 4,
          matchedFingerprints: 19,
          overlappingFilePairs: [
            { fileA: 'src/orders.ts', fileB: 'src/invoice.ts', matchedFingerprints: 19 },
          ],
        },
        reviewed: false,
      },
    ];

    const html = renderToStaticMarkup(
      <SimilarityFlagsBrowser
        challenges={[
          {
            id: '22222222-2222-2222-2222-222222222222',
            name: 'Node CRUD Challenge',
            repo: 'org/node-crud',
          },
        ]}
        items={items}
        initialChallengeId=""
        initialReviewed="false"
      />,
    );

    expect(html).toContain(
      'Similarity flags highlight structural overlap for human review and are never proof of plagiarism.',
    );
    expect(html).toContain('alice-dev (PR #14)');
    expect(html).toContain('bob-dev (PR #19)');
    expect(html).toContain('89.5% Similarity');
    expect(html).toContain('src/orders.ts');
    expect(html).toContain('Compare Side-by-Side');
    expect(html).toContain('Mark as Reviewed');
  });
});
