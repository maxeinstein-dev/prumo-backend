-- Yields (daily yield of an account, income of a fund) are confirmed by themselves as "Rendimentos"; per household, on by default.
ALTER TABLE "households" ADD COLUMN "auto_confirm_yields" BOOLEAN NOT NULL DEFAULT true;
