-- P37 L2 (additive): how a split was typed, so editing the amount of a purchase knows whether the parts follow it;
-- and whether the entry of a settlement was created together with it (so undoing it may offer to delete that entry).
ALTER TABLE "transaction_shares" ADD COLUMN "strategy" VARCHAR(10);
ALTER TABLE "settlements" ADD COLUMN "created_transaction" BOOLEAN NOT NULL DEFAULT false;
