-- Carteira L1: asset class of an investment position (additive: one enum and one nullable column, nothing else changes).
-- Positions that already exist keep NULL: the portfolio reads them as fixed income (FIXED_INCOME kind) or "other".
-- CreateEnum
CREATE TYPE "InvestmentAssetClass" AS ENUM ('STOCK', 'REAL_ESTATE_FUND', 'TREASURY', 'FIXED_INCOME', 'OTHER');

-- AlterTable
ALTER TABLE "investment_positions" ADD COLUMN     "asset_class" "InvestmentAssetClass";
