-- P48 #01: a refund (estorno) created from the purchase keeps the purchase it gives back. Optional: loose refunds and
-- every other row keep it null. Deleting the purchase leaves the refund loose (SET NULL), never deletes it.
ALTER TABLE "transactions" ADD COLUMN "refund_of_transaction_id" UUID;

CREATE INDEX "transactions_refund_of_transaction_id_idx" ON "transactions"("refund_of_transaction_id");

ALTER TABLE "transactions" ADD CONSTRAINT "transactions_refund_of_transaction_id_fkey" FOREIGN KEY ("refund_of_transaction_id") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
