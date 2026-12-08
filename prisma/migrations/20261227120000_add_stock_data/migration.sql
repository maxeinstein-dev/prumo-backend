-- Carteira L21: the yes/no questions of stocks answered from public data. Additive: two new tables, filled by the
-- weekly job of the server from the FCA and the DFP of the CVM and the COTAHIST of the B3.

-- CreateTable
CREATE TABLE "stock_companies" (
    "ticker" VARCHAR(12) NOT NULL,
    "cnpj" VARCHAR(20) NOT NULL,
    "share_class" VARCHAR(4),
    "segment" VARCHAR(80),
    "listing_start" DATE,
    "fca_ref" DATE NOT NULL,
    "liquidity_month" VARCHAR(7),
    "avg_daily_liquidity" DECIMAL(20,2),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_companies_pkey" PRIMARY KEY ("ticker")
);

-- CreateTable
CREATE TABLE "stock_years" (
    "cnpj" VARCHAR(20) NOT NULL,
    "year" INTEGER NOT NULL,
    "revenue" DECIMAL(30,2),
    "ebit" DECIMAL(30,2),
    "net_income" DECIMAL(30,2),
    "equity" DECIMAL(30,2),
    "loans" DECIMAL(30,2),
    "cash" DECIMAL(30,2),
    "dividends" DECIMAL(30,2),
    "eps_on" DECIMAL(30,10),
    "eps_pn" DECIMAL(30,10),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_years_pkey" PRIMARY KEY ("cnpj", "year")
);
