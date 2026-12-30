import { CodedError } from '../../shared/errors/index.js';
import type { AnalysisType } from './analysis.js';

/**
 * Graham e Gordon, ticket 06: the range of value of a FII by the Gordon model, in the detail of the asset only. Pure.
 * It depends on premises of the user (points of risk over the Tesouro IPCA+, and growth), so it is always a range and
 * never enters the rating.
 */

export interface Premises {
  /** Points above the Tesouro IPCA+ the person asks for. */
  riskPoints: number;
  /** Growth of the income, % a year. */
  growthPct: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function validatePremises(p: Premises): Premises {
  if (!(p.riskPoints >= 0 && p.riskPoints <= 30)) throw new CodedError('GORDON_PREMISES_INVALID', 'The points of risk go from 0 to 30');
  if (!(p.growthPct >= -20 && p.growthPct <= 20)) throw new CodedError('GORDON_PREMISES_INVALID', 'The growth goes from -20 to 20');
  return { riskPoints: round2(p.riskPoints), growthPct: round2(p.growthPct) };
}

export interface GordonRange {
  requiredPct: number;
  riskPoints: number;
  growthPct: number;
  realRatePct: number;
  /** The IPCA of 12 months added to the return asked of a credit fund; null for the others. */
  ipcaPct: number | null;
  /** The value of a quota at one point more of required return, and at one point less. */
  lowCents: number;
  highCents: number;
}

/** Null when the model does not serve: no premises, no income, no rate, no type, or a growth that reaches the return. */
export function gordonRange(input: {
  type: AnalysisType | null;
  /** The income of a quota in the last 12 months, in reais. */
  incomePerQuota: number | null;
  realRatePct: number | null;
  ipca12mPct: number | null;
  premises: Premises | null;
}): GordonRange | null {
  const { type, incomePerQuota, realRatePct, premises } = input;
  if (!premises || !incomePerQuota || incomePerQuota <= 0 || realRatePct === null) return null;
  if (type !== 'FII_PROPERTY' && type !== 'FII_CREDIT') return null;
  // The income of a credit fund already follows inflation or the CDI: the return asked of it is nominal too.
  const ipcaPct = type === 'FII_CREDIT' ? input.ipca12mPct : null;
  if (type === 'FII_CREDIT' && ipcaPct === null) return null;
  const required = realRatePct + premises.riskPoints + (ipcaPct ?? 0);
  const growth = premises.growthPct;
  if (growth >= required - 1) return null;
  const valueAt = (returnPct: number): number => Math.round(((incomePerQuota * (1 + growth / 100)) / ((returnPct - growth) / 100)) * 100);
  return {
    requiredPct: round2(required),
    riskPoints: premises.riskPoints,
    growthPct: growth,
    realRatePct,
    ipcaPct: ipcaPct === null ? null : round2(ipcaPct),
    lowCents: valueAt(required + 1),
    highCents: valueAt(required - 1),
  };
}
