-- P43 L2: crypto positions. Additive and lossless.
-- 1) a new value of the enum InvestmentKind (the value is not used in this migration);
-- 2) the quantity of a movement grows from numeric(18,6) to numeric(20,8): the same 12 integer digits and two more decimals,
--    so every stored value stays exactly as it is (0.00012345 BTC needs 8 decimals).
ALTER TYPE "InvestmentKind" ADD VALUE IF NOT EXISTS 'CRYPTO';
ALTER TABLE "investment_movements" ALTER COLUMN "quantity" TYPE DECIMAL(20,8);
