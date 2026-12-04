'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  SUBMISSION_STATUS_VALUES,
  type ChallengeSummaryDto,
  type SubmissionListResponse,
  type SubmissionSortBy,
} from '@grader/shared';
import {
  buildSubmissionsApiQuery,
  formatSubmissionScore,
  getStatusBadgeInfo,
  type StatusTone,
} from '@/lib/submissions-format';
import styles from './submissions.module.css';

interface SubmissionsBrowserProps {
  challenges: ChallengeSummaryDto[];
  data: SubmissionListResponse;
  initialFilters: {
    challengeId: string;
    status: string;
    minScore: string;
    search: string;
    sortBy: SubmissionSortBy;
    page: number;
  };
}

const TONE_CLASS: Record<StatusTone, string> = {
  success: styles.toneSuccess,
  info: styles.toneInfo,
  warning: styles.toneWarning,
  danger: styles.toneDanger,
  neutral: styles.toneNeutral,
};

export function SubmissionsBrowser({
  challenges,
  data,
  initialFilters,
}: SubmissionsBrowserProps) {
  const router = useRouter();
  const [challengeId, setChallengeId] = useState(initialFilters.challengeId);
  const [status, setStatus] = useState(initialFilters.status);
  const [minScore, setMinScore] = useState(initialFilters.minScore);
  const [search, setSearch] = useState(initialFilters.search);
  const [sortBy, setSortBy] = useState<SubmissionSortBy>(initialFilters.sortBy);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  function navigateWithFilters(overrides?: Partial<typeof initialFilters>): void {
    const query = buildSubmissionsApiQuery({
      challengeId: overrides?.challengeId ?? challengeId,
      status: overrides?.status ?? status,
      minScore: overrides?.minScore ?? minScore,
      search: overrides?.search ?? search,
      sortBy: overrides?.sortBy ?? sortBy,
      page: overrides?.page ?? 1,
    });
    router.push(`/submissions?${query}`);
  }

  function handleApply(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    navigateWithFilters({ page: 1 });
  }

  function handleReset(): void {
    setChallengeId('');
    setStatus('');
    setMinScore('');
    setSearch('');
    setSortBy('score_total');
    router.push('/submissions?sortBy=score_total');
  }

  function toggleSelected(id: string): void {
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      if (prev.length >= 2) {
        return [prev[1], id];
      }
      return [...prev, id];
    });
  }

  const canCompare = selectedIds.length === 2;
  const compareHref = canCompare
    ? `/submissions/compare?a=${encodeURIComponent(selectedIds[0])}&b=${encodeURIComponent(selectedIds[1])}`
    : null;

  return (
    <div>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Ranked Submissions</h1>
          <p className={styles.pageMeta}>
            Showing {data.items.length} of {data.total} submission{data.total === 1 ? '' : 's'}
          </p>
        </div>
        <div className={styles.compareBar}>
          {compareHref ? (
            <Link href={compareHref} className={styles.compareLink}>
              Compare Selected (2)
            </Link>
          ) : (
            <span className={styles.compareDisabled}>
              Select 2 submissions to compare ({selectedIds.length}/2)
            </span>
          )}
        </div>
      </div>

      <form className={styles.filterCard} onSubmit={handleApply}>
        <div className={styles.filterGrid}>
          <div className={styles.filterField}>
            <label htmlFor="filter-challenge" className={styles.filterLabel}>
              Challenge
            </label>
            <select
              id="filter-challenge"
              className={styles.select}
              value={challengeId}
              onChange={(e) => setChallengeId(e.target.value)}
            >
              <option value="">All Challenges</option>
              {challenges.map((challenge) => (
                <option key={challenge.id} value={challenge.id}>
                  {challenge.name}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.filterField}>
            <label htmlFor="filter-status" className={styles.filterLabel}>
              Status
            </label>
            <select
              id="filter-status"
              className={styles.select}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All Statuses</option>
              {SUBMISSION_STATUS_VALUES.map((val) => (
                <option key={val} value={val}>
                  {getStatusBadgeInfo(val).label}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.filterField}>
            <label htmlFor="filter-min-score" className={styles.filterLabel}>
              Min Score
            </label>
            <input
              id="filter-min-score"
              type="number"
              min={0}
              max={100}
              step="0.1"
              className={styles.input}
              placeholder="0 - 100"
              value={minScore}
              onChange={(e) => setMinScore(e.target.value)}
            />
          </div>

          <div className={styles.filterField}>
            <label htmlFor="filter-search" className={styles.filterLabel}>
              GitHub Username
            </label>
            <input
              id="filter-search"
              type="search"
              className={styles.input}
              placeholder="Search username..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className={styles.filterField}>
            <label htmlFor="filter-sort" className={styles.filterLabel}>
              Sort By
            </label>
            <select
              id="filter-sort"
              className={styles.select}
              value={sortBy}
              onChange={(e) => {
                const nextSort =
                  e.target.value === 'created_at' ? 'created_at' : 'score_total';
                setSortBy(nextSort);
                navigateWithFilters({ sortBy: nextSort, page: 1 });
              }}
            >
              <option value="score_total">Highest Score</option>
              <option value="created_at">Most Recent</option>
            </select>
          </div>

          <div className={styles.filterActions}>
            <button type="submit" className={styles.applyButton}>
              Apply
            </button>
            <button type="button" className={styles.resetButton} onClick={handleReset}>
              Reset
            </button>
          </div>
        </div>
      </form>

      <div className={styles.tableWrapper}>
        {data.items.length === 0 ? (
          <div className={styles.emptyState}>
            No submissions match the current filters.
          </div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Compare</th>
                <th>Candidate / PR</th>
                <th>Challenge</th>
                <th>Status</th>
                <th>Score</th>
                <th>Similarity</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const badge = getStatusBadgeInfo(item.latestRun?.status ?? item.status);
                const score = formatSubmissionScore(item.scoreTotal, item.effectiveScore);
                const isSelected = selectedIds.includes(item.id);
                const prHref = `https://github.com/${item.challenge.repo}/pull/${item.prNumber}`;

                return (
                  <tr key={item.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Select ${item.candidate.githubUsername} PR #${item.prNumber} for comparison`}
                        checked={isSelected}
                        onChange={() => toggleSelected(item.id)}
                      />
                    </td>
                    <td>
                      <div className={styles.candidateCell}>
                        <span className={styles.username}>{item.candidate.githubUsername}</span>
                        <a
                          href={prHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={styles.prLink}
                        >
                          PR #{item.prNumber}
                        </a>
                      </div>
                    </td>
                    <td>{item.challenge.name}</td>
                    <td>
                      <span
                        className={`${styles.badge} ${TONE_CLASS[badge.tone]}`}
                        title={
                          badge.isEnvironmentFailure
                            ? 'Environment or runner failure — not a candidate code score'
                            : undefined
                        }
                      >
                        {badge.label}
                      </span>
                    </td>
                    <td>
                      <div className={styles.scoreCell}>
                        <span className={styles.scorePill}>{score.automatedText}</span>
                        {score.hasAdjustment && score.effectiveText ? (
                          <span className={styles.adjustedPill} title="Adjusted effective score">
                            Adj: {score.effectiveText}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      {item.similarityFlagCount > 0 ? (
                        <span className={`${styles.badge} ${styles.toneWarning}`}>
                          ⚠ {item.similarityFlagCount} flag
                          {item.similarityFlagCount === 1 ? '' : 's'}
                        </span>
                      ) : (
                        <span className={`${styles.badge} ${styles.toneNeutral}`}>None</span>
                      )}
                    </td>
                    <td>
                      <Link href={`/submissions/${item.id}`} className={styles.inspectLink}>
                        Inspect
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {data.totalPages > 1 ? (
        <div className={styles.pagination}>
          <span>
            Page {data.page} of {data.totalPages}
          </span>
          <div className={styles.paginationButtons}>
            <button
              type="button"
              className={styles.pageButton}
              disabled={data.page <= 1}
              onClick={() => navigateWithFilters({ page: data.page - 1 })}
            >
              Previous
            </button>
            <button
              type="button"
              className={styles.pageButton}
              disabled={data.page >= data.totalPages}
              onClick={() => navigateWithFilters({ page: data.page + 1 })}
            >
              Next
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
