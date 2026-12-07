-- Carteira L17c: the history of the refreshes of sector_suggestions (source, backup or not, date of the data).
-- Additive: one new table, nothing else changes.
-- CreateTable
CREATE TABLE "sector_suggestion_runs" (
    "id" UUID NOT NULL,
    "ran_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" VARCHAR(8) NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "source" VARCHAR(40),
    "fallback" BOOLEAN NOT NULL DEFAULT false,
    "official" BOOLEAN NOT NULL DEFAULT false,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "data_date" DATE,
    "warnings" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "sector_suggestion_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sector_suggestion_runs_kind_ran_at_idx" ON "sector_suggestion_runs"("kind", "ran_at");
