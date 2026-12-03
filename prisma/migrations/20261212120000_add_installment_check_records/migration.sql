-- Records of the card installment check against the bank (P25 L7) when it found differences. Additive.
-- CreateTable
CREATE TABLE "installment_check_records" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "checked_at" TIMESTAMPTZ(3) NOT NULL,
    "matched" INTEGER NOT NULL,
    "waiting" INTEGER NOT NULL,
    "divergences" JSONB NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "installment_check_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "installment_check_records_household_id_account_id_checked_a_idx" ON "installment_check_records"("household_id", "account_id", "checked_at");

-- AddForeignKey
ALTER TABLE "installment_check_records" ADD CONSTRAINT "installment_check_records_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "installment_check_records" ADD CONSTRAINT "installment_check_records_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

