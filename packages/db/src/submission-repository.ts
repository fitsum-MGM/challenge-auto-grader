import {
  Prisma,
  type PrismaClient,
  type Submission,
  type SubmissionStatus,
} from './generated/prisma/client.js';
import { InvalidStatusTransitionError, SubmissionNotFoundError } from './errors.js';
import { getAllowedFromStatuses } from './status-transitions.js';

export interface IntakeSubmissionInput {
  challengeId: string;
  candidateId: string;
  prNumber: number;
  commitSha: string;
}

export interface IntakeSubmissionResult {
  submission: Submission;
  created: boolean;
}

export interface SubmissionRepository {
  intake(input: IntakeSubmissionInput): Promise<IntakeSubmissionResult>;
  getById(id: string): Promise<Submission | null>;
  transitionStatus(id: string, to: SubmissionStatus): Promise<Submission>;
}

const SUBMISSION_IDEMPOTENCY_INDEX = 'submissions_challenge_id_candidate_id_commit_sha_key';
const SUBMISSION_IDEMPOTENCY_DB_FIELDS = new Set(['challenge_id', 'candidate_id', 'commit_sha']);
const SUBMISSION_IDEMPOTENCY_MODEL_FIELDS = new Set(['challengeId', 'candidateId', 'commitSha']);

function hasSameFieldSet(fields: unknown, expected: ReadonlySet<string>): boolean {
  if (!Array.isArray(fields) || fields.length !== expected.size) {
    return false;
  }
  return fields.every((field) => typeof field === 'string' && expected.has(field));
}

function isSubmissionIdempotencyConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }

  const meta = err.meta as
    | {
        target?: unknown;
        driverAdapterError?: { cause?: { constraint?: { index?: unknown; fields?: unknown } } };
      }
    | undefined;

  const target = meta?.target;
  const constraint = meta?.driverAdapterError?.cause?.constraint;

  return (
    constraint?.index === SUBMISSION_IDEMPOTENCY_INDEX ||
    hasSameFieldSet(target, SUBMISSION_IDEMPOTENCY_DB_FIELDS) ||
    hasSameFieldSet(target, SUBMISSION_IDEMPOTENCY_MODEL_FIELDS) ||
    hasSameFieldSet(constraint?.fields, SUBMISSION_IDEMPOTENCY_DB_FIELDS)
  );
}

/**
 * Create a repository for idempotent submission intake and compare-and-set status transitions.
 */
export function createSubmissionRepository(client: PrismaClient): SubmissionRepository {
  return {
    async intake(input: IntakeSubmissionInput): Promise<IntakeSubmissionResult> {
      try {
        const submission = await client.submission.create({
          data: {
            challengeId: input.challengeId,
            candidateId: input.candidateId,
            prNumber: input.prNumber,
            commitSha: input.commitSha,
          },
        });
        return { submission, created: true };
      } catch (err: unknown) {
        if (!isSubmissionIdempotencyConflict(err)) {
          throw err;
        }

        const existing = await client.submission.findUnique({
          where: {
            challengeId_candidateId_commitSha: {
              challengeId: input.challengeId,
              candidateId: input.candidateId,
              commitSha: input.commitSha,
            },
          },
        });

        if (!existing) {
          throw err;
        }

        return { submission: existing, created: false };
      }
    },

    async getById(id: string): Promise<Submission | null> {
      return client.submission.findUnique({ where: { id } });
    },

    async transitionStatus(id: string, to: SubmissionStatus): Promise<Submission> {
      const allowedFrom = getAllowedFromStatuses(to);

      const updated = await client.submission.updateMany({
        where: {
          id,
          status: { in: allowedFrom },
        },
        data: { status: to },
      });

      if (updated.count === 0) {
        const existing = await client.submission.findUnique({ where: { id } });
        if (!existing) {
          throw new SubmissionNotFoundError(id);
        }
        throw new InvalidStatusTransitionError(id, existing.status, to);
      }

      const submission = await client.submission.findUnique({ where: { id } });
      if (!submission) {
        throw new SubmissionNotFoundError(id);
      }
      return submission;
    },
  };
}
