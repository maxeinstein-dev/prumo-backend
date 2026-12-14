-- "Ignorar esta diferença" of the card installment check: a series the user marked as not a difference. Additive: one new
-- table, nothing existing changes.

-- CreateTable
CREATE TABLE "installment_ignores" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "description" VARCHAR(200) NOT NULL,
    "total" INTEGER NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "installment_ignores_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "installment_ignores_household_id_idx" ON "installment_ignores"("household_id");

-- CreateIndex
CREATE UNIQUE INDEX "installment_ignores_series_key" ON "installment_ignores"("account_id", "description", "total", "amount_cents");

-- AddForeignKey
ALTER TABLE "installment_ignores" ADD CONSTRAINT "installment_ignores_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "installment_ignores" ADD CONSTRAINT "installment_ignores_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
