-- P34 L3: "Pular este mês". An occurrence the user skipped (the service did not charge that month): the recurrence moves
-- on without creating an entry and this row is its history. Additive: one new table, nothing existing changes.

-- CreateTable
CREATE TABLE "recurring_skips" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "recurring_transaction_id" UUID NOT NULL,
    "due_date" DATE NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recurring_skips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "recurring_skips_household_id_idx" ON "recurring_skips"("household_id");

-- CreateIndex
CREATE UNIQUE INDEX "recurring_skips_recurring_transaction_id_due_date_key" ON "recurring_skips"("recurring_transaction_id", "due_date");

-- AddForeignKey
ALTER TABLE "recurring_skips" ADD CONSTRAINT "recurring_skips_recurring_transaction_id_fkey" FOREIGN KEY ("recurring_transaction_id") REFERENCES "recurring_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
