-- A savings of the bank as part of a goal: the link, the optional rate, the last estimate read from the bank and the support
-- balance the next estimates start from; and, on a transfer, the savings the money went to or came from. Additive: only
-- optional columns; no row changes.
ALTER TABLE "open_finance_savings"
  ADD COLUMN "rate_percent" DECIMAL(6,2),
  ADD COLUMN "savings_goal_id" UUID,
  ADD COLUMN "goal_since" DATE,
  ADD COLUMN "estimated_balance" DECIMAL(15,2),
  ADD COLUMN "estimated_at" TIMESTAMPTZ(3),
  ADD COLUMN "anchor_balance" DECIMAL(15,2),
  ADD COLUMN "anchor_date" DATE;

CREATE INDEX "open_finance_savings_savings_goal_id_idx" ON "open_finance_savings"("savings_goal_id");

ALTER TABLE "open_finance_savings"
  ADD CONSTRAINT "open_finance_savings_savings_goal_id_fkey" FOREIGN KEY ("savings_goal_id") REFERENCES "savings_goals"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "transactions" ADD COLUMN "open_finance_savings_id" UUID;

CREATE INDEX "transactions_open_finance_savings_id_idx" ON "transactions"("open_finance_savings_id");

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_open_finance_savings_id_fkey" FOREIGN KEY ("open_finance_savings_id") REFERENCES "open_finance_savings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
