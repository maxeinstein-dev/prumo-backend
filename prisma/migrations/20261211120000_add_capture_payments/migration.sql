-- A capture confirmed as the payment of bills (card invoice, occurrences of recurrences, rows already paid): one row per
-- transaction it paid. Additive: nothing existing changes.
CREATE TABLE "capture_payments" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "capture_id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "capture_payments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "capture_payments_transaction_id_key" ON "capture_payments"("transaction_id");
CREATE INDEX "capture_payments_household_id_capture_id_idx" ON "capture_payments"("household_id", "capture_id");

ALTER TABLE "capture_payments" ADD CONSTRAINT "capture_payments_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "capture_payments" ADD CONSTRAINT "capture_payments_capture_id_fkey" FOREIGN KEY ("capture_id") REFERENCES "captured_notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "capture_payments" ADD CONSTRAINT "capture_payments_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
