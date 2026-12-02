import { describe, expect, it } from 'vitest';
import { FindingSchema, createFinding, sanitizeFindingItems } from './index.js';

describe('Findings validation and sanitization', () => {
  it('cuts items beyond five and counts them as dropped', () => {
    const raw = ['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4', 'pkg-5', 'pkg-6', 'pkg-7'];
    const { finding, droppedCount } = createFinding({
      code: 'extra_dependency',
      level: 'warning',
      items: raw,
    });

    expect(finding.items).toEqual(['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4', 'pkg-5']);
    expect(droppedCount).toBe(2);
  });

  it('drops items with spaces, shell characters, or 215 characters and counts them', () => {
    const raw = [
      'valid-pkg',
      'bad pkg',
      'bad;rm',
      'bad$(id)',
      'a'.repeat(215),
      '@scope/valid_pkg.name~1',
    ];
    const { items, droppedCount } = sanitizeFindingItems(raw);

    expect(items).toEqual(['valid-pkg', '@scope/valid_pkg.name~1']);
    expect(droppedCount).toBe(4);
  });

  it('rejects unknown finding codes in strict schema', () => {
    const res = FindingSchema.safeParse({
      code: 'unknown_finding_code',
      level: 'warning',
    });
    expect(res.success).toBe(false);
  });
});
