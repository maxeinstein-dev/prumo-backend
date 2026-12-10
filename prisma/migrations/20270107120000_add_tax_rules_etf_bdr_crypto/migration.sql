-- P43 L4: the sale rules of the three new classes of the portfolio (additive: three values in the enum, nothing else).
-- The rows that use them are seeded by the next migration: PostgreSQL does not let a value added to an enum be used in
-- the same transaction that adds it.

-- AlterEnum
ALTER TYPE "InvestmentTaxRule" ADD VALUE IF NOT EXISTS 'ETF_SALE';
ALTER TYPE "InvestmentTaxRule" ADD VALUE IF NOT EXISTS 'BDR_SALE';
ALTER TYPE "InvestmentTaxRule" ADD VALUE IF NOT EXISTS 'CRYPTO_SALE';
