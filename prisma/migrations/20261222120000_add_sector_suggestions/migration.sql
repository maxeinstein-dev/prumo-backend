-- Carteira L17b: sectors suggested from public data (CVM and B3), filled by the weekly job of the server.
-- Additive: one new table, nothing else changes.
-- CreateTable
CREATE TABLE "sector_suggestions" (
    "kind" VARCHAR(8) NOT NULL,
    "code" VARCHAR(12) NOT NULL,
    "sector" VARCHAR(40) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sector_suggestions_pkey" PRIMARY KEY ("kind", "code")
);
