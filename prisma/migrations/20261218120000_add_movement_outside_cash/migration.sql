-- Carteira L10: a movement of the history settled outside the cash at the broker (an income already spent, a buy paid
-- with money that is not in the account). It counts in the figures and never in the cash. Every movement that already
-- exists stays false: its cash effect does not change.
-- AlterTable
ALTER TABLE "investment_movements" ADD COLUMN     "outside_cash" BOOLEAN NOT NULL DEFAULT false;
