import type { ScoreResult } from '@grader/scoring';
import { COMMENT_MARKER, type FeedbackConfig } from './config.js';
import { FeedbackInputError, FeedbackRenderError } from './errors.js';

export type FeedbackPhase = 'running' | 'completed' | 'not_evaluated';

export interface FlakyRetryFeedbackInfo {
  flakyDetected: boolean;
  initialPassed: number;
  initialTotal: number;
  retryPassed: number;
  retryTotal: number;
}

export interface FeedbackInput {
  phase: FeedbackPhase;
  score?: ScoreResult;
  flakyRetry?: FlakyRetryFeedbackInfo;
  failureReason?: string | null;
}

export type FeedbackStatusState = 'pending' | 'success' | 'error';

export interface FeedbackStatus {
  state: FeedbackStatusState;
  description: string;
}

/**
 * Rendered commit status and PR comment.
 * When `config.mode === 'off'`, both `status` and `comment` are `null`.
 */
export type FeedbackRenderResult =
  { status: null; comment: null } | { status: FeedbackStatus; comment: string | null };

const MAX_STATUS_DESCRIPTION_LENGTH = 140;
const MAX_COMMENT_LENGTH = 4000;
const VALID_TEST_ID_REGEX = /^[a-z0-9-]{1,64}$/;
const VALID_CODE_SPAN_REGEX = /`[a-z0-9-]{1,64}`/g;

const STATUS_BY_PHASE: Record<FeedbackPhase, FeedbackStatus> = {
  running: {
    state: 'pending',
    description: 'Automated review in progress',
  },
  completed: {
    state: 'success',
    description: 'Automated review completed',
  },
  not_evaluated: {
    state: 'error',
    description: 'Automated review could not be completed; a reviewer will follow up',
  },
};

const FINDING_MESSAGES: Readonly<Record<string, string>> = {
  committed_node_modules:
    'Dependencies appear to be committed in the repository instead of installed from the lockfile.',
  extra_dependency: 'Additional dependencies were detected beyond the challenge baseline.',
  missing_entry: 'The expected application entrypoint was not found.',
  wrong_port: 'The application did not listen on the expected port.',
  server_exited_early: 'The application process exited before checks could complete.',
  server_not_listening: 'The application did not start listening within the startup window.',
};

const FINDING_CODE_ORDER = [
  'committed_node_modules',
  'extra_dependency',
  'missing_entry',
  'wrong_port',
  'server_exited_early',
  'server_not_listening',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectFindingMessages(score: ScoreResult): string[] {
  const presentCodes = new Set<string>();

  for (const code of score.categories.hygiene.notes) {
    if (typeof code === 'string' && Object.hasOwn(FINDING_MESSAGES, code)) {
      presentCodes.add(code);
    }
  }

  for (const penalty of score.categories.hygiene.details.penaltiesApplied) {
    if (typeof penalty.code === 'string' && Object.hasOwn(FINDING_MESSAGES, penalty.code)) {
      presentCodes.add(penalty.code);
    }
  }

  const messages: string[] = [];
  for (const code of FINDING_CODE_ORDER) {
    if (presentCodes.has(code)) {
      const msg = FINDING_MESSAGES[code];
      if (msg !== undefined) {
        messages.push(msg);
      }
    }
  }

  const qualityCategory = score.categories.quality;
  if (qualityCategory.status === 'measured' && 'errorCount' in qualityCategory.details) {
    if (qualityCategory.details.errorCount > 0) {
      messages.push('Static analysis detected lint errors in the submission.');
    }
    if (qualityCategory.details.warningCount > 0) {
      messages.push('Static analysis detected lint warnings in the submission.');
    }
    if (qualityCategory.details.highComplexityFiles.length > 0) {
      messages.push('One or more source files exceed the cyclomatic complexity threshold.');
    }
  }

  const hygieneFindings = score.categories.hygiene.details.findings ?? [];
  if (hygieneFindings.some((f) => f.includes('.env'))) {
    messages.push('Committed environment files were detected in the repository.');
  }
  if (hygieneFindings.some((f) => f.toLowerCase().includes('secret'))) {
    messages.push('Potential hardcoded secrets were detected in the repository.');
  }

  const docCategory = score.categories.documentation;
  if (docCategory.status === 'measured' && 'hasReadme' in docCategory.details) {
    if (!docCategory.details.hasReadme) {
      messages.push('No README file was found at the repository root.');
    } else if (!docCategory.details.hasSetupInstructions) {
      messages.push('The README file is missing basic setup or run instructions.');
    }
  }

  return messages;
}

function renderNotEvaluatedComment(failureReason?: string | null): string {
  if (failureReason === 'repo_too_large') {
    return [
      COMMENT_MARKER,
      '**Automated review**',
      '',
      'This repository exceeds the maximum allowed size limit for automated grading. Please remove large binaries or committed dependencies and push a new commit.',
    ].join('\n');
  }
  return [
    COMMENT_MARKER,
    '**Automated review**',
    '',
    'This submission could not be evaluated automatically. A reviewer will follow up.',
  ].join('\n');
}

function renderCompletedComment(
  score: ScoreResult,
  mode: 'summary' | 'detailed',
  flakyRetry?: FlakyRetryFeedbackInfo,
): string {
  const tests = score.categories.functional.details.tests;

  let requiredPassed = 0;
  let requiredTotal = 0;
  let recommendedPassed = 0;
  let recommendedTotal = 0;

  for (const entry of tests) {
    if (entry.level === 'required') {
      requiredTotal += 1;
      if (entry.status === 'passed') {
        requiredPassed += 1;
      }
    } else if (entry.level === 'recommended') {
      recommendedTotal += 1;
      if (entry.status === 'passed') {
        recommendedPassed += 1;
      }
    }
  }

  const lines: string[] = [
    COMMENT_MARKER,
    '**Automated review**',
    '',
    'This submission was evaluated automatically. Results are advisory only, and a reviewer will look at them.',
    '',
    '| Checks |',
    '| --- |',
    `| Required checks: ${requiredPassed} of ${requiredTotal} |`,
    `| Recommended checks: ${recommendedPassed} of ${recommendedTotal} |`,
  ];

  const qualityCategory = score.categories.quality;
  if (qualityCategory.status === 'measured' && 'errorCount' in qualityCategory.details) {
    const hasQualityIssues =
      qualityCategory.details.errorCount > 0 ||
      qualityCategory.details.warningCount > 0 ||
      qualityCategory.details.highComplexityFiles.length > 0;
    lines.push(
      hasQualityIssues
        ? '| Code quality: issues detected |'
        : '| Code quality: no issues detected |',
    );
  }

  const docCategory = score.categories.documentation;
  if (docCategory.status === 'measured' && 'hasReadme' in docCategory.details) {
    if (!docCategory.details.hasReadme) {
      lines.push('| Documentation: missing README |');
    } else if (!docCategory.details.hasSetupInstructions) {
      lines.push('| Documentation: README missing setup instructions |');
    } else {
      lines.push('| Documentation: README with setup instructions |');
    }
  }

  if (
    flakyRetry !== undefined &&
    Number.isInteger(flakyRetry.initialPassed) &&
    Number.isInteger(flakyRetry.initialTotal) &&
    Number.isInteger(flakyRetry.retryPassed) &&
    Number.isInteger(flakyRetry.retryTotal) &&
    flakyRetry.initialPassed >= 0 &&
    flakyRetry.initialTotal >= 0 &&
    flakyRetry.retryPassed >= 0 &&
    flakyRetry.retryTotal >= 0
  ) {
    lines.push(
      flakyRetry.flakyDetected
        ? `| Test stability: flaky test detected (initial ${flakyRetry.initialPassed} of ${flakyRetry.initialTotal}, retry ${flakyRetry.retryPassed} of ${flakyRetry.retryTotal}) |`
        : `| Test stability: retried once (initial ${flakyRetry.initialPassed} of ${flakyRetry.initialTotal}, retry ${flakyRetry.retryPassed} of ${flakyRetry.retryTotal}) |`,
    );
  }

  const findingMessages = collectFindingMessages(score);
  if (findingMessages.length > 0) {
    lines.push('', '**Notes**');
    for (const msg of findingMessages) {
      lines.push(`- ${msg}`);
    }
  }

  if (mode === 'detailed') {
    const detailEntries = tests.filter(
      (entry) =>
        (entry.level === 'required' || entry.level === 'recommended') &&
        typeof entry.id === 'string' &&
        VALID_TEST_ID_REGEX.test(entry.id),
    );

    if (detailEntries.length > 0) {
      lines.push('', 'The check list below is provided for information only.');
      const maxTrailerLength = `\n- and ${detailEntries.length} more`.length;
      let currentLength = lines.join('\n').length;

      for (let i = 0; i < detailEntries.length; i += 1) {
        const entry = detailEntries[i];
        if (entry === undefined) continue;
        const mark = entry.status === 'passed' ? 'PASS' : 'FAIL';
        const line = `- ${mark} \`${entry.id}\``;
        const remaining = detailEntries.length - i;
        const needsReserve = remaining > 1 ? maxTrailerLength : 0;

        if (currentLength + 1 + line.length + needsReserve > MAX_COMMENT_LENGTH) {
          lines.push(`- and ${remaining} more`);
          break;
        }

        lines.push(line);
        currentLength += 1 + line.length;
      }
    }
  }

  return lines.join('\n');
}

function assertNoForbiddenText(text: string, allowValidatedCodeSpans: boolean): void {
  if (text.includes('@') || text.includes('#')) {
    throw new FeedbackRenderError('Forbidden character (@ or #) detected in output');
  }
  if (/http/i.test(text) || /www\./i.test(text)) {
    throw new FeedbackRenderError('Forbidden URL pattern detected in output');
  }
  if (text.includes('<') || text.includes('>')) {
    throw new FeedbackRenderError('Forbidden angle bracket detected in output');
  }

  const withoutValidCodeSpans = allowValidatedCodeSpans
    ? text.replace(VALID_CODE_SPAN_REGEX, '')
    : text;
  if (withoutValidCodeSpans.includes('`')) {
    throw new FeedbackRenderError('Forbidden backtick detected in output');
  }
}

function assertNoNumericTotalScore(commentBody: string, score: ScoreResult): void {
  const sanitized = commentBody
    .replace(/^\| Required checks: \d+ of \d+ \|$/gm, '')
    .replace(/^\| Recommended checks: \d+ of \d+ \|$/gm, '')
    .replace(
      /^\| Test stability: (?:flaky test detected|retried once) \(initial \d+ of \d+, retry \d+ of \d+\) \|$/gm,
      '',
    )
    .replace(/^- and \d+ more$/gm, '')
    .replace(VALID_CODE_SPAN_REGEX, '');

  const variants = new Set<string>([
    String(score.total),
    score.total.toFixed(2),
    score.total.toFixed(1),
    String(Math.round(score.total)),
  ]);

  for (const variant of variants) {
    const pattern = new RegExp(`(?<![a-z0-9.-])${escapeRegExp(variant)}(?![a-z0-9.-])`, 'i');
    if (pattern.test(sanitized)) {
      throw new FeedbackRenderError('Numeric total score detected in rendered comment');
    }
  }
}

function assertSafeFeedbackOutput(result: FeedbackRenderResult, score?: ScoreResult): void {
  if (result.status !== null) {
    if (
      result.status.state !== 'pending' &&
      result.status.state !== 'success' &&
      result.status.state !== 'error'
    ) {
      throw new FeedbackRenderError('Invalid status state in rendered feedback');
    }
    if (result.status.description.length > MAX_STATUS_DESCRIPTION_LENGTH) {
      throw new FeedbackRenderError('Status description exceeds 140 characters');
    }
    assertNoForbiddenText(result.status.description, false);
  }

  if (result.comment !== null) {
    if (result.comment.length > MAX_COMMENT_LENGTH) {
      throw new FeedbackRenderError('Rendered comment exceeds 4000 characters');
    }
    if (!result.comment.startsWith(`${COMMENT_MARKER}\n`)) {
      throw new FeedbackRenderError('Rendered comment does not start with COMMENT_MARKER');
    }

    const bodyAfterMarker = result.comment.slice(COMMENT_MARKER.length);
    assertNoForbiddenText(bodyAfterMarker, true);

    if (score !== undefined) {
      assertNoNumericTotalScore(bodyAfterMarker, score);
    }
  }
}

/**
 * Test-only hook to verify the final output self-check rejects unsafe content.
 */
export function assertSafeFeedbackOutputForTest(
  result: FeedbackRenderResult,
  score?: ScoreResult,
): void {
  assertSafeFeedbackOutput(result, score);
}

/**
 * Renders privacy-safe GitHub commit status and PR comment content for a grading run.
 */
export function renderFeedback(input: FeedbackInput, config: FeedbackConfig): FeedbackRenderResult {
  if (input.phase === 'completed' && (input.score === undefined || input.score === null)) {
    throw new FeedbackInputError('score is required when phase is completed');
  }

  if (config.mode === 'off') {
    const offResult: FeedbackRenderResult = { status: null, comment: null };
    assertSafeFeedbackOutput(offResult);
    return offResult;
  }

  const status = STATUS_BY_PHASE[input.phase];

  let comment: string | null = null;
  if (config.mode !== 'status_only' && input.phase !== 'running') {
    if (input.phase === 'not_evaluated') {
      comment = renderNotEvaluatedComment(input.failureReason);
    } else if (input.phase === 'completed' && input.score !== undefined) {
      comment = renderCompletedComment(input.score, config.mode, input.flakyRetry);
    }
  }

  const result: FeedbackRenderResult = { status, comment };
  assertSafeFeedbackOutput(result, input.score);
  return result;
}
