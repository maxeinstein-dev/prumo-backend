-- The month a settlement is about (ticket 18): December paid in January clears December. NULL = the month of its date;
-- no settlement is rewritten.
ALTER TABLE "settlements" ADD COLUMN "competence_month" VARCHAR(7);

ALTER TABLE "settlements" ADD CONSTRAINT "settlements_competence_month_format"
  CHECK ("competence_month" IS NULL OR "competence_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
