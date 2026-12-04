import type {
  Fingerprint,
  OverlappingFilePair,
  SimilarityComparisonResult,
  SimilarityMatchSample,
  SubmissionFingerprintProfile,
} from '@grader/shared';

const MAX_OVERLAPPING_PAIRS = 20;
const MAX_SAMPLE_MATCHES = 20;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function groupByHash(fingerprints: readonly Fingerprint[]): Map<string, Fingerprint[]> {
  const map = new Map<string, Fingerprint[]>();
  for (const fp of fingerprints) {
    const list = map.get(fp.hash);
    if (list) {
      list.push(fp);
    } else {
      map.set(fp.hash, [fp]);
    }
  }
  return map;
}

/**
 * Compare two submission fingerprint profiles and compute symmetric Jaccard similarity,
 * directional containment, matched fingerprint count, and top overlapping file pairs.
 */
export function compareFingerprints(
  a: SubmissionFingerprintProfile,
  b: SubmissionFingerprintProfile,
): SimilarityComparisonResult {
  if (a.k !== b.k || a.windowSize !== b.windowSize) {
    throw new Error(
      `Cannot compare fingerprint profiles with mismatched parameters: (${a.k}, ${a.windowSize}) vs (${b.k}, ${b.windowSize})`,
    );
  }

  const mapA = groupByHash(a.fingerprints);
  const mapB = groupByHash(b.fingerprints);

  const uniqueHashesA = mapA.size;
  const uniqueHashesB = mapB.size;

  let matchedFingerprints = 0;
  const pairCounts = new Map<string, OverlappingFilePair>();
  const sampleMatches: SimilarityMatchSample[] = [];

  for (const [hash, listA] of mapA.entries()) {
    const listB = mapB.get(hash);
    if (!listB) {
      continue;
    }

    matchedFingerprints += 1;

    const seenPairsForHash = new Set<string>();
    for (const fpA of listA) {
      for (const fpB of listB) {
        const pairKey = `${fpA.file}\0${fpB.file}`;
        if (!seenPairsForHash.has(pairKey)) {
          seenPairsForHash.add(pairKey);
          const existing = pairCounts.get(pairKey);
          if (existing) {
            existing.matchedFingerprints += 1;
          } else {
            pairCounts.set(pairKey, {
              fileA: fpA.file,
              fileB: fpB.file,
              matchedFingerprints: 1,
            });
          }
        }
      }
    }

    if (sampleMatches.length < MAX_SAMPLE_MATCHES) {
      sampleMatches.push({
        hash,
        fileA: listA[0].file,
        lineA: listA[0].line,
        fileB: listB[0].file,
        lineB: listB[0].line,
      });
    }
  }

  const unionSize = uniqueHashesA + uniqueHashesB - matchedFingerprints;
  const jaccardSimilarity = unionSize === 0 ? 0 : round4(matchedFingerprints / unionSize);
  const containmentA = uniqueHashesA === 0 ? 0 : round4(matchedFingerprints / uniqueHashesA);
  const containmentB = uniqueHashesB === 0 ? 0 : round4(matchedFingerprints / uniqueHashesB);

  const overlappingFilePairs = Array.from(pairCounts.values())
    .sort((x, y) => y.matchedFingerprints - x.matchedFingerprints)
    .slice(0, MAX_OVERLAPPING_PAIRS);

  return {
    similarity: jaccardSimilarity,
    jaccardSimilarity,
    containmentA,
    containmentB,
    matchedFingerprints,
    details: {
      k: a.k,
      windowSize: a.windowSize,
      matchedFingerprints,
      uniqueHashesA,
      uniqueHashesB,
      jaccardSimilarity,
      containmentA,
      containmentB,
      overlappingFilePairs,
      sampleMatches,
    },
  };
}
