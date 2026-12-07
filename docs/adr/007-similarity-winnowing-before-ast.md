# ADR-007: Similarity Detection by Winnowing Fingerprints First, AST Later

Status: Accepted

## Context

Reviewers need visibility into potential code-sharing or near-duplicate submissions across candidates for the same challenge, without introducing heavy language-specific parser toolchains in the initial pipeline.

## Decision

Implement similarity detection in `packages/similarity` using normalized token/k-gram winnowing fingerprints (`generateFingerprints`) stored in `results.fingerprints` and compared across submissions for the same challenge to emit `similarity_flags`. Defer language-specific AST normalization to a later iteration.

## Consequences

- Language-agnostic, fast, and deterministic fingerprinting that runs cleanly inside the worker with zero external services.
- Resilient to whitespace, comments, and simple formatting differences, though deep structural refactoring or semantic renaming is less detectable than with full AST comparison.

## Deferred Alternatives

- **Tree-sitter / language-specific AST diffing:** Deferred to keep initial runner dependencies minimal; `results.fingerprints` can be versioned or augmented with AST hashes later.
- **External plagiarism SaaS:** Rejected to avoid sending candidate code to third-party services.
