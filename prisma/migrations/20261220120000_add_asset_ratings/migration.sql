-- Carteira L16b: the rating of an asset (0 to 10, given by the user), the yes/no questions the user writes for a type,
-- their answers, and the history of the calculated contributions. Additive: one optional column and three new tables.

-- AlterTable
ALTER TABLE "investment_positions" ADD COLUMN "rating" SMALLINT;
ALTER TABLE "investment_positions" ADD CONSTRAINT "investment_positions_rating_check" CHECK ("rating" IS NULL OR "rating" BETWEEN 0 AND 10);

-- CreateTable
CREATE TABLE "rating_questions" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "asset_class" "InvestmentAssetClass" NOT NULL,
    "text" VARCHAR(200) NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rating_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rating_answers" (
    "id" UUID NOT NULL,
    "question_id" UUID NOT NULL,
    "position_id" UUID NOT NULL,
    "yes" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rating_answers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investment_contributions" (
    "id" UUID NOT NULL,
    "household_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "split" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investment_contributions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "investment_contributions_amount_check" CHECK ("amount_cents" > 0)
);

-- CreateIndex
CREATE INDEX "rating_questions_household_id_owner_user_id_asset_class_idx" ON "rating_questions"("household_id", "owner_user_id", "asset_class");

-- CreateIndex
CREATE UNIQUE INDEX "rating_answers_question_id_position_id_key" ON "rating_answers"("question_id", "position_id");

-- CreateIndex
CREATE INDEX "rating_answers_position_id_idx" ON "rating_answers"("position_id");

-- CreateIndex
CREATE INDEX "investment_contributions_household_id_owner_user_id_date_idx" ON "investment_contributions"("household_id", "owner_user_id", "date");

-- AddForeignKey
ALTER TABLE "rating_questions" ADD CONSTRAINT "rating_questions_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_questions" ADD CONSTRAINT "rating_questions_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_answers" ADD CONSTRAINT "rating_answers_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "rating_questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_answers" ADD CONSTRAINT "rating_answers_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "investment_positions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investment_contributions" ADD CONSTRAINT "investment_contributions_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investment_contributions" ADD CONSTRAINT "investment_contributions_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
