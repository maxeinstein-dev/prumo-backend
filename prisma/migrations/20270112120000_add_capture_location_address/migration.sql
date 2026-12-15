-- P46 #02: the short address (street and neighborhood) the phone resolved for the point where it was. Optional: phones
-- without the address service, older phones and points with no answer keep it null.
ALTER TABLE "captured_notifications" ADD COLUMN "location_address" TEXT;
