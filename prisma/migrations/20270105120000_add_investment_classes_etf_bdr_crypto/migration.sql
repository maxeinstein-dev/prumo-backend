-- P43 L1: three new asset classes of the portfolio (ETF, BDR and crypto).
-- Additive: new values of an existing enum; no row and no other migration changes. The values are not used here.
ALTER TYPE "InvestmentAssetClass" ADD VALUE IF NOT EXISTS 'ETF';
ALTER TYPE "InvestmentAssetClass" ADD VALUE IF NOT EXISTS 'BDR';
ALTER TYPE "InvestmentAssetClass" ADD VALUE IF NOT EXISTS 'CRYPTO';
