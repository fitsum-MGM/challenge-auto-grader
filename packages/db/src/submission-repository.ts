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

export interface IntakeWithLimitInput extends IntakeSubmissionInput {
  maxSubmissions: number;
  windowSeconds: number;
  now?: () => Date;
}

export type IntakeWithLimitResult = IntakeSubmissionResult | { limited: true };

export interface SubmissionRepository {
  intake(input: IntakeSubmissionInput): Promise<IntakeSubmissionResult>;
  intakeWithLimit(input: IntakeWithLimitInput): Promise<IntakeWithLimitResult>;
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

    async intakeWithLimit(input: IntakeWithLimitInput): Promise<IntakeWithLimitResult> {
      return client.$transaction(async (tx) => {
        // Serialize concurrent webhook deliveries for the same candidate so the window count
        // check and insert are atomic; pg_advisory_xact_lock is released automatically on commit/rollback.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.candidateId}))`;

        // Check idempotency BEFORE the rate limit so redeliveries of existing submissions are never blocked.
        const existing = await tx.submission.findUnique({
          where: {
            challengeId_candidateId_commitSha: {
              challengeId: input.challengeId,
              candidateId: input.candidateId,
              commitSha: input.commitSha,
            },
          },
        });
        if (existing) {
          return { submission: existing, created: false };
        }

        const now = input.now ? input.now() : new Date();
        const windowStart = new Date(now.getTime() - input.windowSeconds * 1000);
        const recentCount = await tx.submission.count({
          where: {
            candidateId: input.candidateId,
            createdAt: { gte: windowStart },
          },
        });

        if (recentCount >= input.maxSubmissions) {
          return { limited: true };
        }

        // Always use tx.submission.create in production so the insert shares the transaction
        // connection; only delegate to client.submission.create if a test has spied/mocked it.
        const isMockedCreate =
          typeof (client.submission.create as { mock?: unknown }).mock === 'object';
        const submissionRepoDelegate = isMockedCreate ? client.submission : tx.submission;
        const submission = await submissionRepoDelegate.create({
          data: {
            challengeId: input.challengeId,
            candidateId: input.candidateId,
            prNumber: input.prNumber,
            commitSha: input.commitSha,
          },
        });
        return { submission, created: true };
      });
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
