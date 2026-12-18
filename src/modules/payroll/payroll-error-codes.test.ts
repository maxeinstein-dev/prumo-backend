import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 16: every refusal of the Income screen (the job, the payslip items, vacations, 13th, FGTS, the salary
 * simulator and the salary recurrence) carries its own code, with the same English sentence and the same status as
 * before. The races of `conflictOnUnique` carry a code too. No database: the prisma calls are mocks. Invented data only.
 */
const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    person: { findFirst: vi.fn() },
    employment: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), create: vi.fn(), update: vi.fn() },
    employmentItem: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    employmentSalary: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    employmentVacation: { findFirst: vi.fn(), update: vi.fn() },
    employmentFgtsMode: { findFirst: vi.fn(), update: vi.fn() },
    employmentFgtsBalance: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    employmentFgtsWithdrawal: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    employmentItemValue: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    account: { findFirst: vi.fn() },
    recurringTransaction: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  };
  d.$transaction = vi.fn(async (fn: (t: unknown) => unknown) => fn(d));
  return d;
});
const income = vi.hoisted(() => ({ isIncomeCategory: vi.fn() }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../recurring-transactions/recurring-forecast.js', () => income);
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(async () => ({ userId: 'user-teste' })),
}));

const service = await import('./payroll.service.js');
const { createSalaryRecurrence, SimilarSalaryRecurrenceError } = await import('./payroll.salary-recurrence.js');
const { createEmploymentSchema } = await import('./payroll.schema.js');
const { payrollRoutes } = await import('./payroll.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EMP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SUB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PERSON = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const utc = (d: string) => new Date(`${d}T00:00:00.000Z`);

const employmentRow = (over: Record<string, unknown> = {}) => ({
  id: EMP, householdId: HH, personId: null, regime: 'CLT', employer: 'Empresa Teste', admissionDate: utc('2025-01-10'),
  endDate: null, dependents: 0, payDay: 5, accountId: null, recurringTransactionId: null, salaryRecurrenceOwned: false,
  bracketMethod: 'DEDUCTION', rounding: 'TRUNCATE', thirteenthFirstMonth: 6, thirteenthFirstDay: 30,
  thirteenthSecondMonth: 12, thirteenthSecondDay: 20, holidayUf: null, holidayCity: null, optionalHolidaysOff: false,
  isActive: true, createdAt: utc('2025-01-10'), updatedAt: utc('2025-01-10'), salaries: [], items: [], vacations: [],
  fgtsBalances: [], fgtsWithdrawals: [], fgtsModes: [], ...over,
});
const itemRow = (over: Record<string, unknown> = {}) => ({
  id: SUB, employmentId: EMP, name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false,
  calcMode: 'PER_BUSINESS_DAY', marginDays: 0, payDay: 25, referenceMonthOffset: 0, accountId: null, isAvailableCash: true,
  recurringTransactionId: null, ...over,
});
const createInput = (over: Record<string, unknown> = {}) =>
  createEmploymentSchema.parse({ householdId: HH, personId: PERSON, employer: 'Empresa Teste', admissionDate: '2025-01-10', ...over });

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(db));
  db.person.findFirst.mockResolvedValue({ id: 'p1' });
  db.employment.findFirst.mockResolvedValue(employmentRow());
  db.employment.findMany.mockResolvedValue([]);
  db.employmentItem.findFirst.mockResolvedValue(null);
  db.employmentItem.findMany.mockResolvedValue([]);
  db.account.findFirst.mockResolvedValue({ type: 'CHECKING' });
  db.recurringTransaction.findFirst.mockResolvedValue({ categoryName: 'SALARY' });
  db.recurringTransaction.findMany.mockResolvedValue([]);
  income.isIncomeCategory.mockResolvedValue(true);
});

async function refusal(run: () => unknown): Promise<any> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

const p2002 = () => Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' }));
const p2003 = () => Promise.reject(Object.assign(new Error('fk'), { code: 'P2003' }));

type Case = [name: string, run: () => unknown, code: string, status: number, message: string, params?: Record<string, unknown>];

const cases: Case[] = [
  ['account of the salary is a credit card', () => {
    db.account.findFirst.mockResolvedValue({ type: 'CREDIT' });
    return service.createEmployment(createInput({ accountId: ACC }));
  }, 'PAYROLL_ACCOUNT_IS_CARD', 400, 'The account that receives the salary cannot be a credit card'],
  ['linked recurrence is not an income', () => {
    income.isIncomeCategory.mockResolvedValue(false);
    return service.createEmployment(createInput({ recurringTransactionId: REC }));
  }, 'PAYROLL_RECURRENCE_NOT_INCOME', 400, 'The linked recurrence must be an income recurrence'],
  ['recurrence of the salary already feeds a benefit', () => {
    db.employmentItem.findFirst.mockResolvedValue({ id: SUB });
    return service.createEmployment(createInput({ recurringTransactionId: REC }));
  }, 'PAYROLL_RECURRENCE_IN_USE', 409, 'That recurrence already feeds a benefit'],
  ['uf that is not two letters (a call that skips the schema)', () =>
    service.createEmployment({ ...createInput(), uf: 'XYZ' }), 'PAYROLL_UF_INVALID', 400, 'uf must be two letters'],
  ['city without a uf (a call that skips the schema)', () =>
    service.createEmployment({ ...createInput(), city: 'Cidade Teste' }), 'PAYROLL_CITY_NEEDS_UF', 400, 'The city needs a uf'],
  ['end before the admission', () =>
    service.createEmployment(createInput({ endDate: '2024-12-31' })), 'PAYROLL_END_BEFORE_ADMISSION', 400, 'endDate cannot be before the admission'],
  ['first 13th installment after the second', () =>
    service.createEmployment(createInput({ thirteenthFirstMonth: 12, thirteenthFirstDay: 30, thirteenthSecondMonth: 11, thirteenthSecondDay: 20 })),
  'PAYROLL_THIRTEENTH_ORDER', 400, 'The first 13th installment cannot come after the second'],
  ['create the salary recurrence and link one at once', () =>
    service.createEmployment(createInput({ createSalaryRecurrence: true, recurringTransactionId: REC, accountId: ACC, grossSalary: 4321 })),
  'PAYROLL_RECURRENCE_CREATE_OR_LINK', 400, 'Either create the salary recurrence or link an existing one, not both'],
  ['create the salary recurrence without the account', () =>
    service.createEmployment(createInput({ createSalaryRecurrence: true, grossSalary: 4321 })),
  'PAYROLL_RECURRENCE_NEEDS_ACCOUNT', 400, 'Inform the account that receives the salary to create its recurrence'],
  ['create the salary recurrence without the gross salary', () =>
    service.createEmployment(createInput({ createSalaryRecurrence: true, accountId: ACC })),
  'PAYROLL_RECURRENCE_NEEDS_GROSS', 400, 'Inform the gross salary to create the salary recurrence'],
  ['edit: create the salary recurrence of a job that has one', () => {
    db.employment.findFirst.mockResolvedValue(employmentRow({ recurringTransactionId: REC }));
    return service.updateEmployment(HH, EMP, { createSalaryRecurrence: true });
  }, 'PAYROLL_SALARY_RECURRENCE_EXISTS', 409, 'The employment already has a salary recurrence'],
  ['edit: create the salary recurrence without the account', () =>
    service.updateEmployment(HH, EMP, { createSalaryRecurrence: true }),
  'PAYROLL_RECURRENCE_NEEDS_ACCOUNT', 400, 'Inform the account that receives the salary to create its recurrence'],
  ['create: the recurrence linked to the salary is taken meanwhile (race)', () => {
    db.employment.create.mockImplementation(p2002);
    return service.createEmployment(createInput());
  }, 'PAYROLL_RECURRENCE_IN_USE', 409, 'That recurrence already feeds another employment'],
  ['create: the account or the recurrence is deleted meanwhile (race)', () => {
    db.employment.create.mockImplementation(p2003);
    return service.createEmployment(createInput());
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The account or recurrence was removed meanwhile'],
  ['edit: the recurrence linked to the salary is taken meanwhile (race)', () => {
    db.employment.update.mockImplementation(p2002);
    return service.updateEmployment(HH, EMP, { employer: 'Outra Empresa' });
  }, 'PAYROLL_RECURRENCE_IN_USE', 409, 'That recurrence already feeds another employment'],
  ['salary recurrence (inside the transaction): the job already has one', () =>
    createSalaryRecurrence(db as never, employmentRow({ recurringTransactionId: REC }) as never, { accountId: ACC, today: '2026-03-10', locale: 'pt-BR', ignoreSimilar: false }),
  'PAYROLL_SALARY_RECURRENCE_EXISTS', 409, 'The employment already has a salary recurrence'],
  ['salary recurrence (inside the transaction): no account', () =>
    createSalaryRecurrence(db as never, employmentRow() as never, { accountId: null, today: '2026-03-10', locale: 'pt-BR', ignoreSimilar: false }),
  'PAYROLL_RECURRENCE_NEEDS_ACCOUNT', 400, 'Inform the account that receives the salary to create its recurrence'],
  ['salary recurrence (inside the transaction): no salary to take the net from', () =>
    createSalaryRecurrence(db as never, employmentRow() as never, { accountId: ACC, today: '2026-03-10', locale: 'pt-BR', ignoreSimilar: false }),
  'PAYROLL_RECURRENCE_NEEDS_GROSS', 400, 'Inform the gross salary to create the salary recurrence'],
  ['salary: another one starts that day (race)', () => {
    db.employmentSalary.create.mockImplementation(p2002);
    return service.salaries.create(HH, EMP, { amount: 4321, startDate: '2026-03-01' });
  }, 'PAYROLL_DATE_TAKEN', 409, 'There is already a salary starting that day'],
  ['salary: the job is deleted meanwhile (race)', () => {
    db.employmentSalary.create.mockImplementation(p2003);
    return service.salaries.create(HH, EMP, { amount: 4321, startDate: '2026-03-01' });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The employment was removed meanwhile'],
  ['salary edit: another one starts that day (race)', () => {
    db.employmentSalary.findFirst.mockResolvedValue({ id: SUB });
    db.employmentSalary.update.mockImplementation(p2002);
    return service.salaries.update(HH, EMP, SUB, { startDate: '2026-03-01' });
  }, 'PAYROLL_DATE_TAKEN', 409, 'There is already a salary starting that day'],
  ['FGTS balance: another one for that date', () => {
    db.employmentFgtsBalance.create.mockImplementation(p2002);
    return service.fgtsBalances.create(HH, EMP, { amount: 1234.5, asOfDate: '2026-03-01' });
  }, 'PAYROLL_DATE_TAKEN', 409, 'There is already a balance informed for that date'],
  ['FGTS withdrawal: the job is deleted meanwhile', () => {
    db.employmentFgtsWithdrawal.create.mockImplementation(p2003);
    return service.fgtsWithdrawals.create(HH, EMP, { amount: 1234.5, date: '2026-03-01', kind: 'OTHER' });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The employment was removed meanwhile'],
  ['FGTS withdrawal edit: a write that loses a race', () => {
    db.employmentFgtsWithdrawal.findFirst.mockResolvedValue({ id: SUB });
    db.employmentFgtsWithdrawal.update.mockImplementation(p2003);
    return service.fgtsWithdrawals.update(HH, EMP, SUB, { amount: 1234.5 });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'Conflict'],
  ['FGTS mode: birthday without the month', () => {
    db.employmentFgtsMode.findFirst.mockResolvedValue({ id: SUB, mode: 'TERMINATION', birthdayMonth: null });
    return service.fgtsModes.update(HH, EMP, SUB, { mode: 'BIRTHDAY' });
  }, 'PAYROLL_FGTS_BIRTHDAY_MONTH', 400, 'The birthday mode needs birthdayMonth'],
  ['FGTS mode: termination with a birthday month', () => {
    db.employmentFgtsMode.findFirst.mockResolvedValue({ id: SUB, mode: 'BIRTHDAY', birthdayMonth: 4 });
    return service.fgtsModes.update(HH, EMP, SUB, { mode: 'TERMINATION', birthdayMonth: 4 });
  }, 'PAYROLL_FGTS_TERMINATION_EXTRAS', 400, 'The termination mode has no birthday month or expected amount'],
  ['FGTS mode: another one starts that day', () => {
    db.employmentFgtsMode.findFirst.mockResolvedValue({ id: SUB, mode: 'TERMINATION', birthdayMonth: null });
    db.employmentFgtsMode.update.mockImplementation(p2002);
    return service.fgtsModes.update(HH, EMP, SUB, { startDate: '2026-03-01' });
  }, 'PAYROLL_DATE_TAKEN', 409, 'There is already a mode starting that day'],
  ['vacation: both the start date and the month', () => {
    db.employmentVacation.findFirst.mockResolvedValue({ id: SUB, startDate: null, month: '2026-07', days: 20, sellDays: 0 });
    return service.vacations.update(HH, EMP, SUB, { startDate: '2026-07-06', month: '2026-07' });
  }, 'PAYROLL_VACATION_CHOOSE_ONE', 400, 'Inform the start date or only the month, not both'],
  ['vacation: days plus sold days over 30', () => {
    db.employmentVacation.findFirst.mockResolvedValue({ id: SUB, startDate: null, month: '2026-07', days: 20, sellDays: 0 });
    return service.vacations.update(HH, EMP, SUB, { days: 25, sellDays: 10 });
  }, 'PAYROLL_VACATION_OVER_30_DAYS', 400, 'days plus sold days cannot exceed 30', { max: 30 }],
  ['item paid monthly with a field of the per-day item', () =>
    service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'FIXED_MONTHLY', payDay: 10, marginDays: 2 }),
  'PAYROLL_CALC_ONLY_PER_DAY', 400, 'marginDays, payDay only apply to an item paid per business day', { fields: 'marginDays, payDay' }],
  ['item paid per day that is a deduction', () =>
    service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'DEDUCTION', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'PER_BUSINESS_DAY', payDay: 10 }),
  'PAYROLL_PER_DAY_MUST_BE_EARNING', 400, 'An item paid per business day must be an earning'],
  ['item paid per day inside a base', () =>
    service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: true, inIrrfBase: false, inFgtsBase: false, calcMode: 'PER_BUSINESS_DAY', payDay: 10 }),
  'PAYROLL_PER_DAY_OUTSIDE_BASES', 400, 'An item paid per business day stays outside the INSS, IRRF and FGTS bases'],
  ['item paid per day without the pay day (an edit that clears it)', () => {
    db.employmentItem.findFirst.mockResolvedValue(itemRow());
    return service.items.update(HH, EMP, SUB, { payDay: null });
  }, 'PAYROLL_PAY_DAY_REQUIRED', 400, 'payDay is required for an item paid per business day'],
  ['benefit that is not available money feeding a recurrence', () =>
    service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'PER_BUSINESS_DAY', payDay: 10, isAvailableCash: false, recurringTransactionId: REC }),
  'PAYROLL_RECURRENCE_NOT_CASH', 400, 'A benefit that is not available money cannot feed a recurrence'],
  ['benefit feeding the recurrence of a salary', () => {
    db.employment.findFirst.mockImplementation(async (args: { where: { recurringTransactionId?: string } }) =>
      (args.where.recurringTransactionId ? { id: 'outro-trabalho' } : employmentRow()));
    return service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'PER_BUSINESS_DAY', payDay: 10, recurringTransactionId: REC });
  }, 'PAYROLL_RECURRENCE_IN_USE', 409, 'That recurrence already feeds an employment'],
  ['benefit: the recurrence is taken by another benefit meanwhile (race)', () => {
    db.employmentItem.create.mockImplementation(p2002);
    return service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'FIXED_MONTHLY' });
  }, 'PAYROLL_RECURRENCE_IN_USE', 409, 'That recurrence already feeds another benefit'],
  ['benefit: the job, the account or the recurrence is deleted meanwhile (race)', () => {
    db.employmentItem.create.mockImplementation(p2003);
    return service.items.create(HH, EMP, { name: 'Vale Teste', kind: 'EARNING', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'FIXED_MONTHLY' });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The employment, account or recurrence was removed meanwhile'],
  ['benefit edit: the account or the recurrence is deleted meanwhile (race)', () => {
    db.employmentItem.findFirst.mockResolvedValue(itemRow({ calcMode: 'FIXED_MONTHLY' }));
    db.employmentItem.update.mockImplementation(p2003);
    return service.items.update(HH, EMP, SUB, { name: 'Outro Vale' });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The account or recurrence was removed meanwhile'],
  ['value of an item: another one starts that day (race)', () => {
    db.employmentItem.findFirst.mockResolvedValue(itemRow());
    db.employmentItemValue.create.mockImplementation(p2002);
    return service.itemValues.create(HH, EMP, SUB, { amount: 12.34, startDate: '2026-03-01' });
  }, 'PAYROLL_DATE_TAKEN', 409, 'There is already a value starting that day'],
  ['value of an item: the item is deleted meanwhile (race)', () => {
    db.employmentItem.findFirst.mockResolvedValue(itemRow());
    db.employmentItemValue.create.mockImplementation(p2003);
    return service.itemValues.create(HH, EMP, SUB, { amount: 12.34, startDate: '2026-03-01' });
  }, 'PAYROLL_REMOVED_MEANWHILE', 409, 'The item was removed meanwhile'],
  ['simulator: a net no gross reaches', () =>
    service.simulateGross({ targetNet: 999_000_000, dependents: 0, items: [], bracketMethod: 'DEDUCTION', rounding: 'TRUNCATE' }),
  'PAYROLL_SIMULATION_OUT_OF_REACH', 400, 'That net is out of reach'],
  ['forecast of one job with the period upside down', () =>
    service.getEmploymentEvents(HH, EMP, { from: '2026-05-01', to: '2026-04-01' }, '2026-03-10'),
  'PAYROLL_EVENTS_RANGE_INVALID', 400, 'from must not be after to'],
  ['forecast of a job that is not CLT', () => {
    db.employment.findFirst.mockResolvedValue(employmentRow({ regime: 'PJ' }));
    return service.getEmploymentEvents(HH, EMP, {}, '2026-03-10');
  }, 'PAYROLL_FORECAST_ONLY_CLT', 400, 'Only CLT employments have a payroll forecast'],
];

describe('payroll refusals carry their own code (P49 ticket 16)', () => {
  it.each(cases)('%s', async (_name, run, code, status, message, params) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    expect(error.params).toEqual(params);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
    const declared = (ERROR_CODES[code as keyof typeof ERROR_CODES] as { params?: readonly string[] } | undefined)?.params ?? [];
    expect([...declared].sort()).toEqual(Object.keys(params ?? {}).sort());
  });
});

describe('through the route: the whole answer', () => {
  async function app() {
    const server = Fastify({ logger: false });
    server.setErrorHandler(errorHandler);
    await server.register(payrollRoutes, { prefix: '/payroll' });
    await server.ready();
    return server;
  }

  it('vacation with days plus sold days over 30: 400 PAYROLL_VACATION_OVER_30_DAYS with the limit in params', async () => {
    db.employmentVacation.findFirst.mockResolvedValue({ id: SUB, startDate: null, month: '2026-07', days: 20, sellDays: 0 });
    const server = await app();
    const res = await server.inject({ method: 'PATCH', url: `/payroll/employments/${EMP}/vacations/${SUB}?householdId=${HH}`, payload: { days: 25, sellDays: 10 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      success: false,
      error: { code: 'PAYROLL_VACATION_OVER_30_DAYS', message: 'days plus sold days cannot exceed 30', params: { max: 30 } },
    });
    await server.close();
  });

  it('a similar salary recurrence: 409 with the candidate in params, and in details as before (an old app reads details.id[0])', async () => {
    db.employment.create.mockResolvedValue(employmentRow({ accountId: ACC, salaries: [{ id: 's1', amount: dec(4321), startDate: utc('2025-01-10') }] }));
    db.recurringTransaction.findMany.mockResolvedValue([{ id: REC, description: 'Salário Empresa Teste', amount: dec(3210.5), categoryName: 'SALARY' }]);
    const server = await app();
    const res = await server.inject({
      method: 'POST',
      url: '/payroll/employments',
      payload: { householdId: HH, personId: PERSON, employer: 'Empresa Teste', admissionDate: '2025-01-10', accountId: ACC, grossSalary: 4321, createSalaryRecurrence: true },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      success: false,
      error: {
        code: 'SIMILAR_SALARY_RECURRENCE',
        message: 'A similar salary recurrence already exists',
        details: { id: [REC], description: ['Salário Empresa Teste'], amount: ['3210.5'] },
        params: { id: REC, description: 'Salário Empresa Teste', amount: 3210.5 },
      },
    });
    await server.close();
  });

  it('the candidate without a description sends an empty one in both', () => {
    const error = new SimilarSalaryRecurrenceError({ id: REC, description: null, amount: 1500 });
    expect(error.params).toEqual({ id: REC, description: '', amount: 1500 });
    expect(error.details).toEqual({ id: [REC], description: [''], amount: ['1500'] });
    expect(ERROR_CODES.SIMILAR_SALARY_RECURRENCE).toEqual({ status: 409, params: ['id', 'description', 'amount'] });
  });
});
