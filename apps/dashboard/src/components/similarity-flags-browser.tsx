'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type {
  ChallengeSummaryDto,
  SimilarityFlagListItemDto,
  SimilarityReviewFilter,
} from '@grader/shared';
import { SimilarityDetailsBreakdown } from './similarity-details-breakdown';
import styles from './similarity-flags.module.css';

interface SimilarityFlagsBrowserProps {
  challenges: ChallengeSummaryDto[];
  items: SimilarityFlagListItemDto[];
  initialChallengeId: string;
  initialReviewed: SimilarityReviewFilter;
}

export function SimilarityFlagsBrowser({
  challenges,
  items,
  initialChallengeId,
  initialReviewed,
}: SimilarityFlagsBrowserProps) {
  const router = useRouter();
  const [challengeId, setChallengeId] = useState(initialChallengeId);
  const [reviewed, setReviewed] = useState<SimilarityReviewFilter>(initialReviewed);
  const [notesById, setNotesById] = useState<Record<string, string>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  function applyFilters(nextChallengeId: string, nextReviewed: SimilarityReviewFilter): void {
    const params = new URLSearchParams();
    if (nextChallengeId) {
      params.set('challengeId', nextChallengeId);
    }
    if (nextReviewed !== 'all') {
      params.set('reviewed', nextReviewed);
    }
    const query = params.toString();
    router.push(query ? `/similarity?${query}` : '/similarity');
  }

  async function handleMarkReviewed(flagId: string): Promise<void> {
    setPendingId(flagId);
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[flagId];
      return next;
    });

    try {
      const note = notesById[flagId]?.trim();
      const response = await fetch(`/api/similarity/flags/${flagId}/review`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewed: true,
          ...(note ? { note } : {}),
        }),
      });

      if (!response.ok) {
        setErrorById((prev) => ({
          ...prev,
          [flagId]: 'Failed to update review status.',
        }));
        return;
      }

      router.refresh();
    } catch {
      setErrorById((prev) => ({
        ...prev,
        [flagId]: 'Network error while updating review status.',
      }));
    } finally {
      setPendingId(null);
    }
  }

  return (
    <div>
      <div className={styles.header}>
        <h1 className={styles.title}>Similarity Flags Triage</h1>
        <p className={styles.subtitle}>
          {items.length} flag{items.length === 1 ? '' : 's'} matching current filters
        </p>
      </div>

      <div className={styles.disclaimerBanner} role="note">
        Similarity flags highlight structural overlap for human review and are never proof of
        plagiarism.
      </div>

      <div className={styles.filterCard}>
        <div className={styles.filterField}>
          <label htmlFor="sim-filter-challenge" className={styles.filterLabel}>
            Challenge
          </label>
          <select
            id="sim-filter-challenge"
            className={styles.select}
            value={challengeId}
            onChange={(e) => {
              const next = e.target.value;
              setChallengeId(next);
              applyFilters(next, reviewed);
            }}
          >
            <option value="">All Challenges</option>
            {challenges.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.filterField}>
          <label htmlFor="sim-filter-reviewed" className={styles.filterLabel}>
            Review Status
          </label>
          <select
            id="sim-filter-reviewed"
            className={styles.select}
            value={reviewed}
            onChange={(e) => {
              const val = e.target.value;
              const next: SimilarityReviewFilter = val === 'true' || val === 'false' ? val : 'all';
              setReviewed(next);
              applyFilters(challengeId, next);
            }}
          >
            <option value="false">Unreviewed</option>
            <option value="true">Reviewed</option>
            <option value="all">All</option>
          </select>
        </div>
      </div>

      {items.length === 0 ? (
        <div className={styles.emptyState}>No similarity flags match the current filters.</div>
      ) : (
        <div className={styles.cardsList}>
          {items.map((flag) => (
            <article key={flag.id} className={styles.flagCard}>
              <div className={styles.flagTop}>
                <div>
                  <h2 className={styles.pairTitle}>
                    {flag.candidateA.githubUsername} (PR #{flag.candidateA.prNumber}) ↔{' '}
                    {flag.candidateB.githubUsername} (PR #{flag.candidateB.prNumber})
                  </h2>
                  <div className={styles.metaText}>Challenge: {flag.challengeName}</div>
                </div>

                <div className={styles.badgesRow}>
                  <span className={styles.similarityBadge}>
                    {(flag.similarity * 100).toFixed(1)}% Similarity
                  </span>
                  <span className={flag.reviewed ? styles.reviewedBadge : styles.unreviewedBadge}>
                    {flag.reviewed ? 'Reviewed' : 'Unreviewed'}
                  </span>
                </div>
              </div>

              <SimilarityDetailsBreakdown details={flag.details} />

              <div className={styles.actionsRow}>
                <Link
                  href={`/submissions/compare?a=${encodeURIComponent(flag.submissionAId)}&b=${encodeURIComponent(flag.submissionBId)}`}
                  className={styles.compareLink}
                >
                  Compare Side-by-Side
                </Link>

                {!flag.reviewed ? (
                  <div className={styles.reviewControls}>
                    <input
                      type="text"
                      className={styles.input}
                      placeholder="Optional resolution note..."
                      maxLength={1000}
                      value={notesById[flag.id] ?? ''}
                      onChange={(e) =>
                        setNotesById((prev) => ({ ...prev, [flag.id]: e.target.value }))
                      }
                      disabled={pendingId === flag.id}
                      aria-label={`Resolution note for ${flag.candidateA.githubUsername} vs ${flag.candidateB.githubUsername}`}
                    />
                    <button
                      type="button"
                      className={styles.reviewButton}
                      disabled={pendingId === flag.id}
                      onClick={() => {
                        void handleMarkReviewed(flag.id);
                      }}
                    >
                      {pendingId === flag.id ? 'Saving...' : 'Mark as Reviewed'}
                    </button>
                  </div>
                ) : null}
              </div>

              {errorById[flag.id] ? (
                <p className={styles.errorText} role="alert">
                  {errorById[flag.id]}
                </p>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
