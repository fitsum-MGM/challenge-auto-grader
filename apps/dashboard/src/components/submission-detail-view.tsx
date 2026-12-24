import Link from 'next/link';
import type { SubmissionDetailResponse } from '@grader/shared';
import { formatIsoTimestamp, parseScoreBreakdownCategories } from '@/lib/submission-detail-format';
import {
  formatSubmissionScore,
  getStatusBadgeInfo,
  type StatusTone,
} from '@/lib/submissions-format';
import { AdjustmentForm } from './adjustment-form';
import { FailureExplanationCard } from './failure-explanation-card';
import { RawLogViewer } from './raw-log-viewer';
import { RegradeButton } from './regrade-button';
import { SimilarityDetailsBreakdown } from './similarity-details-breakdown';
import styles from './submission-detail.module.css';

const TONE_CLASS: Record<StatusTone, string> = {
  success: styles.toneSuccess,
  info: styles.toneInfo,
  warning: styles.toneWarning,
  danger: styles.toneDanger,
  neutral: styles.toneNeutral,
};

export function SubmissionDetailView({ detail }: { detail: SubmissionDetailResponse }) {
  const statusBadge = getStatusBadgeInfo(detail.status);
  const latestResult = detail.latestResult;
  const formattedScore = formatSubmissionScore(
    latestResult?.scoreTotal ?? null,
    latestResult?.effectiveScore ?? null,
  );
  const categories = latestResult ? parseScoreBreakdownCategories(latestResult.scoreBreakdown) : [];
  const prHref = `https://github.com/${detail.challenge.repo}/pull/${detail.prNumber}`;

  return (
    <div>
      <div className={styles.breadcrumb}>
        <Link href="/submissions">← Back to Submissions</Link>
      </div>

      <section className={styles.headerCard} aria-labelledby="submission-heading">
        <div>
          <h1 id="submission-heading" className={styles.title}>
            {detail.candidate.githubUsername} — {detail.challenge.name}
          </h1>
          <div className={styles.metaRow}>
            <a href={prHref} target="_blank" rel="noopener noreferrer">
              PR #{detail.prNumber}
            </a>
            <span>
              Commit: <code className={styles.mono}>{detail.commitSha.slice(0, 12)}</code>
            </span>
            <span className={`${styles.badge} ${TONE_CLASS[statusBadge.tone]}`}>
              {statusBadge.label}
            </span>
            {latestResult ? (
              <span>
                Tests: {latestResult.testsPassed} / {latestResult.testsTotal}
              </span>
            ) : null}
          </div>
        </div>

        <div className={styles.actionsBox}>
          <div className={styles.scoreSummary}>
            <div className={styles.scoreBox}>
              <span className={styles.scoreLabel}>Advisory Score</span>
              <span className={styles.scoreValue}>{formattedScore.automatedText}</span>
            </div>
            {formattedScore.hasAdjustment && formattedScore.effectiveText ? (
              <div className={styles.scoreBox}>
                <span className={styles.scoreLabel}>Effective Score</span>
                <span className={styles.scoreValue}>{formattedScore.effectiveText}</span>
              </div>
            ) : null}
          </div>
          <RegradeButton submissionId={detail.id} currentStatus={detail.status} />
        </div>
      </section>

      <section className={styles.section} aria-labelledby="score-breakdown-heading">
        <div className={styles.sectionHeader}>
          <h2 id="score-breakdown-heading" className={styles.sectionTitle}>
            Explainable Score Breakdown
          </h2>
        </div>

        {categories.length === 0 ? (
          <p className={styles.mutedText}>No scored breakdown available for this submission yet.</p>
        ) : (
          <div className={styles.categoryGrid}>
            {categories.map((cat) => {
              const scoreText =
                cat.status === 'not_measured' || cat.score === null
                  ? 'Not measured'
                  : `${cat.score.toFixed(1)} / 100`;
              const barWidth =
                cat.status === 'measured' && cat.score !== null
                  ? Math.max(0, Math.min(100, cat.score))
                  : 0;

              return (
                <article key={cat.key} className={styles.categoryCard}>
                  <div className={styles.categoryTop}>
                    <span className={styles.categoryName}>{cat.label}</span>
                    <span className={styles.categoryScore}>{scoreText}</span>
                  </div>
                  <div className={styles.categoryMeta}>
                    <span>Weight: {cat.weight}%</span>
                    <span>Effective: {cat.effectiveWeight.toFixed(1)}%</span>
                    <span>Weighted: +{cat.contribution.toFixed(2)} pts</span>
                  </div>
                  <div className={styles.progressTrack} aria-hidden="true">
                    <div className={styles.progressFill} style={{ width: `${barWidth}%` }} />
                  </div>
                  {cat.findings.length > 0 ? (
                    <ul className={styles.findingsList}>
                      {cat.findings.map((finding, idx) => (
                        <li key={`${cat.key}-${idx}`}>{finding}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.mutedText}>No findings recorded.</p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <FailureExplanationCard items={detail.explanations ?? []} />

      {latestResult ? (
        <RawLogViewer rawLog={latestResult.rawLog} />
      ) : (
        <section className={styles.section} aria-labelledby="raw-logs-heading">
          <div className={styles.sectionHeader}>
            <h2 id="raw-logs-heading" className={styles.sectionTitle}>
              Execution Logs
            </h2>
          </div>
          <p className={styles.mutedText}>No execution logs recorded for this submission yet.</p>
        </section>
      )}

      <section className={styles.section} aria-labelledby="run-history-heading">
        <div className={styles.sectionHeader}>
          <h2 id="run-history-heading" className={styles.sectionTitle}>
            Grading Run History
          </h2>
        </div>

        {detail.gradingRuns.length === 0 ? (
          <p className={styles.mutedText}>No grading runs recorded.</p>
        ) : (
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Attempt</th>
                  <th>Status</th>
                  <th>Started</th>
                  <th>Finished</th>
                  <th>Failure Reason</th>
                </tr>
              </thead>
              <tbody>
                {detail.gradingRuns.map((run) => {
                  const runBadge = getStatusBadgeInfo(run.status);
                  return (
                    <tr key={run.id}>
                      <td>#{run.attempt}</td>
                      <td>
                        <span className={`${styles.badge} ${TONE_CLASS[runBadge.tone]}`}>
                          {runBadge.label}
                        </span>
                      </td>
                      <td>{formatIsoTimestamp(run.startedAt)}</td>
                      <td>{formatIsoTimestamp(run.finishedAt)}</td>
                      <td>{run.failureReason ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={styles.section} aria-labelledby="adjustments-heading">
        <div className={styles.sectionHeader}>
          <h2 id="adjustments-heading" className={styles.sectionTitle}>
            Reviewer Notes &amp; Manual Score Adjustments
          </h2>
        </div>

        {latestResult ? (
          <>
            <p className={styles.mutedText} style={{ marginBottom: '12px' }}>
              Original Automated Score: <strong>{latestResult.scoreTotal.toFixed(1)}</strong> |
              Current Effective Score: <strong>{latestResult.effectiveScore.toFixed(1)}</strong>
            </p>

            {latestResult.adjustments.length > 0 ? (
              <div>
                {latestResult.adjustments.map((adj) => (
                  <div key={adj.id} className={styles.adjustmentItem}>
                    <strong>
                      {adj.delta > 0 ? `+${adj.delta.toFixed(2)}` : adj.delta.toFixed(2)} pts
                    </strong>{' '}
                    — {adj.note}{' '}
                    <span className={styles.mutedText}>({formatIsoTimestamp(adj.createdAt)})</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className={styles.mutedText}>No manual adjustments recorded yet.</p>
            )}

            <AdjustmentForm submissionId={detail.id} />
          </>
        ) : (
          <p className={styles.mutedText}>
            Manual adjustments can be added once a grading result is available.
          </p>
        )}
      </section>

      <section className={styles.section} aria-labelledby="similarity-heading">
        <div className={styles.sectionHeader}>
          <h2 id="similarity-heading" className={styles.sectionTitle}>
            Similarity Flags
          </h2>
        </div>

        {detail.similarityFlags.length === 0 ? (
          <p className={styles.mutedText}>No similarity flags associated with this submission.</p>
        ) : (
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Compared Candidate</th>
                  <th>PR</th>
                  <th>Similarity</th>
                  <th>Overlap Details</th>
                  <th>Reviewed</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {detail.similarityFlags.map((flag) => (
                  <tr key={flag.id}>
                    <td>{flag.otherCandidateUsername}</td>
                    <td>#{flag.otherPrNumber}</td>
                    <td>{(flag.similarity * 100).toFixed(1)}%</td>
                    <td>
                      <SimilarityDetailsBreakdown details={flag.details} maxPairs={3} />
                    </td>
                    <td>{flag.reviewed ? 'Yes' : 'No'}</td>
                    <td>
                      <Link
                        href={`/submissions/compare?a=${encodeURIComponent(detail.id)}&b=${encodeURIComponent(flag.otherSubmissionId)}`}
                      >
                        Compare Side-by-Side
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
