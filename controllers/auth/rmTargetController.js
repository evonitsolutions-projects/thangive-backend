import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import refundHelper from '../../helper/refundHelper.js';
import withTransaction from '../../helper/withTransaction.js';
import { CONTEST_SQL } from './dashboardController.js';
import { incentiveFromRevenue, targetPercentage, remainingToTarget, INCENTIVE_FORMULA } from '../../helper/incentiveHelper.js';
import {
    DEFAULT_TARGET, MIN_TARGET, MAX_TARGET, HISTORY_START,
    currentIstMonth, shiftMonth, monthWindow, monthLabel, ymKey,
    hasTargetTables, pickTarget, loadTargetRows, parseTargetAmount,
} from '../../helper/rmTargetHelper.js';

/*
 * Admin: RM monthly targets (migration 029) and the target / incentive history.
 *
 * - ADMIN only (role from users.user_type of the token user, 403 otherwise). SM is refused.
 * - Only the current IST month can be set or edited; earlier months are never written.
 * - Achieved amounts are always computed live with the Contest's own SQL pieces (CONTEST_SQL):
 *   owner RM, eligible, count-eligible, all three stages COMPLETED, value-eligible, completion
 *   date in IST. Nothing is frozen or stored. Incentive = helper/incentiveHelper.js.
 * - Every change writes one row to the immutable rm_monthly_target_log in the same transaction.
 */

const NOT_MIGRATED = 'RM targets are not available yet: database migration 029 has not been applied.';
const FULL_NAME = (a) => `TRIM(CONCAT_WS(' ', ${a}.first_name, ${a}.middle_name, ${a}.last_name))`;
const num = (v) => Number(v || 0);

async function requireAdmin(req, next) {
    const actor = await refundHelper.getActor(req.user?._id, next);
    if (!actor || actor.user_type !== 'ADMIN') {
        next(new CustomErrorHandler(403, 'Only an Admin can manage RM targets'));
        return null;
    }
    return actor;
}

/** RMs to list: active and verified, plus (when 029 exists) any RM that has a target row. */
async function loadRms(has, next) {
    const rows = await getData(
        `SELECT u.user_id, u.username, u.user_custum_id, u.is_deleted, u.is_verified, ${FULL_NAME('u')} AS full_name
         FROM users u
         WHERE u.user_type = 'RM'
           AND ((u.is_deleted = 0 AND u.is_verified = 1)
                ${has ? 'OR u.user_id IN (SELECT DISTINCT rm_id FROM rm_monthly_targets)' : ''})`,
        next
    );
    return (rows || []).map((r) => ({
        rm_id: Number(r.user_id),
        name: r.full_name || r.username || `RM ${r.user_id}`,
        custom_id: r.user_custum_id || null,
        active: num(r.is_deleted) === 0 && num(r.is_verified) === 1,
    }));
}

/** Achieved value and order count per RM and month between two IST months (inclusive), Contest rules. */
async function loadAchieved(from, to, next) {
    const S = CONTEST_SQL;
    const start = monthWindow(from.year, from.month).start;
    const end = monthWindow(to.year, to.month).next;
    const rows = await getData(
        `SELECT ${S.OWNER_RM} AS rm_id,
                DATE_FORMAT(${S.COMPLETION_DATE_IST}, '%Y-%m') AS ym,
                IFNULL(SUM(${S.VALUE_ELIGIBLE}), 0) AS achieved,
                COUNT(*) AS orders
         ${S.FROM_ORDERS}
         WHERE ${S.ELIGIBLE} AND ${S.COUNT_ELIGIBLE} AND ${S.COMPLETED} AND ${S.OWNER_RM} IS NOT NULL
           AND ${S.COMPLETION_DATE_IST} >= '${start}' AND ${S.COMPLETION_DATE_IST} < '${end}'
         GROUP BY rm_id, ym`,
        next
    );
    const out = {};
    (rows || []).forEach((r) => {
        out[`${Number(r.rm_id)}|${r.ym}`] = { achieved: num(r.achieved), orders: num(r.orders) };
    });
    return out;
}

const ymStr = (y, m) => `${y}-${String(m).padStart(2, '0')}`;

/** One RM x month line with target, achievement and incentive. */
function buildLine(rm, year, month, rowsOfRm, achievedMap) {
    const t = pickTarget(rowsOfRm, year, month);
    const a = achievedMap[`${rm.rm_id}|${ymStr(year, month)}`] || { achieved: 0, orders: 0 };
    return {
        rm_id: rm.rm_id,
        rm_name: rm.name,
        rm_custom_id: rm.custom_id,
        rm_active: rm.active,
        year,
        month,
        month_label: monthLabel(year, month),
        target: t.target,
        target_source: t.source,
        achieved: a.achieved,
        orders: a.orders,
        percentage: targetPercentage(a.achieved, t.target),
        remaining: remainingToTarget(a.achieved, t.target),
        qualified: a.achieved >= t.target,
        incentive: incentiveFromRevenue(a.achieved),
    };
}

/* Also used by the Admin dashboard, so it shows the same figures as the RM Targets page. */
export { loadRms, buildLine };

const rmTargetController = {
    /* ---------------------------------------------------------------
     * GET /admin/rm-targets
     * Current IST month: every RM with the applicable target (SET / CARRIED / DEFAULT),
     * live achieved amount, percentage, incentive and who last set the target.
     * --------------------------------------------------------------- */
    async getRmTargets(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const has = await hasTargetTables(next);
            const cur = currentIstMonth();
            const rms = await loadRms(has, next);
            const byRm = await loadTargetRows(null, cur.year, cur.month, next);
            const achieved = await loadAchieved(cur, cur, next);

            let meta = {};
            if (has) {
                const rows = await getData(
                    `SELECT t.rm_id, t.updated_on, ${FULL_NAME('a')} AS updated_by_name, a.username AS updated_by_username
                     FROM rm_monthly_targets t
                     LEFT JOIN users a ON a.user_id = t.updated_by
                     WHERE t.target_year = ${cur.year} AND t.target_month = ${cur.month}`,
                    next
                );
                (rows || []).forEach((r) => {
                    meta[Number(r.rm_id)] = {
                        updated_on: r.updated_on,
                        updated_by: r.updated_by_name || r.updated_by_username || null,
                    };
                });
            }

            const rows = rms
                .filter((rm) => rm.active || byRm[rm.rm_id])
                .map((rm) => ({
                    ...buildLine(rm, cur.year, cur.month, byRm[rm.rm_id], achieved),
                    updated_on: meta[rm.rm_id]?.updated_on || null,
                    updated_by: meta[rm.rm_id]?.updated_by || null,
                }))
                .sort((a, b) => a.rm_name.localeCompare(b.rm_name));

            return res.json({
                success: true,
                data: {
                    migration_applied: has,
                    year: cur.year,
                    month: cur.month,
                    month_label: monthLabel(cur.year, cur.month),
                    default_target: DEFAULT_TARGET,
                    min_target: MIN_TARGET,
                    max_target: MAX_TARGET,
                    incentive_formula: INCENTIVE_FORMULA,
                    rows,
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * POST /admin/rm-targets   { rm_id, target_amount }
     * Sets or changes the target of the CURRENT IST month only (no year / month accepted).
     * --------------------------------------------------------------- */
    async setRmTarget(req, res, next) {
        try {
            const admin = await requireAdmin(req, next);
            if (!admin) return;

            const { error, value } = Joi.object({
                rm_id: Joi.number().integer().positive().required(),
                target_amount: Joi.alternatives().try(Joi.string().trim().max(20), Joi.number()).required(),
            }).validate(req.body || {});
            if (error) return next(error);

            const parsed = parseTargetAmount(value.target_amount);
            if (!parsed.ok) return next(CustomErrorHandler.badRequest(parsed.message));

            if (!(await hasTargetTables(next))) return next(new CustomErrorHandler(503, NOT_MIGRATED));

            const rmId = Number(value.rm_id);
            const rmRows = await getData(
                `SELECT user_id FROM users
                 WHERE user_id = ${rmId} AND user_type = 'RM' AND is_deleted = 0 AND is_verified = 1 LIMIT 1`,
                next
            );
            if (!rmRows) return;
            if (!rmRows.length) return next(CustomErrorHandler.badRequest('Select an active Relationship Manager.'));

            const cur = currentIstMonth();
            const amount = parsed.amount;
            const adminId = Number(admin.user_id);

            const result = await withTransaction(async (tx) => {
                // Rows of this RM up to the current month, locked, to know the applicable value before the change.
                const before = await tx.getData(
                    `SELECT target_year, target_month, target_amount FROM rm_monthly_targets
                     WHERE rm_id = ${rmId} AND (target_year * 100 + target_month) <= ${ymKey(cur.year, cur.month)}
                     FOR UPDATE`
                );
                const old = pickTarget(before, cur.year, cur.month);
                if (old.source === 'SET' && Math.round(old.target * 100) === Math.round(amount * 100)) {
                    return { changed: false, old };
                }
                await tx.insertData(
                    `INSERT INTO rm_monthly_targets (rm_id, target_year, target_month, target_amount, created_by, updated_by)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE target_amount = VALUES(target_amount), updated_by = VALUES(updated_by)`,
                    [rmId, cur.year, cur.month, amount, adminId, adminId]
                );
                await tx.insertData(
                    `INSERT INTO rm_monthly_target_log (rm_id, target_year, target_month, old_amount, old_source, new_amount, changed_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [rmId, cur.year, cur.month, old.target, old.source, amount, adminId]
                );
                return { changed: true, old };
            });

            return res.json({
                success: true,
                message: result.changed ? 'RM target saved' : 'Target is unchanged',
                data: {
                    rm_id: rmId,
                    year: cur.year,
                    month: cur.month,
                    month_label: monthLabel(cur.year, cur.month),
                    target: amount,
                    previous_target: result.old.target,
                    previous_source: result.old.source,
                    changed: result.changed,
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /admin/rm-targets/history?rm_id=&year=&month=&page=&per_page=
     * One line per RM and month from HISTORY_START to the current IST month (newest first):
     * applicable target, live achieved amount (Contest rules), percentage, incentive.
     * --------------------------------------------------------------- */
    async getRmTargetHistory(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({
                rm_id: Joi.number().integer().positive(),
                year: Joi.number().integer().min(2000).max(2100),
                month: Joi.number().integer().min(1).max(12),
                page: Joi.number().integer().min(1).default(1),
                per_page: Joi.number().integer().min(1).max(100).default(12),
            }).validate(req.query);
            if (error) return next(error);

            const has = await hasTargetTables(next);
            const cur = currentIstMonth();
            const startKey = ymKey(HISTORY_START.year, HISTORY_START.month);

            // months, newest first, restricted by the optional year / month filters
            const months = [];
            for (let m = { ...cur }; ymKey(m.year, m.month) >= startKey; m = shiftMonth(m.year, m.month, -1)) {
                if (value.year && m.year !== value.year) continue;
                if (value.month && m.month !== value.month) continue;
                months.push(m);
            }

            let rms = await loadRms(has, next);
            if (value.rm_id) rms = rms.filter((r) => r.rm_id === value.rm_id);
            rms.sort((a, b) => a.name.localeCompare(b.name));

            const total = months.length * rms.length;
            const totalPages = Math.max(1, Math.ceil(total / value.per_page));
            const page = Math.min(value.page, totalPages);
            let lines = [];
            if (total) {
                const byRm = await loadTargetRows(rms.map((r) => r.rm_id), cur.year, cur.month, next);
                const oldest = months[months.length - 1];
                const achieved = await loadAchieved(oldest, months[0], next);
                const all = [];
                months.forEach((m) => rms.forEach((rm) => all.push(buildLine(rm, m.year, m.month, byRm[rm.rm_id], achieved))));
                lines = all.slice((page - 1) * value.per_page, page * value.per_page);
            }

            return res.json({
                success: true,
                data: {
                    migration_applied: has,
                    history_start: { ...HISTORY_START, label: monthLabel(HISTORY_START.year, HISTORY_START.month) },
                    rms: rms.map((r) => ({ rm_id: r.rm_id, name: r.name, custom_id: r.custom_id })),
                    rows: lines,
                    page,
                    per_page: value.per_page,
                    total,
                    total_pages: totalPages,
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /admin/rm-targets/log?rm_id=&page=&per_page=
     * Immutable change log, newest first.
     * --------------------------------------------------------------- */
    async getRmTargetLog(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({
                rm_id: Joi.number().integer().positive(),
                page: Joi.number().integer().min(1).default(1),
                per_page: Joi.number().integer().min(1).max(100).default(20),
            }).validate(req.query);
            if (error) return next(error);

            if (!(await hasTargetTables(next))) {
                return res.json({ success: true, data: { migration_applied: false, rows: [], page: 1, per_page: value.per_page, total: 0, total_pages: 1 } });
            }
            const where = value.rm_id ? `WHERE l.rm_id = ${Number(value.rm_id)}` : '';
            const countRows = await getData(`SELECT COUNT(*) AS c FROM rm_monthly_target_log l ${where}`, next);
            if (!countRows) return;
            const total = num(countRows[0]?.c);
            const totalPages = Math.max(1, Math.ceil(total / value.per_page));
            const page = Math.min(value.page, totalPages);
            const rows = await getData(
                `SELECT l.log_id, l.rm_id, l.target_year, l.target_month, l.old_amount, l.old_source, l.new_amount, l.changed_at,
                        ${FULL_NAME('r')} AS rm_name, r.username AS rm_username, r.user_custum_id AS rm_custom_id,
                        ${FULL_NAME('a')} AS changed_by_name, a.username AS changed_by_username
                 FROM rm_monthly_target_log l
                 LEFT JOIN users r ON r.user_id = l.rm_id
                 LEFT JOIN users a ON a.user_id = l.changed_by
                 ${where}
                 ORDER BY l.log_id DESC
                 LIMIT ${(page - 1) * value.per_page}, ${value.per_page}`,
                next
            );
            return res.json({
                success: true,
                data: {
                    migration_applied: true,
                    rows: (rows || []).map((r) => ({
                        log_id: r.log_id,
                        rm_id: Number(r.rm_id),
                        rm_name: r.rm_name || r.rm_username || `RM ${r.rm_id}`,
                        rm_custom_id: r.rm_custom_id || null,
                        year: Number(r.target_year),
                        month: Number(r.target_month),
                        month_label: monthLabel(r.target_year, r.target_month),
                        old_amount: r.old_amount === null ? null : num(r.old_amount),
                        old_source: r.old_source,
                        new_amount: num(r.new_amount),
                        changed_by: r.changed_by_name || r.changed_by_username || null,
                        changed_at: r.changed_at,
                    })),
                    page,
                    per_page: value.per_page,
                    total,
                    total_pages: totalPages,
                },
            });
        } catch (error) {
            next(error);
        }
    },
};

export default rmTargetController;
