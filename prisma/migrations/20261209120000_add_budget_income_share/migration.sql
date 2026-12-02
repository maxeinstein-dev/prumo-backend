-- P27 L6: category ceilings as a percentage of the household's income base. Additive: one nullable column on
-- budgets (null = a fixed ceiling, as before) and one new table; no existing row changes.

-- AlterTable
ALTER TABLE "budgets" ADD COLUMN "income_share_percent" DECIMAL(7,4);

-- CreateTable
CREATE TABLE "household_income_bases" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "household_income_bases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "household_income_bases_household_id_month_key" ON "household_income_bases"("household_id", "month");

-- AddForeignKey
ALTER TABLE "household_income_bases" ADD CONSTRAINT "household_income_bases_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;
