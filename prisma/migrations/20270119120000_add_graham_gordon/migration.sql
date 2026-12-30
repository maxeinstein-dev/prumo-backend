-- Graham e Gordon, tickets 03 to 06 (additive: optional columns and two new tables).
-- The profit of the controllers, without the minorities: the one the profit per share is about.
ALTER TABLE "stock_years" ADD COLUMN "controllers_income" DECIMAL(30,2);
ALTER TABLE "stock_ttm" ADD COLUMN "controllers_income" DECIMAL(30,2);
-- The equity of the controllers over the shares in circulation, in reais; null when the pieces do not match.
ALTER TABLE "stock_ttm" ADD COLUMN "book_per_share" DECIMAL(20,8);
-- How many common and preferred shares a unit holds.
ALTER TABLE "stock_companies" ADD COLUMN "unit_on" INTEGER;
ALTER TABLE "stock_companies" ADD COLUMN "unit_pn" INTEGER;

-- The real rate of the Tesouro IPCA+ maturing closest to ten years ahead, one row a day. Global: the same for everyone.
CREATE TABLE "treasury_real_rates" (
    "date" DATE NOT NULL,
    "maturity" DATE NOT NULL,
    "rate_pct" DECIMAL(7,4) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "treasury_real_rates_pkey" PRIMARY KEY ("date")
);

-- The premises of a person for the range of Gordon, the same for all their FIIs.
CREATE TABLE "gordon_premises" (
    "household_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "risk_points" DECIMAL(5,2) NOT NULL,
    "growth_pct" DECIMAL(5,2) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gordon_premises_pkey" PRIMARY KEY ("household_id","owner_user_id")
);

-- AddForeignKey
ALTER TABLE "gordon_premises" ADD CONSTRAINT "gordon_premises_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "gordon_premises" ADD CONSTRAINT "gordon_premises_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
