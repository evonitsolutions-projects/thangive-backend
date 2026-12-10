/*
 * RM incentive (approved 2026-12-08, slab rule 2026-12-10). Independent of the RM's target.
 *
 *   slabRevenue = floor(achievedRevenue / 10,00,000) * 10,00,000      (always rounded DOWN to a completed Rs 10 Lakh slab)
 *   incentive   = max(0, (slabRevenue - 50,00,000) * 0.00855 - 7,350)
 *
 * The slab applies to the incentive amount only: achieved revenue, target, percentage, remaining amount,
 * ranking and order eligibility are never rounded. Same rate, same deduction, no upper limit.
 *
 * Computed in integer paise with BigInt so no floating point error creeps in:
 *   slab (paise)      = floor(revenue paise / 100,000,000) * 100,000,000   (Rs 10 Lakh = 100,000,000 paise)
 *   excess (paise)    = slab paise - 5,00,00,000 paise
 *   incentive (paise) = round(excess * 855 / 100000) - 7,35,000   (0.00855 = 855 / 100000)
 * The result is rounded half up to the paisa and never negative. The first slab that pays is Rs 60 Lakh (Rs 1,200).
 *
 * The frontend has an estimate-only copy (thangive-frontend/src/utils/incentive.js) for the calculator;
 * the two must stay in step. This file is the authoritative one.
 */

export const INCENTIVE_FORMULA = Object.freeze({
    threshold: 5000000, // Rs 50 Lakh
    rate: 0.00855,
    deduction: 7350,
    slab: 1000000, // Rs 10 Lakh
});

const THRESHOLD_PAISE = 500000000n;
const RATE_NUM = 855n;
const RATE_DEN = 100000n;
const DEDUCTION_PAISE = 735000n;
const SLAB_PAISE = 100000000n; // Rs 10 Lakh

/** Rupees (number or numeric string) -> integer paise as BigInt. Non-numbers and negatives give 0n. */
export function toPaise(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return 0n;
    return BigInt(Math.round(n * 100));
}

const paiseToRupees = (p) => Number(p) / 100;

/** The completed Rs 10 Lakh slab (rupees) an achieved revenue falls in: rounded down, never up. */
export function incentiveSlabRevenue(revenue) {
    return paiseToRupees((toPaise(revenue) / SLAB_PAISE) * SLAB_PAISE);
}

/** Incentive in rupees (2 decimals at most) for an achieved revenue in rupees, using the completed slab. */
export function incentiveFromRevenue(revenue) {
    const slab = (toPaise(revenue) / SLAB_PAISE) * SLAB_PAISE; // BigInt division floors (value is >= 0)
    const excess = slab - THRESHOLD_PAISE;
    if (excess <= 0n) return 0;
    const gross = (excess * RATE_NUM + RATE_DEN / 2n) / RATE_DEN; // half up, excess > 0
    const net = gross - DEDUCTION_PAISE;
    return net > 0n ? paiseToRupees(net) : 0;
}

/** Achievement percentage with one decimal, the rule the Contest always used. */
export function targetPercentage(achieved, target) {
    const t = Number(target);
    if (!Number.isFinite(t) || t <= 0) return 0;
    return Math.round((Number(achieved || 0) / t) * 1000) / 10;
}

/** Amount still needed to reach the target (never below 0), computed in paise. */
export function remainingToTarget(achieved, target) {
    const r = toPaise(target) - toPaise(achieved);
    return r > 0n ? paiseToRupees(r) : 0;
}

export default { INCENTIVE_FORMULA, toPaise, incentiveSlabRevenue, incentiveFromRevenue, targetPercentage, remainingToTarget };
