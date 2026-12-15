-- P46: where the phone was when the bank notice of an outflow arrived (exact point, kept with the capture). All optional:
-- notices from e-mail, from the broker, incomes and phones without the permission keep them null.
ALTER TABLE "captured_notifications" ADD COLUMN "latitude" DOUBLE PRECISION;
ALTER TABLE "captured_notifications" ADD COLUMN "longitude" DOUBLE PRECISION;
ALTER TABLE "captured_notifications" ADD COLUMN "location_accuracy_m" INTEGER;
ALTER TABLE "captured_notifications" ADD COLUMN "located_at" TIMESTAMPTZ(3);
