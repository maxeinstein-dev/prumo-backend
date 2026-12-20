-- P50 08: when the bank data of each connection was last updated at Pluggy, as of the last clean import. The job runs
-- every 3 hours and skips a connection while this does not move.
-- Additive: one nullable column, nothing else changes.
-- AlterTable
ALTER TABLE "open_finance_links" ADD COLUMN     "bank_updated_at" TIMESTAMPTZ(3);
