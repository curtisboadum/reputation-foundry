/** Abramowitz & Stegun 7.1.26 approximation of erf, max error 1.5e-7. */
export function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return sign * y;
}

export function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

export type Interval = { rate: number; low: number; high: number; total: number };

export function wilson(successes: number, total: number, z = 1.96): Interval {
  if (total <= 0) return { rate: 0, low: 0, high: 0, total: 0 };
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return {
    rate: Number(p.toFixed(4)),
    low: Number(Math.max(0, (centre - margin) / denominator).toFixed(4)),
    high: Number(Math.min(1, (centre + margin) / denominator).toFixed(4)),
    total,
  };
}

export type ProportionTest = {
  treatedRate: number;
  controlRate: number;
  lift: number;
  relativeLift: number;
  z: number;
  pValue: number;
  significant: boolean;
  treatedTotal: number;
  controlTotal: number;
};

export function twoProportionTest(
  treatedSuccess: number,
  treatedTotal: number,
  controlSuccess: number,
  controlTotal: number,
): ProportionTest {
  const p1 = treatedTotal > 0 ? treatedSuccess / treatedTotal : 0;
  const p2 = controlTotal > 0 ? controlSuccess / controlTotal : 0;
  const pooled = treatedTotal + controlTotal > 0 ? (treatedSuccess + controlSuccess) / (treatedTotal + controlTotal) : 0;
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / Math.max(1, treatedTotal) + 1 / Math.max(1, controlTotal)));
  const z = se === 0 ? 0 : (p1 - p2) / se;
  const pValue = 2 * (1 - normalCdf(Math.abs(z)));
  return {
    treatedRate: Number(p1.toFixed(4)),
    controlRate: Number(p2.toFixed(4)),
    lift: Number((p1 - p2).toFixed(4)),
    relativeLift: p2 > 0 ? Number(((p1 - p2) / p2).toFixed(4)) : 0,
    z: Number(z.toFixed(3)),
    pValue: Number(pValue.toFixed(4)),
    significant: pValue < 0.05 && treatedTotal >= 30 && controlTotal >= 30,
    treatedTotal,
    controlTotal,
  };
}

export function sampleSizeForLift(baseline: number, absoluteLift: number, power = 0.8, alpha = 0.05): number {
  if (baseline <= 0 || absoluteLift <= 0) return Number.POSITIVE_INFINITY;
  const p2 = Math.min(0.999, baseline + absoluteLift);
  const zAlpha = 1.96;
  const zPower = power === 0.8 ? 0.8416 : 1.2816;
  const pBar = (baseline + p2) / 2;
  const numerator = (zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) + zPower * Math.sqrt(baseline * (1 - baseline) + p2 * (1 - p2))) ** 2;
  return Math.ceil(numerator / (absoluteLift * absoluteLift) / 1) * 1;
}
