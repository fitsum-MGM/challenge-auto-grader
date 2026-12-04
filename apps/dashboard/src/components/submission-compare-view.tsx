import Link from 'next/link';
import type { ComparisonSideDto, SubmissionComparisonResponse } from '@grader/shared';
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  extractQualityHygieneMetrics,
} from '@/lib/submission-detail-format';
import { formatSubmissionScore } from '@/lib/submissions-format';
import { SimilarityDetailsBreakdown } from './similarity-details-breakdown';
import styles from './submission-compare.module.css';

function formatPassRate(side: ComparisonSideDto): string {
  if (!side.latestResult || side.latestResult.testsTotal === 0) {
    return '—';
  }
  const { testsPassed, testsTotal } = side.latestResult;
  const pct = Math.round((testsPassed / testsTotal) * 100);
  return `${testsPassed}/${testsTotal} (${pct}%)`;
}

function formatCategoryCell(side: ComparisonSideDto, categoryKey: string): string {
  const cat = side.latestResult?.categories?.[categoryKey];
  if (!cat) {
    return '—';
  }
  if (cat.status === 'not_measured' || cat.score === null) {
    return 'Not measured';
  }
  return `${cat.score.toFixed(1)} (+${cat.contribution.toFixed(2)})`;
}

export function SubmissionCompareView({ data }: { data: SubmissionComparisonResponse }) {
  const scoreA = formatSubmissionScore(
    data.a.latestResult?.automatedScore ?? null,
    data.a.latestResult?.effectiveScore ?? null,
  );
  const scoreB = formatSubmissionScore(
    data.b.latestResult?.automatedScore ?? null,
    data.b.latestResult?.effectiveScore ?? null,
  );

  const metricsA = extractQualityHygieneMetrics(data.a.latestResult?.scoreBreakdown);
  const metricsB = extractQualityHygieneMetrics(data.b.latestResult?.scoreBreakdown);

  return (
    <div>
      <div className={styles.breadcrumb}>
        <Link href="/submissions">← Back to Submissions</Link>
      </div>

      <div className={styles.header}>
        <h1 className={styles.title}>Side-by-Side Comparison</h1>
        <p className={styles.subtitle}>
          Challenge: <strong>{data.challenge.name}</strong> ({data.challenge.repo})
        </p>
      </div>

      {data.similarityFlag ? (
        <div className={styles.similarityBanner} role="alert">
          <strong>
            Similarity Flag Detected ({(data.similarityFlag.similarity * 100).toFixed(1)}%
            similarity)
          </strong>{' '}
          — Reviewed: {data.similarityFlag.reviewed ? 'Yes' : 'No'}
          <SimilarityDetailsBreakdown details={data.similarityFlag.details} maxPairs={10} />
        </div>
      ) : null}

      <div className={styles.cardsGrid}>
        {[
          { side: data.a, score: scoreA, label: 'Submission A' },
          { side: data.b, score: scoreB, label: 'Submission B' },
        ].map(({ side, score, label }) => (
          <article key={side.submissionId} className={styles.sideCard}>
            <div className={styles.sideHeader}>
              <div>
                <h2 className={styles.sideTitle}>
                  {label}: {side.candidate.githubUsername}
                </h2>
              </div>
              <Link href={`/submissions/${side.submissionId}`}>Inspect</Link>
            </div>
            <div className={styles.sideMeta}>
              <a
                href={`https://github.com/${data.challenge.repo}/pull/${side.prNumber}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                PR #{side.prNumber}
              </a>
              <span>Commit: {side.commitSha.slice(0, 12)}</span>
              <span>Status: {side.status}</span>
            </div>
            <div className={styles.metricsRow}>
              <div className={styles.metricBox}>
                <span className={styles.metricLabel}>Automated Score</span>
                <span className={styles.metricValue}>{score.automatedText}</span>
              </div>
              <div className={styles.metricBox}>
                <span className={styles.metricLabel}>Effective Score</span>
                <span className={styles.metricValue}>
                  {score.effectiveText ?? score.automatedText}
                </span>
              </div>
              <div className={styles.metricBox}>
                <span className={styles.metricLabel}>Test Pass Rate</span>
                <span className={styles.metricValue}>{formatPassRate(side)}</span>
              </div>
            </div>
          </article>
        ))}
      </div>

      <section className={styles.section} aria-labelledby="category-comparison-heading">
        <h2 id="category-comparison-heading" className={styles.sectionTitle}>
          Category Sub-Score Comparison
        </h2>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Category</th>
                <th>{data.a.candidate.githubUsername}</th>
                <th>{data.b.candidate.githubUsername}</th>
              </tr>
            </thead>
            <tbody>
              {CATEGORY_ORDER.map((key) => (
                <tr key={key}>
                  <td>{CATEGORY_LABELS[key]}</td>
                  <td>{formatCategoryCell(data.a, key)}</td>
                  <td>{formatCategoryCell(data.b, key)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="quality-hygiene-heading">
        <h2 id="quality-hygiene-heading" className={styles.sectionTitle}>
          Quality &amp; Hygiene Metrics
        </h2>
        <div className={styles.tableWrapper}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Metric</th>
                <th>{data.a.candidate.githubUsername}</th>
                <th>{data.b.candidate.githubUsername}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Lint Errors</td>
                <td>{metricsA.lintErrors ?? '—'}</td>
                <td>{metricsB.lintErrors ?? '—'}</td>
              </tr>
              <tr>
                <td>Lint Warnings</td>
                <td>{metricsA.lintWarnings ?? '—'}</td>
                <td>{metricsB.lintWarnings ?? '—'}</td>
              </tr>
              <tr>
                <td>Max Complexity</td>
                <td>{metricsA.maxComplexity ?? '—'}</td>
                <td>{metricsB.maxComplexity ?? '—'}</td>
              </tr>
              <tr>
                <td>Average Complexity</td>
                <td>
                  {metricsA.averageComplexity !== null
                    ? metricsA.averageComplexity.toFixed(2)
                    : '—'}
                </td>
                <td>
                  {metricsB.averageComplexity !== null
                    ? metricsB.averageComplexity.toFixed(2)
                    : '—'}
                </td>
              </tr>
              <tr>
                <td>Hygiene Penalties</td>
                <td>
                  {metricsA.hygienePenalties.length > 0
                    ? metricsA.hygienePenalties.join(', ')
                    : 'None'}
                </td>
                <td>
                  {metricsB.hygienePenalties.length > 0
                    ? metricsB.hygienePenalties.join(', ')
                    : 'None'}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
