-- P37 L2: how a split was typed, so editing the amount of a purchase knows whether the parts follow it (additive, nullable).
ALTER TABLE "transaction_shares" ADD COLUMN "strategy" VARCHAR(10);
