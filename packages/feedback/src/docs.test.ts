import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ScoreResult } from '@grader/scoring';
import { describe, expect, it } from 'vitest';
import {
  renderFeedback,
  type FeedbackMode,
  type FeedbackPhase,
  type FeedbackRenderResult,
} from './index.js';

interface FeedbackExampleDoc {
  mode: FeedbackMode;
  phase: FeedbackPhase;
  status: FeedbackRenderResult['status'];
  comment: FeedbackRenderResult['comment'];
}

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function makeDocFixtureScore(): ScoreResult {
  const tests: ScoreResult['categories']['functional']['details']['tests'] = [
    { id: 'req-health', level: 'required', status: 'passed', points: 2, earned: 2 },
    { id: 'req-create', level: 'required', status: 'passed', points: 2, earned: 2 },
    { id: 'req-delete', level: 'required', status: 'failed', points: 2, earned: 0 },
    { id: 'rec-sort', level: 'recommended', status: 'passed', points: 1, earned: 1 },
    { id: 'rec-filter', level: 'recommended', status: 'failed', points: 1, earned: 0 },
  ];

  return {
    scoringVersion: 1,
    total: 67.5,
    partial: true,
    unmeasured: ['quality', 'documentation'],
    notes: [],
    tests: {
      passed: 3,
      total: 5,
    },
    categories: {
      functional: {
        status: 'measured',
        weight: 50,
        effectiveWeight: 66.67,
        score: 62.5,
        contribution: 41.67,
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
        score: 75,
        contribution: 10,
        notes: ['extra_dependency'],
        details: {
          penaltiesApplied: [{ code: 'extra_dependency', points: 25 }],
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

function extractFeedbackExampleBlocks(markdown: string): FeedbackExampleDoc[] {
  const blocks: FeedbackExampleDoc[] = [];
  const regex = /```feedback-example\s*\n([\s\S]*?)\n```/g;
  for (const match of markdown.matchAll(regex)) {
    const rawBlock = match[1];
    if (rawBlock !== undefined) {
      blocks.push(JSON.parse(rawBlock) as FeedbackExampleDoc);
    }
  }
  return blocks;
}

describe('docs/feedback.md examples', () => {
  it('matches renderFeedback output for every documented example', () => {
    const markdown = readFileSync(`${REPO_ROOT}/docs/feedback.md`, 'utf8');
    const examples = extractFeedbackExampleBlocks(markdown);

    expect(examples.length).toBe(6);

    const documentedModes = new Set(examples.map((example) => example.mode));
    expect(documentedModes).toEqual(new Set(['off', 'status_only', 'summary', 'detailed']));

    const fixtureScore = makeDocFixtureScore();

    for (const example of examples) {
      const rendered = renderFeedback(
        {
          phase: example.phase,
          score: example.phase === 'completed' ? fixtureScore : undefined,
        },
        { mode: example.mode },
      );

      expect(example.status).toEqual(rendered.status);
      expect(example.comment).toEqual(rendered.comment);
    }
  });
});
