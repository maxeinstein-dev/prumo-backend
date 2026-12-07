-- Carteira L15: the dated table of the tax rates of the investments (additive: one enum and one new table, nothing else
-- changes). A change of law is a new row with its own valid_from (and valid_to on the old one), never a code change.
-- rate_pct is a percentage; min_days/max_days are the days since the application, both ends included (NULL = open).
-- A row with a product (LCA, LCI, CRA, CRI) wins over the general rows of its rule.

-- CreateEnum
CREATE TYPE "InvestmentTaxRule" AS ENUM ('IR_FIXED_INCOME', 'IOF', 'FII_SALE', 'STOCK_SALE');

-- CreateTable
CREATE TABLE "investment_tax_rates" (
    "id" UUID NOT NULL,
    "rule" "InvestmentTaxRule" NOT NULL,
    "product" VARCHAR(10),
    "min_days" INTEGER,
    "max_days" INTEGER,
    "rate_pct" DECIMAL(7,4) NOT NULL,
    "monthly_exemption" DECIMAL(15,2),
    "valid_from" DATE NOT NULL,
    "valid_to" DATE,
    "note" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investment_tax_rates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "investment_tax_rates_rate_pct_check" CHECK ("rate_pct" >= 0 AND "rate_pct" <= 100),
    CONSTRAINT "investment_tax_rates_valid_check" CHECK ("valid_to" IS NULL OR "valid_to" >= "valid_from")
);

-- CreateIndex
CREATE INDEX "investment_tax_rates_rule_valid_from_idx" ON "investment_tax_rates"("rule", "valid_from");

-- Seed: the rates in force on 07/12/2026 (specs/investimentos-carteira-fase2.md section 6).
INSERT INTO "investment_tax_rates" ("id", "rule", "product", "min_days", "max_days", "rate_pct", "monthly_exemption", "valid_from", "valid_to", "note") VALUES
(gen_random_uuid(), 'IR_FIXED_INCOME', NULL, 0, 180, 22.5, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 1, I: até 180 dias'),
(gen_random_uuid(), 'IR_FIXED_INCOME', NULL, 181, 360, 20, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 1, II: 181 a 360 dias'),
(gen_random_uuid(), 'IR_FIXED_INCOME', NULL, 361, 720, 17.5, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 1, III: 361 a 720 dias'),
(gen_random_uuid(), 'IR_FIXED_INCOME', NULL, 721, NULL, 15, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 1, IV: acima de 720 dias'),
(gen_random_uuid(), 'IR_FIXED_INCOME', 'LCA', NULL, NULL, 0, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 3, IV: LCA isenta para pessoa física'),
(gen_random_uuid(), 'IR_FIXED_INCOME', 'LCI', NULL, NULL, 0, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 3, II: LCI isenta para pessoa física'),
(gen_random_uuid(), 'IR_FIXED_INCOME', 'CRA', NULL, NULL, 0, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 3, IV: CRA isento para pessoa física'),
(gen_random_uuid(), 'IR_FIXED_INCOME', 'CRI', NULL, NULL, 0, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 3, II: CRI isento para pessoa física'),
(gen_random_uuid(), 'IOF', NULL, 0, 1, 96, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 1 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 2, 2, 93, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 2 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 3, 3, 90, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 3 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 4, 4, 86, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 4 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 5, 5, 83, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 5 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 6, 6, 80, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 6 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 7, 7, 76, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 7 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 8, 8, 73, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 8 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 9, 9, 70, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 9 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 10, 10, 66, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 10 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 11, 11, 63, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 11 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 12, 12, 60, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 12 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 13, 13, 56, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 13 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 14, 14, 53, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 14 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 15, 15, 50, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 15 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 16, 16, 46, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 16 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 17, 17, 43, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 17 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 18, 18, 40, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 18 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 19, 19, 36, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 19 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 20, 20, 33, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 20 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 21, 21, 30, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 21 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 22, 22, 26, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 22 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 23, 23, 23, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 23 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 24, 24, 20, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 24 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 25, 25, 16, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 25 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 26, 26, 13, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 26 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 27, 27, 10, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 27 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 28, 28, 6, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 28 dia(s)'),
(gen_random_uuid(), 'IOF', NULL, 29, 29, 3, NULL, '2005-01-01', NULL, 'Decreto 6.306/2007, anexo: IOF regressivo, 29 dia(s)'),
(gen_random_uuid(), 'FII_SALE', NULL, NULL, NULL, 20, NULL, '2005-01-01', NULL, 'Lei 11.033/2004, art. 3, par. único e Lei 8.668/1993, art. 18: ganho na venda de cota de FII'),
(gen_random_uuid(), 'STOCK_SALE', NULL, NULL, NULL, 15, 20000.0, '2005-01-01', NULL, 'Lei 11.033/2004, art. 2, II e Lei 11.196/2005, art. 3, I: ações, isento até R$ 20 mil de vendas no mês');
