import { describe, expect, it } from 'vitest';
import {
  COMMENT_MARKER,
  FeedbackConfigError,
  STATUS_CONTEXT,
  resolveFeedbackConfig,
  type FeedbackMode,
} from './index.js';

describe('resolveFeedbackConfig', () => {
  it('defaults undefined to summary mode', () => {
    expect(resolveFeedbackConfig(undefined)).toEqual({ mode: 'summary' });
  });

  const validModes: FeedbackMode[] = ['off', 'status_only', 'summary', 'detailed'];
  for (const mode of validModes) {
    it(`parses valid mode "${mode}"`, () => {
      expect(resolveFeedbackConfig({ mode })).toEqual({ mode });
    });
  }

  const invalidCases: Array<{ label: string; input: unknown; canary: string }> = [
    {
      label: 'unknown mode "full"',
      input: { mode: 'full_CANARY_MODE' },
      canary: 'full_CANARY_MODE',
    },
    { label: 'null', input: null, canary: 'null' },
    { label: 'a number', input: 987654, canary: '987654' },
    {
      label: 'an extra key',
      input: { mode: 'summary', extraSecret: 'CANARY_EXTRA_KEY' },
      canary: 'CANARY_EXTRA_KEY',
    },
    { label: 'empty object {}', input: {}, canary: '{}' },
  ];

  for (const testCase of invalidCases) {
    it(`rejects ${testCase.label} with FeedbackConfigError without echoing input`, () => {
      let caught: unknown;
      try {
        resolveFeedbackConfig(testCase.input);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FeedbackConfigError);
      const err = caught as FeedbackConfigError;
      expect(err.code).toBe('invalid_feedback_config');
      const serialized = [err.message, String(err), JSON.stringify(err)].join('\n');
      if (testCase.canary !== 'null' && testCase.canary !== '{}') {
        expect(serialized).not.toContain(testCase.canary);
      }
    });
  }

  it('exports expected constants', () => {
    expect(STATUS_CONTEXT).toBe('grader/auto-review');
    expect(COMMENT_MARKER).toBe('<!-- grader-feedback:v1 -->');
  });
});
