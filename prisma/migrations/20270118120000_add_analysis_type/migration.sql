-- Graham e Gordon, tickets 01 and 02 (additive: two optional columns).
-- The segment of the B3 ("Bancos"), next to its broad sector ("Financeiro"); null for FIIs and until the next refresh.
ALTER TABLE "sector_suggestions" ADD COLUMN "industry" VARCHAR(80);
-- The analysis type the user chose; null = the one the industry suggests.
ALTER TABLE "investment_positions" ADD COLUMN "analysis_type" VARCHAR(20);
