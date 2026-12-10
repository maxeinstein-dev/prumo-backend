-- P40 L1 (additive): marks the employments whose salary recurrence was created by the employment itself. Only that one is kept
-- in step with the job without exception (amount, end, active); a recurrence the user linked by hand follows less. Nothing is
-- marked here: rows that exist keep false.
ALTER TABLE "employments" ADD COLUMN "salary_recurrence_owned" BOOLEAN NOT NULL DEFAULT false;
