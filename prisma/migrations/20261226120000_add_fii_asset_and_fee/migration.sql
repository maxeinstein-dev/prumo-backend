-- Carteira L19b: two more answers of the rating from public data. Additive: three optional columns.
-- The administration fee of each informe mensal (fraction, as the CVM files it).
ALTER TABLE "fii_monthly" ADD COLUMN "admin_fee" DECIMAL(14,10);

-- The largest asset of a fund in the latest informe trimestral, in % of the sum of its assets (funds without properties).
ALTER TABLE "fii_funds" ADD COLUMN "asset_quarter_end" DATE,
ADD COLUMN "top_asset_pct" DECIMAL(9,4);
