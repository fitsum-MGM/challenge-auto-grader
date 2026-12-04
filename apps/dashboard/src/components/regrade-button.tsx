'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { SubmissionStatusDto } from '@grader/shared';
import styles from './submission-detail.module.css';

interface RegradeButtonProps {
  submissionId: string;
  currentStatus: SubmissionStatusDto;
}

export function RegradeButton({ submissionId, currentStatus }: RegradeButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );

  const isInProgress = currentStatus === 'queued' || currentStatus === 'running';

  async function handleConfirmRegrade(): Promise<void> {
    setSubmitting(true);
    setFeedback(null);
    try {
      const response = await fetch(`/api/submissions/${submissionId}/regrade`, {
        method: 'POST',
      });
      if (!response.ok) {
        let errorText = 'Failed to enqueue re-grade.';
        try {
          const errBody = (await response.json()) as { error?: unknown };
          if (errBody.error === 'already_in_progress') {
            errorText = 'A grading run is already queued or running.';
          }
        } catch {
          // Ignore non-JSON error responses.
        }
        setFeedback({ kind: 'error', text: errorText });
        return;
      }

      setConfirming(false);
      setFeedback({ kind: 'success', text: 'Re-grade queued.' });
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', text: 'Network error while requesting re-grade.' });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <div className={styles.regradeControls}>
        {!confirming ? (
          <button
            type="button"
            className={styles.primaryButton}
            disabled={isInProgress || submitting}
            onClick={() => {
              setFeedback(null);
              setConfirming(true);
            }}
          >
            {isInProgress ? 'Grading in Progress' : 'Re-grade Submission'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={styles.dangerButton}
              disabled={submitting}
              onClick={() => {
                void handleConfirmRegrade();
              }}
            >
              {submitting ? 'Queueing...' : 'Confirm Re-grade'}
            </button>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={submitting}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </>
        )}
      </div>
      {feedback ? (
        <p
          className={feedback.kind === 'error' ? styles.errorBox : styles.successBox}
          role="status"
        >
          {feedback.text}
        </p>
      ) : null}
    </div>
  );
}
