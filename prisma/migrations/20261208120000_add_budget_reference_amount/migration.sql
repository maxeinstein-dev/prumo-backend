-- P26 L4: the average a reduced budget started from. Additive: one nullable column, nothing else changes.
-- AlterTable
ALTER TABLE "budgets" ADD COLUMN "reference_amount" DECIMAL(15,2);
