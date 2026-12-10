-- P36 L3: the day an account's opening balance is from, so the net worth of past months does not carry a balance
-- registered today back to months before it existed. Additive: one nullable column, nothing existing changes.

-- AlterTable
ALTER TABLE "accounts" ADD COLUMN "opening_balance_date" DATE;
