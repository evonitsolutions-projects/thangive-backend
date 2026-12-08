import { getData } from '../config/index.js';

/*
 * RM monthly targets (migration 029: rm_monthly_targets, rm_monthly_target_log).
 *
 * Applicable target of an RM for a month (year, month):
 *   SET      a row exists for exactly that month
 *   CARRIED  no row for the month: the latest earlier row of that RM is carried forward
 *   DEFAULT  no row for the month or before it: Rs 1 Crore
 * Carried values are never written to the table, so setting a target later never changes an
 * earlier month (an earlier month only ever looks at rows of its own month or before).
 * Only the current IST month can be written (rmTargetController).
 *
 * Without migration 029 the tables are missing: every target resolves to DEFAULT (the Contest
 * keeps working exactly as before) and the Admin routes answer with a clear error. The check is
 * cached; a missing result is checked again after a minute, so applying 029 needs no restart.
 */

export const DEFAULT_TARGET = 10000000; // Rs 1 Crore
export const MIN_TARGET = 1; // Rs 1
export const MAX_TARGET = 100000000000; // Rs 10,000 Crore
/* First month shown in the Admin target history (go-live month of the feature). Change here if needed. */
export const HISTORY_START = Object.freeze({ year: 2026, month: 12 });

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const pad = (n) => String(n).padStart(2, '0');
export const ymKey = (year, month) => Number(year) * 100 + Number(month);
export const monthLabel = (year, month) => `${MONTH_NAMES[Number(month) - 1]} ${year}`;

/** Current IST calendar month as { year, month } (month 1-12). */
export function currentIstMonth() {
    const now = new Date(Date.now() + IST_OFFSET_MS);
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
}

/** Month before / after (month 1-12). */
export function shiftMonth(year, month, delta) {
    const d = new Date(Date.UTC(Number(year), Number(month) - 1 + delta, 1));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** IST window strings of one calendar month, the format the dashboard SQL uses. */
export function monthWindow(year, month) {
    const nx = shiftMonth(year, month, 1);
    return {
        start: `${year}-${pad(month)}-01 00:00:00`,
        next: `${nx.year}-${pad(nx.month)}-01 00:00:00`,
    };
}

let tables = { exists: false, checkedAt: 0 };
const RECHECK_MS = 60 * 1000;

/** true when both tables of migration 029 exist */
export async function hasTargetTables(next) {
    if (tables.exists) return true;
    if (Date.now() - tables.checkedAt < RECHECK_MS) return false;
    const rows = await getData(
        `SELECT COUNT(*) AS c FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name IN ('rm_monthly_targets', 'rm_monthly_target_log')`,
        next
    );
    tables = { exists: Number(rows?.[0]?.c || 0) >= 2, checkedAt: Date.now() };
    return tables.exists;
}

/** test hook: forget the cached table check */
export function resetTableCache() {
    tables = { exists: false, checkedAt: 0 };
}

/**
 * Pure rule: applicable target for month `ym` from the rows of ONE RM
 * (rows: [{ target_year, target_month, target_amount }], any order).
 */
export function pickTarget(rows, year, month) {
    const want = ymKey(year, month);
    let best = null;
    for (const r of rows || []) {
        const k = ymKey(r.target_year, r.target_month);
        if (k <= want && (!best || k > best.k)) best = { k, r };
    }
    if (!best) return { target: DEFAULT_TARGET, source: 'DEFAULT', set_year: null, set_month: null };
    return {
        target: Number(best.r.target_amount),
        source: best.k === want ? 'SET' : 'CARRIED',
        set_year: Number(best.r.target_year),
        set_month: Number(best.r.target_month),
    };
}

/**
 * Target rows of the given RMs up to (and including) a month, grouped by rm_id.
 * rmIds: array of ids, or null for every RM. Empty object when 029 is not applied.
 */
export async function loadTargetRows(rmIds, uptoYear, uptoMonth, next) {
    if (!(await hasTargetTables(next))) return {};
    const ids = rmIds === null ? null : [...new Set((rmIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (ids && !ids.length) return {};
    const rows = await getData(
        `SELECT rm_id, target_year, target_month, target_amount
         FROM rm_monthly_targets
         WHERE (target_year * 100 + target_month) <= ${ymKey(uptoYear, uptoMonth)}
           ${ids ? `AND rm_id IN (${ids.join(',')})` : ''}`,
        next
    );
    const byRm = {};
    (rows || []).forEach((r) => {
        (byRm[r.rm_id] = byRm[r.rm_id] || []).push(r);
    });
    return byRm;
}

/** Applicable target of each RM for one month: { [rm_id]: { target, source, ... } }. */
export async function resolveTargets(rmIds, year, month, next) {
    const byRm = await loadTargetRows(rmIds, year, month, next);
    const out = {};
    (rmIds || []).forEach((id) => {
        out[Number(id)] = pickTarget(byRm[Number(id)], year, month);
    });
    return out;
}

/**
 * Strict amount check for an Admin input (string or number): digits, at most 2 decimals,
 * Rs 1 to Rs 10,000 Crore. Returns { ok, amount, message }.
 */
export function parseTargetAmount(input) {
    const s = typeof input === 'number' ? String(input) : String(input ?? '').trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) {
        return { ok: false, message: 'Target must be a number with at most two decimal places.' };
    }
    const [whole, frac = ''] = s.split('.');
    const paise = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
    if (paise < BigInt(MIN_TARGET) * 100n) return { ok: false, message: 'Target must be at least ₹1.' };
    if (paise > BigInt(MAX_TARGET) * 100n) return { ok: false, message: 'Target cannot exceed ₹10,000 Crore.' };
    return { ok: true, amount: Number(paise) / 100 };
}

export default {
    DEFAULT_TARGET,
    MIN_TARGET,
    MAX_TARGET,
    HISTORY_START,
    currentIstMonth,
    shiftMonth,
    monthWindow,
    monthLabel,
    ymKey,
    hasTargetTables,
    resetTableCache,
    pickTarget,
    loadTargetRows,
    resolveTargets,
    parseTargetAmount,
};
