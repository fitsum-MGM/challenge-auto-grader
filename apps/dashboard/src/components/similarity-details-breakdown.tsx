import type { OverlappingFilePair } from '@grader/shared';

export interface ParsedSimilarityDetails {
  k: number | null;
  windowSize: number | null;
  matchedFingerprints: number | null;
  uniqueHashesA: number | null;
  uniqueHashesB: number | null;
  overlappingFilePairs: OverlappingFilePair[];
  reviewNote: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseSimilarityDetails(details: unknown): ParsedSimilarityDetails {
  if (!isRecord(details)) {
    return {
      k: null,
      windowSize: null,
      matchedFingerprints: null,
      uniqueHashesA: null,
      uniqueHashesB: null,
      overlappingFilePairs: [],
      reviewNote: null,
    };
  }

  const pairs: OverlappingFilePair[] = [];
  if (Array.isArray(details.overlappingFilePairs)) {
    for (const item of details.overlappingFilePairs) {
      if (
        isRecord(item) &&
        typeof item.fileA === 'string' &&
        typeof item.fileB === 'string' &&
        typeof item.matchedFingerprints === 'number'
      ) {
        pairs.push({
          fileA: item.fileA,
          fileB: item.fileB,
          matchedFingerprints: item.matchedFingerprints,
        });
      }
    }
  }

  return {
    k: typeof details.k === 'number' ? details.k : null,
    windowSize: typeof details.windowSize === 'number' ? details.windowSize : null,
    matchedFingerprints:
      typeof details.matchedFingerprints === 'number' ? details.matchedFingerprints : null,
    uniqueHashesA: typeof details.uniqueHashesA === 'number' ? details.uniqueHashesA : null,
    uniqueHashesB: typeof details.uniqueHashesB === 'number' ? details.uniqueHashesB : null,
    overlappingFilePairs: pairs,
    reviewNote: typeof details.reviewNote === 'string' ? details.reviewNote : null,
  };
}

export function SimilarityDetailsBreakdown({
  details,
  maxPairs = 5,
}: {
  details: unknown;
  maxPairs?: number;
}) {
  const parsed = parseSimilarityDetails(details);

  if (
    parsed.matchedFingerprints === null &&
    parsed.overlappingFilePairs.length === 0 &&
    !parsed.reviewNote
  ) {
    return null;
  }

  const visiblePairs = parsed.overlappingFilePairs.slice(0, maxPairs);

  return (
    <div style={{ marginTop: '8px', fontSize: '0.84rem' }}>
      {parsed.matchedFingerprints !== null ? (
        <div style={{ marginBottom: '6px' }}>
          <strong>Matched Fingerprints:</strong> {parsed.matchedFingerprints}
          {parsed.k !== null && parsed.windowSize !== null
            ? ` (k=${parsed.k}, w=${parsed.windowSize})`
            : ''}
        </div>
      ) : null}

      {visiblePairs.length > 0 ? (
        <div>
          <strong>Top Overlapping Files:</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
            {visiblePairs.map((pair, idx) => (
              <li key={`${pair.fileA}-${pair.fileB}-${idx}`}>
                <code>{pair.fileA}</code> ↔ <code>{pair.fileB}</code> ({pair.matchedFingerprints}{' '}
                matched)
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {parsed.reviewNote ? (
        <div style={{ marginTop: '6px' }}>
          <strong>Reviewer Note:</strong> {parsed.reviewNote}
        </div>
      ) : null}
    </div>
  );
}
