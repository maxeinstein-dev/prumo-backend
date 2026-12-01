-- P26 L2: dismissed spending-review suggestions and "Cancelei" decisions.
-- Additive: two new tables, nothing else changes.
-- CreateTable
CREATE TABLE "review_dismissals" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "key" VARCHAR(300) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "review_decisions" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "key" VARCHAR(300) NOT NULL,
    "label" VARCHAR(200) NOT NULL,
    "category_name" VARCHAR(50),
    "decided_month" VARCHAR(7) NOT NULL,
    "monthly_cents" INTEGER NOT NULL,
    "recurrence_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "review_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "review_dismissals_household_id_kind_key_key" ON "review_dismissals"("household_id", "kind", "key");

-- CreateIndex
CREATE UNIQUE INDEX "review_decisions_household_id_kind_key_key" ON "review_decisions"("household_id", "kind", "key");

-- AddForeignKey
ALTER TABLE "review_dismissals" ADD CONSTRAINT "review_dismissals_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;
