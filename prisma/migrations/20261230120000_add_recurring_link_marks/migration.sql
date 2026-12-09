-- P34: how an entry became an occurrence of a recurrence, and the pairs the user undid. Additive: one new table, nothing
-- existing changes. A rejected pair (recurring_transaction_id, transaction_id) is never linked again by the job, the
-- forecasts or the manual entry; competence_filled lets "desfazer" clear the competence month the link filled; advanced_from and
-- advanced_to let it put the recurrence back when the link also moved it on.

-- CreateTable
CREATE TABLE "recurring_link_marks" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "recurring_transaction_id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "competence_filled" BOOLEAN NOT NULL DEFAULT false,
    "rejected" BOOLEAN NOT NULL DEFAULT false,
    "advanced_from" DATE,
    "advanced_to" DATE,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "recurring_link_marks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "recurring_link_marks_household_id_idx" ON "recurring_link_marks"("household_id");

-- CreateIndex
CREATE INDEX "recurring_link_marks_transaction_id_idx" ON "recurring_link_marks"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "recurring_link_marks_recurring_transaction_id_transaction_id_key" ON "recurring_link_marks"("recurring_transaction_id", "transaction_id");

-- AddForeignKey
ALTER TABLE "recurring_link_marks" ADD CONSTRAINT "recurring_link_marks_recurring_transaction_id_fkey" FOREIGN KEY ("recurring_transaction_id") REFERENCES "recurring_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recurring_link_marks" ADD CONSTRAINT "recurring_link_marks_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
