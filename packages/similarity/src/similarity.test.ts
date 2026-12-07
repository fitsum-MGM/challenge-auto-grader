import { describe, expect, it } from 'vitest';
import {
  compareFingerprints,
  computeFileHash,
  filterSourceFiles,
  generateFingerprints,
  isSupportedSourcePath,
  normalizeSource,
  tokenizeSource,
} from './index.js';

describe('isSupportedSourcePath & filterSourceFiles', () => {
  it('excludes node_modules, dist, lockfiles, declarations, and test files', () => {
    expect(isSupportedSourcePath('src/index.ts')).toBe(true);
    expect(isSupportedSourcePath('src/app.jsx')).toBe(true);
    expect(isSupportedSourcePath('src/routes/items.mjs')).toBe(true);
    expect(isSupportedSourcePath('cmd/server/main.go')).toBe(true);

    expect(isSupportedSourcePath('node_modules/express/index.js')).toBe(false);
    expect(isSupportedSourcePath('vendor/github.com/pkg/errors/errors.go')).toBe(false);
    expect(isSupportedSourcePath('dist/index.js')).toBe(false);
    expect(isSupportedSourcePath('package-lock.json')).toBe(false);
    expect(isSupportedSourcePath('go.mod')).toBe(false);
    expect(isSupportedSourcePath('go.sum')).toBe(false);
    expect(isSupportedSourcePath('src/index.test.ts')).toBe(false);
    expect(isSupportedSourcePath('src/index.spec.js')).toBe(false);
    expect(isSupportedSourcePath('cmd/server/main_test.go')).toBe(false);
    expect(isSupportedSourcePath('tests/api.ts')).toBe(false);
    expect(isSupportedSourcePath('src/types.d.ts')).toBe(false);
  });

  it('excludes starter template files by hash and path', () => {
    const starterCode = 'export function starter() { return 42; }\n';
    const candidateCode = 'export function solve(x: number) { return x * 2; }\n';
    const templateHashes = new Set([computeFileHash(starterCode)]);

    const filtered = filterSourceFiles(
      [
        { path: 'src/starter.ts', content: starterCode },
        { path: 'src/solution.ts', content: candidateCode },
        { path: 'src/solution.test.ts', content: 'test("ok", () => {})' },
      ],
      { templateHashes },
    );

    expect(filtered).toEqual([{ path: 'src/solution.ts', content: candidateCode }]);
  });
});

describe('tokenizeSource & normalizeSource', () => {
  it('strips comments, collapses whitespace, and normalizes literals and identifiers', () => {
    const src = `
      // single line comment
      /* multi-line
         comment */
      export async function fetchUser(userId: number) {
        const label = "user-" + 42;
        return label;
      }
    `;

    const tokens = tokenizeSource(src);
    expect(tokens[0]).toEqual({ value: 'export', line: 5 });
    expect(tokens[1]).toEqual({ value: 'async', line: 5 });
    expect(tokens[2]).toEqual({ value: 'function', line: 5 });
    expect(tokens[3]).toEqual({ value: '$ID', line: 5 });

    const normalized = normalizeSource(src);
    expect(normalized).toBe(
      'export async function $ID ( $ID : number ) { const $ID = $STR + $NUM ; return $ID ; }',
    );
  });

  it('normalizes Go source files while stripping // and /* */ comments', () => {
    const goSrc = `
      package main

      import "fmt"

      // Item represents a record
      type Item struct {
        ID int
      }

      /* SumItems adds values */
      func SumItems(items []Item) int {
        total := 0
        for _, it := range items {
          if it.ID > 0 {
            total += it.ID
          }
        }
        fmt.Println(\`done\\\`)
        return total
      }
    `;

    const normalized = normalizeSource(goSrc, { language: 'go' });
    expect(normalized).toBe(
      'package $ID import $STR type $ID struct { $ID int } func $ID ( $ID [ ] $ID ) int { $ID := $NUM for $ID , $ID := range $ID { if $ID . $ID > $NUM { $ID += $ID . $ID } } $ID . $ID ( $STR ) return $ID }',
    );
  });
});

describe('generateFingerprints & compareFingerprints', () => {
  const baseImplementation = `
    export async function createOrder(items: Array<{ price: number; qty: number }>, taxRate: number) {
      let subtotal = 0;
      for (const item of items) {
        if (item.qty <= 0) {
          throw new Error('Invalid quantity');
        }
        subtotal += item.price * item.qty;
      }
      const tax = subtotal * taxRate;
      return { subtotal, tax, total: subtotal + tax };
    }
  `;

  it('returns similarity === 1.0 for identical files', () => {
    const profileA = generateFingerprints([{ path: 'src/orders.ts', content: baseImplementation }]);
    const profileB = generateFingerprints([{ path: 'src/orders.ts', content: baseImplementation }]);

    const result = compareFingerprints(profileA, profileB);
    expect(result.similarity).toBe(1.0);
    expect(result.jaccardSimilarity).toBe(1.0);
    expect(result.containmentA).toBe(1.0);
    expect(result.containmentB).toBe(1.0);
    expect(result.matchedFingerprints).toBeGreaterThan(0);
    expect(result.details.k).toBe(5);
    expect(result.details.windowSize).toBe(4);
    expect(result.details.overlappingFilePairs[0]).toMatchObject({
      fileA: 'src/orders.ts',
      fileB: 'src/orders.ts',
    });
  });

  it('returns similarity >= 0.85 for variable-renamed and comment/whitespace-altered clones', () => {
    const renamedClone = `
      /* Rewritten variable names and formatting */
      export async function calculateInvoice(
        lineItems: Array<{ cost: number; count: number }>,
        rate: number
      ) {
        // initialize accumulator
        let totalAmount = 0;
        for (const entry of lineItems) {
          if (entry.count <= 0) {
            throw new Error("Quantity must be positive");
          }
          totalAmount += entry.cost * entry.count;
        }
        const computedTax = totalAmount * rate;
        return { totalAmount, computedTax, grandTotal: totalAmount + computedTax };
      }
    `;

    const profileA = generateFingerprints([{ path: 'src/orders.ts', content: baseImplementation }]);
    const profileB = generateFingerprints([{ path: 'src/invoice.ts', content: renamedClone }]);

    const result = compareFingerprints(profileA, profileB);
    expect(result.similarity).toBeGreaterThanOrEqual(0.85);
    expect(result.details.sampleMatches.length).toBeGreaterThan(0);
  });

  it('returns similarity < 0.25 for completely unrelated implementations', () => {
    const unrelatedImplementation = `
      import crypto from 'node:crypto';

      export class RateLimiter {
        private buckets = new Map<string, number[]>();

        allow(key: string, nowMs: number, windowMs: number, maxHits: number): boolean {
          const hits = (this.buckets.get(key) ?? []).filter((ts) => nowMs - ts < windowMs);
          if (hits.length >= maxHits) {
            this.buckets.set(key, hits);
            return false;
          }
          hits.push(nowMs);
          this.buckets.set(key, hits);
          return true;
        }
      }
    `;

    const profileA = generateFingerprints([{ path: 'src/orders.ts', content: baseImplementation }]);
    const profileB = generateFingerprints([
      { path: 'src/rate-limiter.ts', content: unrelatedImplementation },
    ]);

    const result = compareFingerprints(profileA, profileB);
    expect(result.similarity).toBeLessThan(0.25);
  });

  it('excludes starter template files so shared boilerplate does not inflate similarity', () => {
    const starter = `
      export function createServer() {
        const routes: string[] = [];
        return {
          register(path: string) {
            routes.push(path);
          },
          list() {
            return routes;
          },
        };
      }
    `;
    const templateHashes = new Set([computeFileHash(starter)]);

    const profileA = generateFingerprints(
      [
        { path: 'src/server.ts', content: starter },
        { path: 'src/orders.ts', content: baseImplementation },
      ],
      { templateHashes },
    );
    const profileB = generateFingerprints(
      [
        { path: 'src/server.ts', content: starter },
        {
          path: 'src/health.ts',
          content: 'export function checkHealth(ok: boolean) { return ok ? 200 : 503; }',
        },
      ],
      { templateHashes },
    );

    const result = compareFingerprints(profileA, profileB);
    expect(result.similarity).toBeLessThan(0.25);
    expect(profileA.fileCount).toBe(1);
    expect(profileB.fileCount).toBe(1);
  });

  it('handles empty and tiny submissions without division by zero', () => {
    const emptyA = generateFingerprints([]);
    const tinyB = generateFingerprints([{ path: 'src/tiny.ts', content: 'const x = 1;' }]);

    const resEmpty = compareFingerprints(emptyA, emptyA);
    expect(resEmpty.similarity).toBe(0);
    expect(resEmpty.containmentA).toBe(0);
    expect(resEmpty.containmentB).toBe(0);
    expect(resEmpty.matchedFingerprints).toBe(0);

    const resTiny = compareFingerprints(emptyA, tinyB);
    expect(resTiny.similarity).toBe(0);
    expect(Number.isNaN(resTiny.similarity)).toBe(false);
  });
});
