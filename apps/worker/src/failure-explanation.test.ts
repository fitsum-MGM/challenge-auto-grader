import { describe, expect, it } from 'vitest';
import { explainFailures, prepareSources } from './failure-explanation';

const checks = [{ id: 't1', requirement: 'R1', status: 'failed' }];
const files = [{ path: 'index.js', content: 'const a = 1;\nres.send(a);' }];
const item = { testId: 't1', explanation: 'Wrong status.', file: 'index.js', line: 2, practice: 'HTTP codes' };

describe('failure explanation', () => {
  it('keeps grounded items and drops invented ones', async () => {
    const reply = JSON.stringify([item, { ...item, line: 99 }, { ...item, testId: 'nope' }]);
    expect(await explainFailures(checks, files, async () => reply)).toEqual([item]);
  });
  it('never throws when the model fails', async () => {
    const boom = async () => {
      throw new Error('down');
    };
    expect(await explainFailures(checks, files, boom)).toEqual([]);
  });
  it('skips env files and redacts secrets', () => {
    const out = prepareSources([
      { path: '.env', content: 'X=1' },
      { path: 'a.js', content: 'const apiKey = "abc123";' },
    ]);
    expect(out.map((f) => f.path)).toEqual(['a.js']);
    expect(out[0]!.content).not.toContain('abc123');
  });
});
