-- Carteira L17: the sector of an asset, typed by the user (additive: one optional column).
ALTER TABLE "investment_positions" ADD COLUMN "sector" VARCHAR(40);
