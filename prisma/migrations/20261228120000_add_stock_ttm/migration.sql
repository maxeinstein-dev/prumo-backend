-- Carteira L21b: the last twelve months of each company (the DFP of the year before, the ITR of the latest quarter),
-- used by the questions of stocks. Additive: one new table, replaced by the weekly job of the server.

-- CreateTable
CREATE TABLE "stock_ttm" (
    "cnpj" VARCHAR(20) NOT NULL,
    "period_end" DATE NOT NULL,
    "revenue" DECIMAL(30,2),
    "ebit" DECIMAL(30,2),
    "net_income" DECIMAL(30,2),
    "equity" DECIMAL(30,2),
    "loans" DECIMAL(30,2),
    "cash" DECIMAL(30,2),
    "eps_on" DECIMAL(30,10),
    "eps_pn" DECIMAL(30,10),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_ttm_pkey" PRIMARY KEY ("cnpj")
);
