'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import styles from './submission-detail.module.css';

export function AdjustmentForm({ submissionId }: { submissionId: string }) {
  const router = useRouter();
  const [delta, setDelta] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFeedback(null);

    const parsedDelta = Number(delta);
    if (
      !Number.isFinite(parsedDelta) ||
      parsedDelta === 0 ||
      parsedDelta < -20 ||
      parsedDelta > 20
    ) {
      setFeedback({
        kind: 'error',
        text: 'Delta must be a non-zero number between -20 and +20.',
      });
      return;
    }

    const trimmedNote = note.trim();
    if (!trimmedNote) {
      setFeedback({ kind: 'error', text: 'Please enter a reviewer note.' });
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch(`/api/submissions/${submissionId}/adjustment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delta: parsedDelta, note: trimmedNote }),
      });

      if (!response.ok) {
        let msg = 'Failed to save adjustment.';
        try {
          const errBody = (await response.json()) as { error?: unknown };
          if (errBody.error === 'no_result') {
            msg = 'Cannot adjust a submission before it has a grading result.';
          } else if (errBody.error === 'too_many_adjustments') {
            msg = 'Maximum number of adjustments reached for this result.';
          }
        } catch {
          // Ignore non-JSON error responses.
        }
        setFeedback({ kind: 'error', text: msg });
        return;
      }

      setDelta('');
      setNote('');
      setFeedback({ kind: 'success', text: 'Adjustment recorded.' });
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', text: 'Network error while saving adjustment.' });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
      noValidate
    >
      <div className={styles.adjustmentForm}>
        <div className={styles.formField}>
          <label htmlFor="adj-delta" className={styles.formLabel}>
            Delta (-20 to +20)
          </label>
          <input
            id="adj-delta"
            type="number"
            min={-20}
            max={20}
            step="0.5"
            className={styles.input}
            placeholder="e.g. 5 or -5"
            value={delta}
            onChange={(e) => setDelta(e.target.value)}
            disabled={submitting}
          />
        </div>

        <div className={styles.formField}>
          <label htmlFor="adj-note" className={styles.formLabel}>
            Reviewer Note
          </label>
          <input
            id="adj-note"
            type="text"
            maxLength={1000}
            className={styles.input}
            placeholder="Explain manual score adjustment..."
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={submitting}
          />
        </div>

        <button type="submit" className={styles.primaryButton} disabled={submitting}>
          {submitting ? 'Saving...' : 'Save Adjustment'}
        </button>
      </div>

      {feedback ? (
        <p
          className={feedback.kind === 'error' ? styles.errorBox : styles.successBox}
          role="status"
        >
          {feedback.text}
        </p>
      ) : null}
    </form>
  );
}
