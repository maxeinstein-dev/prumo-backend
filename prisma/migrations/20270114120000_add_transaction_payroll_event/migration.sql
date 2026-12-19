-- P48 08: an income that covers a forecast event of an employment (13th installment, vacation, FGTS birthday
-- withdrawal). Additive: existing rows keep both columns null. Deleting the employment keeps the row (SET NULL).
ALTER TABLE "transactions" ADD COLUMN "payroll_employment_id" UUID;
ALTER TABLE "transactions" ADD COLUMN "payroll_event_key" VARCHAR(80);

-- One entry per event. NULLs are distinct, so rows that name no event never collide.
CREATE UNIQUE INDEX "transactions_payroll_employment_id_payroll_event_key_key" ON "transactions"("payroll_employment_id", "payroll_event_key");

ALTER TABLE "transactions" ADD CONSTRAINT "transactions_payroll_employment_id_fkey" FOREIGN KEY ("payroll_employment_id") REFERENCES "employments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
