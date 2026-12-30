-- Graham e Gordon 07: the physical vacancy of a FII of properties (informe trimestral of the CVM), weighted by the area.
-- Additive: optional columns, filled by the weekly job of the server.
ALTER TABLE "fii_funds" ADD COLUMN "vacancy_quarter_end" DATE,
ADD COLUMN "vacancy_pct" DECIMAL(9,4),
ADD COLUMN "vacancy_missing" VARCHAR(20),
ADD COLUMN "vacancy_empty_count" INTEGER,
ADD COLUMN "vacancy_empty_points" DECIMAL(9,4);
