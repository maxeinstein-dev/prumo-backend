-- Ajuste de saldo: o lançamento que o "Ajustar saldo" grava para a conta ficar igual ao banco não é gasto nem receita.
-- Antes só o patrimônio o reconhecia, pelo prefixo da nota; agora a marca é uma coluna e todo leitor de gasto e receita
-- a respeita. Aditiva: uma coluna nova com padrão false; o backfill só marca linhas que já eram ajustes.

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN "is_balance_adjustment" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: os ajustes já gravados (a nota sempre começou assim em adjustBalance)
UPDATE "transactions" SET "is_balance_adjustment" = true WHERE "notes" LIKE 'Previous balance:%';
