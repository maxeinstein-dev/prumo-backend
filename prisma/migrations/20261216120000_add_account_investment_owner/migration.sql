-- Carteira L2b: whose portfolio an investment account is in (additive: one nullable column and its foreign key).
-- Accounts that already exist keep NULL: they are read as belonging to the owner of the household.
-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "investment_owner_user_id" UUID;

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_investment_owner_user_id_fkey" FOREIGN KEY ("investment_owner_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
