'use client';

import { useState } from 'react';
import type { RawLogDto } from '@grader/shared';
import styles from './submission-detail.module.css';

export function RawLogViewer({ rawLog }: { rawLog: RawLogDto }) {
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);

  const content = rawLog.content;

  async function handleCopy(): Promise<void> {
    if (!content) {
      return;
    }
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className={styles.section} aria-labelledby="raw-logs-heading">
      <div className={styles.sectionHeader}>
        <h2 id="raw-logs-heading" className={styles.sectionTitle}>
          Execution Logs
        </h2>
        <div className={styles.regradeControls}>
          {content ? (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => {
                void handleCopy();
              }}
            >
              {copied ? 'Copied' : 'Copy Logs'}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Collapse' : 'Expand'}
          </button>
        </div>
      </div>

      {!content ? (
        <p className={styles.mutedText}>No execution logs recorded for this run.</p>
      ) : expanded ? (
        <>
          {rawLog.truncated ? (
            <p className={styles.mutedText} style={{ marginBottom: '8px' }}>
              Log output truncated to 16,384 characters for safe display.
            </p>
          ) : null}
          <pre className={styles.logPre}>
            <code>{content}</code>
          </pre>
        </>
      ) : (
        <p className={styles.mutedText}>Logs collapsed. Click Expand to inspect raw output.</p>
      )}
    </section>
  );
}
