export interface Fingerprint {
  hash: string;
  file: string;
  line: number;
}

export interface SubmissionFingerprintProfile {
  k: number;
  windowSize: number;
  fileCount: number;
  tokenCount: number;
  fingerprints: Fingerprint[];
}

export interface OverlappingFilePair {
  fileA: string;
  fileB: string;
  matchedFingerprints: number;
}

export interface SimilarityMatchSample {
  hash: string;
  fileA: string;
  lineA: number;
  fileB: string;
  lineB: number;
}

export interface SimilarityDetails {
  k: number;
  windowSize: number;
  matchedFingerprints: number;
  uniqueHashesA: number;
  uniqueHashesB: number;
  jaccardSimilarity: number;
  containmentA: number;
  containmentB: number;
  overlappingFilePairs: OverlappingFilePair[];
  sampleMatches: SimilarityMatchSample[];
}

export interface SimilarityComparisonResult {
  similarity: number;
  jaccardSimilarity: number;
  containmentA: number;
  containmentB: number;
  matchedFingerprints: number;
  details: SimilarityDetails;
}
