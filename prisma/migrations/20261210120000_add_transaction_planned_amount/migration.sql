-- P28: the forecast of a recurrence occurrence, kept apart from the paid amount. Additive: one nullable column, nothing
-- else changes; existing rows stay null.
-- AlterTable
ALTER TABLE "transactions" ADD COLUMN "planned_amount" DECIMAL(15,2);
