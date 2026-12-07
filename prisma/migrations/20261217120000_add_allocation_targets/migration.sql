-- Carteira L4: the allocation plan of each person of a household (additive: one new table, nothing else changes).
-- CreateTable
CREATE TABLE "allocation_targets" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "asset_class" "InvestmentAssetClass" NOT NULL,
    "percent" DECIMAL(5,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "allocation_targets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "allocation_targets_percent_check" CHECK ("percent" >= 0 AND "percent" <= 100)
);

-- CreateIndex
CREATE UNIQUE INDEX "allocation_targets_household_id_owner_user_id_asset_class_key" ON "allocation_targets"("household_id", "owner_user_id", "asset_class");

-- AddForeignKey
ALTER TABLE "allocation_targets" ADD CONSTRAINT "allocation_targets_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allocation_targets" ADD CONSTRAINT "allocation_targets_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
