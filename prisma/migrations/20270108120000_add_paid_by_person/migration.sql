-- P44 L1: expense paid by another person. Additive, no data is touched.
-- ON DELETE NO ACTION (not RESTRICT): deleting a household deletes its transactions and people in the same command and
-- must not be blocked. The check says what a row with a payer is: an expense with no account (it never moves a balance).
-- `paid` is free: a pending occurrence with a payer is valid (its "I owe them" share is only born when it is confirmed).
ALTER TABLE "transactions" ADD COLUMN "paid_by_person_id" UUID;
ALTER TABLE "recurring_transactions" ADD COLUMN "paid_by_person_id" UUID;

ALTER TABLE "transactions" ADD CONSTRAINT "transactions_paid_by_person_id_fkey" FOREIGN KEY ("paid_by_person_id") REFERENCES "people"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "recurring_transactions" ADD CONSTRAINT "recurring_transactions_paid_by_person_id_fkey" FOREIGN KEY ("paid_by_person_id") REFERENCES "people"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "transactions" ADD CONSTRAINT "transactions_paid_by_person_check" CHECK ("paid_by_person_id" IS NULL OR ("account_id" IS NULL AND "type" = 'EXPENSE'));

CREATE INDEX "transactions_household_id_paid_by_person_id_idx" ON "transactions"("household_id", "paid_by_person_id");
