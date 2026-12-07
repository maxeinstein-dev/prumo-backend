-- Carteira L19: the yes/no questions of the rating answered from public data. Additive: two new tables (filled by the
-- weekly job of the server from the informes of the CVM and the quotes file of the B3) and three optional columns.

-- CreateTable
CREATE TABLE "fii_funds" (
    "ticker" VARCHAR(12) NOT NULL,
    "cnpj" VARCHAR(20) NOT NULL,
    "isin" VARCHAR(12) NOT NULL,
    "start_date" DATE,
    "quarter_end" DATE,
    "top_property_revenue_pct" DECIMAL(9,4),
    "liquidity_month" VARCHAR(7),
    "avg_daily_liquidity" DECIMAL(20,2),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fii_funds_pkey" PRIMARY KEY ("ticker")
);

-- CreateTable
CREATE TABLE "fii_monthly" (
    "ticker" VARCHAR(12) NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "net_worth" DECIMAL(20,2),
    "holders" INTEGER,
    "nav_per_share" DECIMAL(20,8),
    "dividend_yield" DECIMAL(14,10),
    "equity_return" DECIMAL(14,10),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fii_monthly_pkey" PRIMARY KEY ("ticker", "month")
);

-- AlterTable: the optional rule of a question (indicator, comparison, limit); without it the question stays manual.
ALTER TABLE "rating_questions" ADD COLUMN "rule_indicator" VARCHAR(32),
ADD COLUMN "rule_op" VARCHAR(2),
ADD COLUMN "rule_limit" DECIMAL(20,6);

-- AlterTable: the informe the data had when the user changed an automatic answer (the change lasts until the next one).
ALTER TABLE "rating_answers" ADD COLUMN "auto_ref" VARCHAR(10);
