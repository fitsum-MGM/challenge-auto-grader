-- CreateTable
CREATE TABLE "score_adjustments" (
    "id" UUID NOT NULL,
    "result_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "delta" DECIMAL(5,2) NOT NULL,
    "note" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "score_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "score_adjustments_result_id_idx" ON "score_adjustments"("result_id");

-- AddForeignKey
ALTER TABLE "score_adjustments" ADD CONSTRAINT "score_adjustments_result_id_fkey" FOREIGN KEY ("result_id") REFERENCES "results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "score_adjustments" ADD CONSTRAINT "score_adjustments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraint: keep adjustment delta within -100..100
ALTER TABLE "score_adjustments" ADD CONSTRAINT "score_adjustments_delta_range" CHECK ("delta" BETWEEN -100 AND 100);

-- CheckConstraint: disallow zero-value no-op adjustments
ALTER TABLE "score_adjustments" ADD CONSTRAINT "score_adjustments_delta_non_zero" CHECK ("delta" <> 0);

-- CheckConstraint: require non-empty adjustment notes up to 1000 characters
ALTER TABLE "score_adjustments" ADD CONSTRAINT "score_adjustments_note_length" CHECK (char_length("note") BETWEEN 1 AND 1000);
