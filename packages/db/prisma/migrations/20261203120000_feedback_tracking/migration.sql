-- CreateTable
CREATE TABLE "submission_statuses" (
    "submission_id" UUID NOT NULL,
    "state" TEXT NOT NULL,
    "posted_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "submission_statuses_pkey" PRIMARY KEY ("submission_id")
);

-- CreateTable
CREATE TABLE "pr_comments" (
    "id" UUID NOT NULL,
    "challenge_id" UUID NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "comment_id" BIGINT NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pr_comments_challenge_id_pr_number_key" ON "pr_comments"("challenge_id", "pr_number");

-- AddForeignKey
ALTER TABLE "submission_statuses" ADD CONSTRAINT "submission_statuses_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_comments" ADD CONSTRAINT "pr_comments_challenge_id_fkey" FOREIGN KEY ("challenge_id") REFERENCES "challenges"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraint: restrict submission_statuses.state to non-failure GitHub commit status states
ALTER TABLE "submission_statuses" ADD CONSTRAINT "submission_statuses_state_check" CHECK ("state" IN ('pending', 'success', 'error'));

-- CheckConstraint: require positive GitHub pull request numbers
ALTER TABLE "pr_comments" ADD CONSTRAINT "pr_comments_pr_number_positive" CHECK ("pr_number" > 0);

-- CheckConstraint: require positive GitHub issue comment IDs
ALTER TABLE "pr_comments" ADD CONSTRAINT "pr_comments_comment_id_positive" CHECK ("comment_id" > 0);
