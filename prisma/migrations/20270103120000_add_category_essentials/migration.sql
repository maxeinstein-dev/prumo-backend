-- P39 L2 (additive): categories the household marks "essential" (housing, health, education...), left out of "Onde cortar".
-- Only creates the table: no existing category is marked here. A row means marked; new households and new categories
-- get their defaults from the application, and the marks of existing households are applied by hand.
CREATE TABLE "category_essentials" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "category_name" VARCHAR(50) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "category_essentials_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "category_essentials_household_id_category_name_key" ON "category_essentials"("household_id", "category_name");

ALTER TABLE "category_essentials" ADD CONSTRAINT "category_essentials_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;
