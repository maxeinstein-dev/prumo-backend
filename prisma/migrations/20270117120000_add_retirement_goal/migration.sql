-- Two kinds of goal: the emergency reserve, which always comes before the others, and the retirement, with a monthly income
-- wanted instead of a typed target. Additive: new values of an existing enum (not used here) and optional columns; no row
-- changes.
ALTER TYPE "SavingsGoalKind" ADD VALUE IF NOT EXISTS 'EMERGENCY';
ALTER TYPE "SavingsGoalKind" ADD VALUE IF NOT EXISTS 'RETIREMENT';

ALTER TABLE "savings_goals"
  ADD COLUMN "retirement_income" DECIMAL(15,2),
  ADD COLUMN "retirement_real_rate" DECIMAL(5,2),
  ADD COLUMN "retirement_income_month" VARCHAR(7),
  ADD COLUMN "retirement_age" INTEGER;
