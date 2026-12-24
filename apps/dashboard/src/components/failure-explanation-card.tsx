'use client';

import { useState } from 'react';
import type { FailureExplanationDto } from '@grader/shared';
import styles from './submission-detail.module.css';

export function FailureExplanationCard({ items }: { items: FailureExplanationDto[] }) {
  const [status, setStatus] = useState('');
  if (items.length === 0) return null;

  async function copy() {
    const text = items
      .map((i) => `${i.file}, line ${i.line}: ${i.explanation}\nPractise: ${i.practice}`)
      .join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Copied');
    } catch {
      setStatus('Copy failed. Select the text instead.');
    }
  }

  return (
    <section className={styles.section} aria-labelledby="why-failed-heading">
      <div className={styles.sectionHeader}>
        <h2 id="why-failed-heading" className={styles.sectionTitle}>
          Why did I fail?
        </h2>
      </div>
      <p className={styles.mutedText}>
        AI draft. Check it before sending. It does not affect the score.
      </p>
      <ul>
        {items.map((i) => (
          <li key={`${i.testId}:${i.file}:${i.line}`}>
            <p>{i.explanation}</p>
            <p className={styles.mutedText}>
              {i.file}, line {i.line}. Practise: {i.practice}
            </p>
          </li>
        ))}
      </ul>
      <button type="button" onClick={copy}>
        Copy for student
      </button>{' '}
      <span role="status">{status}</span>
    </section>
  );
}
