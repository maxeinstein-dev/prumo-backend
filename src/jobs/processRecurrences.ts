/**
 * REGRA DE NEGÓCIO CRÍTICA:
 * Este script é executado EXCLUSIVAMENTE pelo Cron Job nativo do Railway.
 * NÃO inicia servidor HTTP - apenas processa recorrências e encerra.
 * 
 * Fluxo:
 * 1. Busca recorrências ativas com nextRunAt <= hoje (usando índice otimizado)
 * 2. Para cada recorrência:
 *    - Garante idempotência (não cria duplicações)
 *    - Cria UMA transação correspondente ao período atual
 *    - Se cartão: cria confirmada (paid: true) e consome limite
 *    - Se conta: cria pendente (paid: false) para revisão
 *    - Atualiza lastRunDate e nextRunAt
 *    - Se endDate < nextRunAt (terminou antes desta ocorrência): não cria, desativa e conta como pulada
 *    - Se nextRunAt > endDate depois de criar: marca como inativa
 * 3. Loga recurrence_id + data processada
 * 4. Encerra processo
 */

// Load environment variables from .env file
import 'dotenv/config';

// Import env to validate environment variables (required for prisma)
// This will validate DATABASE_URL and other required variables
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { AccountType } from '../shared/enums/index.js';
import { AppError } from '../shared/errors/index.js';
import { anchorDayOf, dayString } from '../modules/recurring-transactions/recurring-dates.js';
import { calculateNextRunDate, executeRecurringTransaction, occurrenceDateFor } from '../modules/recurring-transactions/recurring-transactions.service.js';
import { utcToday } from '../modules/transactions/transactions.service.js';
import { syncSalaryRecurrenceOf } from '../modules/payroll/payroll.salary-recurrence.js';
import { saoPauloTodayDate } from '../shared/utils/sao-paulo-today.js';

/** Raised after the loop when some recurrences failed; carries only their ids (never names or amounts). */
export class RecurrenceRunError extends Error {
  constructor(public readonly failedIds: string[]) {
    super(`${failedIds.length} recurrence(s) failed to process: ${failedIds.join(', ')}`);
    this.name = 'RecurrenceRunError';
  }
}

/**
 * P40: once a run moved the recurrence on, the salary it holds is the net of the competence the NEXT run pays, which can
 * differ from the last one when a raise starts next month and nothing edited the employment meanwhile. Uses the same sync
 * as every edit of the employment (a recurrence linked by hand only follows while it is a plain fixed value). A failure
 * here is a warning: the occurrence is already posted and the job must go on.
 */
async function carryRaiseToSalaryRecurrence(recurringId: string, today: Date): Promise<void> {
  try {
    const employment = await prisma.employment.findFirst({ where: { recurringTransactionId: recurringId }, select: { id: true } });
    if (!employment) return;
    await prisma.$transaction((tx) => syncSalaryRecurrenceOf(tx, employment.id, { today: dayString(today), amount: true }));
  } catch (error) {
    console.warn(`[CronJob] ⚠️  Could not update the salary amount of recurring ${recurringId}:`, error instanceof Error ? error.message : 'Unknown error');
  }
}

/**
 * Process all due recurring transactions
 */
export async function processDueRecurringTransactions() {
  const today = saoPauloTodayDate(); // the Sao Paulo day (the same "today" the rest of the API uses), as a UTC-midnight date

  console.log(`[CronJob] Starting processing at ${today.toISOString().split('T')[0]}`);

  try {
    // REGRA DE NEGÓCIO: Buscar APENAS recorrências com nextRunAt <= hoje
    // Usa índice otimizado em nextRunAt para performance
    const dueRecurring = await prisma.recurringTransaction.findMany({
      where: {
        isActive: true,
        nextRunAt: {
          lte: today, // nextRunAt is today or in the past
        },
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
      },
      orderBy: { nextRunAt: 'asc' },
    });

    if (dueRecurring.length === 0) {
      console.log(`[CronJob] No recurring transactions due on ${today.toISOString().split('T')[0]}`);
      return;
    }

    console.log(`[CronJob] Found ${dueRecurring.length} recurring transaction(s) due today`);

    let processedCount = 0;
    let skippedCount = 0;
    const errors: Array<{ recurringId: string; error: string }> = [];

    for (const recurring of dueRecurring) {
      try {
        // REGRA DE NEGÓCIO: a recorrência terminou antes desta ocorrência (endDate definida depois da última execução).
        // Nada é criado depois do fim: desativa e segue.
        if (recurring.endDate && dayString(recurring.endDate) < dayString(recurring.nextRunAt)) {
          await prisma.recurringTransaction.update({ where: { id: recurring.id }, data: { isActive: false } });
          skippedCount++;
          console.log(`[CronJob] ⏭️  Skipping recurring ${recurring.id} - it ended before its next occurrence; deactivated`);
          continue;
        }
        const occurrenceDate = occurrenceDateFor(recurring.frequency, recurring.nextRunAt, today);
        // REGRA DE NEGÓCIO: Idempotência - verificar se transação já existe
        const existingTransaction = await prisma.transaction.findFirst({
          where: {
            householdId: recurring.householdId,
            recurringTransactionId: recurring.id,
            date: occurrenceDate,
          },
        });

        if (existingTransaction) {
          // Transaction already exists - skip (idempotent behavior)
          console.log(
            `[CronJob] ⏭️  Skipping recurring ${recurring.id} - transaction already exists for ${today.toISOString().split('T')[0]}`
          );
          skippedCount++;
          
          // Still update nextRunAt and lastRunDate to prevent reprocessing
          const nextRunAt = calculateNextRunDate(occurrenceDate, recurring.frequency, anchorDayOf(recurring.startDate));
          const shouldDeactivate = recurring.endDate && nextRunAt > new Date(recurring.endDate);
          
          await prisma.recurringTransaction.update({
            where: { id: recurring.id },
            data: { 
              nextRunAt,
              lastRunDate: occurrenceDate,
              ...(shouldDeactivate && { isActive: false }),
            },
          });
          await carryRaiseToSalaryRecurrence(recurring.id, today);
          continue;
        }

        // Check if today is within the recurring period
        const startDate = utcToday(new Date(recurring.startDate));
        
        if (today < startDate) {
          // Not yet in the period - skip
          console.log(
            `[CronJob] ⏭️  Skipping recurring ${recurring.id} - startDate is ${startDate.toISOString().split('T')[0]}`
          );
          skippedCount++;
          continue;
        }

        // P44 L4: the default payer was deactivated after joining the recurrence: nothing is generated and the reason is logged
        // (the recurrence stays where it is, so it resumes when the person is reactivated or the payer is changed)
        if (recurring.paidByPersonId) {
          const payer = await prisma.person.findFirst({ where: { id: recurring.paidByPersonId, householdId: recurring.householdId }, select: { isActive: true } });
          if (!payer?.isActive) {
            skippedCount++;
            console.log(`[CronJob] ⏭️  Skipping recurring ${recurring.id} - its default payer is inactive`);
            continue;
          }
        }

        // REGRA DE NEGÓCIO: Criar transação baseada no tipo de conta
        // Cartão de crédito: paid: true (consome limite imediatamente)
        // Conta bancária: paid: false (pendente para revisão)
        const isCreditCard = recurring.account.type === AccountType.CREDIT;
        const shouldCreateAsPaid = isCreditCard;

        // Execute recurring transaction (creates transaction, updates balance if paid, and updates nextRunAt/lastRunDate)
        let result: Awaited<ReturnType<typeof executeRecurringTransaction>>;
        try {
          result = await executeRecurringTransaction(recurring.id, recurring.householdId, {
            date: occurrenceDate,
            paid: shouldCreateAsPaid,
            // Under the lock the recurrence must still stand where this run read it (skipped or paid meanwhile: 409)
            expectedNextRunAt: recurring.nextRunAt,
          });
        } catch (error) {
          if (error instanceof AppError && error.statusCode === 409) {
            skippedCount++;
            console.log(`[CronJob] ⏭️  Skipping recurring ${recurring.id} - it was skipped or paid while this run was reading it`);
            continue;
          }
          throw error;
        }

        // Check if nextRunAt exceeds endDate
        const nextRunAt = result.nextRunAt;
        const shouldDeactivate = recurring.endDate && nextRunAt > new Date(recurring.endDate);

        // Deactivate if needed (lastRunDate and nextRunAt already updated by executeRecurringTransaction)
        if (shouldDeactivate) {
          await prisma.recurringTransaction.update({
            where: { id: recurring.id },
            data: { isActive: false },
          });
        }

        await carryRaiseToSalaryRecurrence(recurring.id, today);

        if (result.skipped) {
          // The month already holds an occurrence of this recurrence (idempotency guard): nothing was created.
          skippedCount++;
          console.log(`[CronJob] ⏭️  Skipping recurring ${recurring.id} - the month already has its occurrence`);
          continue;
        }

        processedCount++;
        console.log(
          `[CronJob] ✅ Processed recurring ${recurring.id} (${recurring.description || 'N/A'}) - ` +
          `Account: ${recurring.account.name} (${recurring.account.type}) - ` +
          `Date: ${today.toISOString().split('T')[0]} - ` +
          `Paid: ${shouldCreateAsPaid} - ` +
          `Next: ${nextRunAt.toISOString().split('T')[0]}`
        );
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        errors.push({ recurringId: recurring.id, error: errorMessage });
        console.error(
          `[CronJob] ❌ Error processing recurring ${recurring.id}:`,
          errorMessage
        );
      }
    }

    // Log summary
    console.log(
      `[CronJob] Processing finished. Processed: ${processedCount}, Skipped: ${skippedCount}`
    );
    if (errors.length > 0) {
      console.error('[CronJob] Errors:', errors);
      // The others were all processed above; fail the run so the workflow opens an issue.
      throw new RecurrenceRunError(errors.map((e) => e.recurringId));
    }
  } catch (error) {
    if (error instanceof RecurrenceRunError) throw error;
    console.error('[CronJob] Fatal error processing recurring transactions:', error);
    throw error; // Re-throw to exit with error code
  }
}

/**
 * Main entry point for Railway Cron Job
 * This script should be executed directly: node dist/jobs/processRecurrences.js
 */
async function main() {
  try {
    console.log('[CronJob] Connecting to database...');
    // Database connection is handled by prisma client
    
    await processDueRecurringTransactions();
    
    console.log('[CronJob] ✅ Processing completed successfully');
  } catch (error) {
    console.error('[CronJob] ❌ Fatal error:', error);
    process.exit(1);
  } finally {
    // Close database connection
    await prisma.$disconnect();
    console.log('[CronJob] Database connection closed');
    process.exit(0);
  }
}

// Execute if run directly (check if this is the main module)
// In ES modules, import.meta.url contains the file URL
// We check if this file is being executed directly (not imported)
const isMainModule = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMainModule || process.argv[1]?.includes('processRecurrences')) {
  main();
}

// Export main function to be called when imported (for Railway cron service)
export { main as runCronJob };

