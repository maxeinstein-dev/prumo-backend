/**
 * Graham e Gordon 07 (specs/tickets/graham-e-gordon): the physical vacancy of a FII, weighted by the area of its finished
 * properties for rent, from the informe trimestral of the CVM. Pure.
 *
 * The informe is typed by the administrator of each fund, and many do not hold together: the occupancy in the field of
 * the vacancy, two of thirty properties, an area of 0 or of millions of m². Measured on the informes of 30/09/2026, the
 * checks below leave about 60% of the funds with a number. The others have none: a wrong number is worse than no number.
 */

/** Why there is no number: a blank (or zeroed) field, only part of the properties, or numbers that contradict each other. */
export const VACANCY_MISSING = ['not_filled', 'partial_list', 'incoherent'] as const;
export type VacancyMissing = (typeof VACANCY_MISSING)[number];

export interface FiiVacancy {
  /** The end of the quarter of the informe, 'YYYY-MM-DD'. */
  quarterEnd: string;
  /** In % of the area; null with `missing`. */
  pct: number | null;
  missing: VacancyMissing | null;
  /** The almost empty properties in that number, and how many of its points come from them. */
  emptyCount: number;
  emptyPoints: number;
}

/** A finished property for rent in one quarter; fractions as the CVM files them (0.1 = 10%), blank = null. */
export interface RentedProperty {
  name: string;
  area: number | null;
  vacancy: number | null;
  revenueShare: number | null;
}

/** m²: 0, 0.01 and 1 are fillers. */
const MIN_AREA = 1;
/** m²: above the largest warehouses and malls of the country. Farm land, filed in the same list, has no vacancy to speak of. */
const MAX_AREA = 500_000;
/** The properties of the list must bring at least half of the revenue; above 110% the column holds something else. */
const MIN_REVENUE = 0.5;
const MAX_REVENUE = 1.1;
/** From this vacancy on a property is almost empty, and cannot bring this share of the revenue. */
const ALMOST_EMPTY = 0.8;
const EMPTY_MAX_REVENUE = 0.05;
/** The area of the same property from one quarter to the next. */
const AREA_JUMP = 1.5;

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const sum = (list: readonly number[]): number => list.reduce((t, x) => t + x, 0);

/** The area of each property whose name is not repeated (a building filed floor by floor repeats it). */
function areaByName(list: readonly RentedProperty[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const p of list) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return new Map(list.filter((p) => count.get(p.name) === 1 && p.area).map((p) => [p.name, p.area!]));
}

function areaJumped(list: readonly RentedProperty[], before: readonly RentedProperty[]): boolean {
  const old = areaByName(before);
  return [...areaByName(list)].some(([name, area]) => {
    const was = old.get(name);
    return was !== undefined && Math.max(area / was, was / area) >= AREA_JUMP;
  });
}

/** `before`: the properties of the quarter before, for the area. Null when the fund has no finished property for rent. */
export function vacancyOf(quarterEnd: string, list: readonly RentedProperty[], before: readonly RentedProperty[]): FiiVacancy | null {
  if (list.length === 0) return null;
  const none = (missing: VacancyMissing): FiiVacancy => ({ quarterEnd, pct: null, missing, emptyCount: 0, emptyPoints: 0 });

  if (list.some((p) => p.area === null || p.vacancy === null || p.revenueShare === null)) return none('not_filled');
  const filed = list as ReadonlyArray<{ name: string; area: number; vacancy: number; revenueShare: number }>;
  if (filed.some((p) => p.area <= MIN_AREA || p.area > MAX_AREA || p.vacancy < 0 || p.vacancy > 1)) return none('incoherent');

  const revenue = sum(filed.map((p) => p.revenueShare));
  const empty = filed.filter((p) => p.vacancy >= ALMOST_EMPTY);
  if (revenue <= 0) return none('not_filled');
  if (round4(revenue) > MAX_REVENUE || round4(sum(empty.map((p) => p.revenueShare))) >= EMPTY_MAX_REVENUE || areaJumped(filed, before)) return none('incoherent');
  if (round4(revenue) < MIN_REVENUE) return none('partial_list');

  const total = sum(filed.map((p) => p.area));
  const points = (part: typeof filed): number => round4((sum(part.map((p) => p.area * p.vacancy)) / total) * 100);
  return { quarterEnd, pct: points(filed), missing: null, emptyCount: empty.length, emptyPoints: points(empty) };
}
