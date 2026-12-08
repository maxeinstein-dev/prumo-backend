-- Carteira L20: an asset the user is studying is a position with no movements marked study; it counts in nothing of the
-- portfolio. Additive: every position there is stays held (false).
ALTER TABLE "investment_positions" ADD COLUMN "study" BOOLEAN NOT NULL DEFAULT false;
