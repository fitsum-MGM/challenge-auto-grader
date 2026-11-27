-- CreateEnum
CREATE TYPE "submission_status" AS ENUM ('queued', 'running', 'completed', 'failed', 'timed_out', 'error');

-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('admin', 'reviewer');

-- CreateTable
CREATE TABLE "challenges" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "runner_type" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "candidates" (
    "id" UUID NOT NULL,
    "github_username" TEXT NOT NULL,
    "display_name" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "candidates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "submissions" (
    "id" UUID NOT NULL,
    "challenge_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "status" "submission_status" NOT NULL DEFAULT 'queued',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "grading_runs" (
    "id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "status" "submission_status" NOT NULL DEFAULT 'queued',
    "started_at" TIMESTAMPTZ,
    "finished_at" TIMESTAMPTZ,
    "failure_reason" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "grading_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "results" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "tests_passed" INTEGER NOT NULL,
    "tests_total" INTEGER NOT NULL,
    "quality" JSONB NOT NULL,
    "score_total" DECIMAL(5,2) NOT NULL,
    "score_breakdown" JSONB NOT NULL,
    "log_reference" TEXT,

    CONSTRAINT "results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "similarity_flags" (
    "id" UUID NOT NULL,
    "submission_a" UUID NOT NULL,
    "submission_b" UUID NOT NULL,
    "similarity" DECIMAL(5,4) NOT NULL,
    "details" JSONB NOT NULL,
    "reviewed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "similarity_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "user_role" NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "challenges_repo_key" ON "challenges"("repo");

-- CreateIndex
CREATE UNIQUE INDEX "candidates_github_username_key" ON "candidates"("github_username");

-- CreateIndex
CREATE INDEX "submissions_status_idx" ON "submissions"("status");

-- CreateIndex
CREATE INDEX "submissions_challenge_id_idx" ON "submissions"("challenge_id");

-- CreateIndex
CREATE UNIQUE INDEX "submissions_challenge_id_candidate_id_commit_sha_key" ON "submissions"("challenge_id", "candidate_id", "commit_sha");

-- CreateIndex
CREATE INDEX "grading_runs_submission_id_status_idx" ON "grading_runs"("submission_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "results_run_id_key" ON "results"("run_id");

-- CreateIndex
CREATE INDEX "results_score_total_idx" ON "results"("score_total");

-- CreateIndex
CREATE INDEX "similarity_flags_reviewed_idx" ON "similarity_flags"("reviewed");

-- CreateIndex
CREATE UNIQUE INDEX "similarity_flags_submission_a_submission_b_key" ON "similarity_flags"("submission_a", "submission_b");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_challenge_id_fkey" FOREIGN KEY ("challenge_id") REFERENCES "challenges"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_runs" ADD CONSTRAINT "grading_runs_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "results" ADD CONSTRAINT "results_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "grading_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "similarity_flags" ADD CONSTRAINT "similarity_flags_submission_a_fkey" FOREIGN KEY ("submission_a") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "similarity_flags" ADD CONSTRAINT "similarity_flags_submission_b_fkey" FOREIGN KEY ("submission_b") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraint: ensure total score stays within 0..100
ALTER TABLE "results" ADD CONSTRAINT "results_score_total_range" CHECK ("score_total" BETWEEN 0 AND 100);

-- CheckConstraint: ensure passed test count is non-negative
ALTER TABLE "results" ADD CONSTRAINT "results_tests_passed_non_negative" CHECK ("tests_passed" >= 0);

-- CheckConstraint: ensure passed tests never exceed total tests
ALTER TABLE "results" ADD CONSTRAINT "results_tests_passed_lte_total" CHECK ("tests_passed" <= "tests_total");

-- CheckConstraint: ensure similarity score stays within 0..1
ALTER TABLE "similarity_flags" ADD CONSTRAINT "similarity_flags_similarity_range" CHECK ("similarity" BETWEEN 0 AND 1);

-- CheckConstraint: store each pair once in canonical order so (A, B) and (B, A) cannot both exist; callers must order the two ids before inserting
ALTER TABLE "similarity_flags" ADD CONSTRAINT "similarity_flags_ordered_pair" CHECK ("submission_a" < "submission_b");
