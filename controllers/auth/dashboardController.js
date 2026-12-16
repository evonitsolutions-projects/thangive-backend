import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import refundHelper from '../../helper/refundHelper.js';
import { incentiveFromRevenue, targetPercentage, remainingToTarget, INCENTIVE_FORMULA } from '../../helper/incentiveHelper.js';
import { resolveTargets, shiftMonth } from '../../helper/rmTargetHelper.js';

/*
 * Dashboard APIs (one controller for all dashboards; only the RM dashboard exists so far).
 *
 * Scope of every RM query: orders whose owner RM is the logged-in RM.
 *   owner RM = the client's RM (users.assign_to); if the client has none, the RM of the partner
 *   who placed the order (addedPartnerID -> users.assign_to). One owner per order, so an order is
 *   never counted twice for an RM and never for two RMs.
 * Eligible orders (counted everywhere): not rejected / cancelled in any stage and not cancelled
 *   through the refund flow (cancellation_status <> 'COMPLETED').
 * Order value = price_per_share * quantity (the RM-final values stored on order_transactions).
 * Month windows are calendar months in IST. created_at is a UTC timestamp (converted with
 * CONVERT_TZ like the rest of the backend); st_datetime is entered as IST local time by the app.
 */

/* Targets are per RM and per month since migration 029 (helper/rmTargetHelper.js, default Rs 1 Crore). */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ---------------- shared SQL pieces ---------------- */
const FROM_ORDERS = `
    FROM order_transactions ot
    JOIN users u ON u.user_id = ot.user_id
    LEFT JOIN users p ON p.user_id = ot.addedPartnerID
    LEFT JOIN advisor ad ON ad.advisor_id = ot.advisor_id`;
/* P4: owner-based. ot.owner_rm_id (set at order creation, immutable except via
 * explicit admin action — see assignToRM / completionHook.js) takes priority.
 * The old client/partner assign_to fallback keeps legacy owner-NULL rows
 * (created before this rollout) visible until the backfill runs. */
const OWNER_RM = `COALESCE(NULLIF(ot.owner_rm_id, 0), NULLIF(u.assign_to, 0), NULLIF(p.assign_to, 0))`;
const ELIGIBLE = `ot.rm_status NOT IN ('REJECTED', 'CANCEL')
    AND ot.am_status NOT IN ('REJECTED', 'CANCEL')
    AND ot.st_status NOT IN ('REJECTED', 'CANCEL')
    AND ot.cancellation_status <> 'COMPLETED'`;
const VALUE = `(ot.price_per_share * ot.quantity)`;
// Exclude BUY orders with OTHER advisor and SELL orders marked as sold from monetary calculations
const VALUE_ELIGIBLE = `CASE
    WHEN ot.transaction_type = 'BUY' AND ad.advisor_name = 'OTHER' THEN 0
    WHEN ot.transaction_type = 'SELL' AND IFNULL(ot.markAsSold, 0) = 1 THEN 0
    ELSE ${VALUE}
END`;
// Exclude BUY orders classified as "Other Order" and SELL orders marked as sold from order counts
const COUNT_ELIGIBLE = `NOT ((ot.transaction_type = 'BUY' AND ad.advisor_name = 'OTHER')
    OR (ot.transaction_type = 'SELL' AND IFNULL(ot.markAsSold, 0) = 1))`;
const CREATED_IST = `CONVERT_TZ(ot.created_at, '+00:00', '+05:30')`;
const COMPLETED = `ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'`;

/* Running-order stage of one order (see getRunningOrders for the meaning) */
const BUCKET = `CASE
    WHEN NOT (${ELIGIBLE}) THEN 'CLOSED'
    WHEN ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED' THEN 'DONE'
    WHEN ot.rm_status <> 'COMPLETED' THEN
        IF(ot.transaction_type = 'SELL' AND ot.rm_status = 'PROCCESSING', 'APPROVED', 'PENDING')
    WHEN ot.transaction_type = 'BUY' AND ot.am_status <> 'COMPLETED' THEN
        IF(EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.order_id = ot.order_id), 'PAYMENT_PENDING', 'APPROVED')
    WHEN ot.transaction_type = 'BUY' THEN 'SHARE_TRANSFER'
    WHEN ot.st_status <> 'COMPLETED' THEN 'SHARE_TRANSFER'
    ELSE 'PAYMENT_PENDING'
END`;

/* ---------------- helpers ---------------- */
const num = (v) => Number(v || 0);
const pad = (n) => String(n).padStart(2, '0');

/** Current moment in IST, read with the getUTC* methods. */
const istNow = () => new Date(Date.now() + IST_OFFSET_MS);
const monthStartStr = (year, month0) => `${year}-${pad(month0 + 1)}-01 00:00:00`;

/** Calendar-month windows (IST) around "now". */
function monthWindows() {
    const now = istNow();
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const nextY = m === 11 ? y + 1 : y;
    const nextM = (m + 1) % 12;
    const prevY = m === 0 ? y - 1 : y;
    const prevM = (m + 11) % 12;
    const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return {
        now,
        year: y,
        month0: m,
        label: `${MONTH_NAMES[m]} ${y}`,
        start: monthStartStr(y, m),
        next: monthStartStr(nextY, nextM),
        prevStart: monthStartStr(prevY, prevM),
        prevLabel: `${MONTH_NAMES[prevM]} ${prevY}`,
        daysInMonth,
        daysRemaining: daysInMonth - now.getUTCDate(),
    };
}

/** Logged-in user must be an RM. The role is read from users.user_type, not from the token or request. */
async function requireRm(req, next) {
    const actor = await refundHelper.getActor(req.user?._id, next);
    if (!actor || actor.user_type !== 'RM') {
        next(new CustomErrorHandler(403, 'Only an RM can open the RM dashboard'));
        return null;
    }
    return actor;
}

const splitTotals = (row, prefix) => ({
    count: num(row[`${prefix}count`]),
    value: num(row[`${prefix}value`]),
    buy_count: num(row[`${prefix}buy_count`]),
    buy_value: num(row[`${prefix}buy_value`]),
    sell_count: num(row[`${prefix}sell_count`]),
    sell_value: num(row[`${prefix}sell_value`]),
});

/** One query with every order aggregate the overview and the summary cards need. */
async function fetchOrderAggregates(rmId, w, next) {
    const rows = await getData(
        `SELECT
            COUNT(*)                                      AS total_count,
            IFNULL(SUM(x.val), 0)                         AS total_value,
            IFNULL(SUM(x.is_buy), 0)                      AS total_buy_count,
            IFNULL(SUM(x.is_buy * x.val), 0)              AS total_buy_value,
            IFNULL(SUM(1 - x.is_buy), 0)                  AS total_sell_count,
            IFNULL(SUM((1 - x.is_buy) * x.val), 0)        AS total_sell_value,

            IFNULL(SUM(x.in_month), 0)                    AS month_count,
            IFNULL(SUM(x.in_month * x.val), 0)            AS month_value,
            IFNULL(SUM(x.in_month * x.is_buy), 0)         AS month_buy_count,
            IFNULL(SUM(x.in_month * x.is_buy * x.val), 0) AS month_buy_value,
            IFNULL(SUM(x.in_month * (1 - x.is_buy)), 0)   AS month_sell_count,
            IFNULL(SUM(x.in_month * (1 - x.is_buy) * x.val), 0) AS month_sell_value,

            IFNULL(SUM(x.is_partner), 0)                  AS partner_count,
            IFNULL(SUM(x.is_partner * x.is_buy), 0)       AS partner_buy_count,
            IFNULL(SUM(x.is_partner * (1 - x.is_buy)), 0) AS partner_sell_count,
            IFNULL(SUM(1 - x.is_partner), 0)              AS user_count,
            IFNULL(SUM((1 - x.is_partner) * x.is_buy), 0) AS user_buy_count,
            IFNULL(SUM((1 - x.is_partner) * (1 - x.is_buy)), 0) AS user_sell_count,

            IFNULL(SUM(x.completed_month), 0)             AS completed_month
         FROM (
            SELECT
                ${VALUE} AS val,
                (ot.transaction_type = 'BUY') AS is_buy,
                (ot.addedPartnerID IS NOT NULL) AS is_partner,
                (${CREATED_IST} >= '${w.start}' AND ${CREATED_IST} < '${w.next}') AS in_month,
                (ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
                    AND IFNULL(ot.st_datetime, ${CREATED_IST}) >= '${w.start}'
                    AND IFNULL(ot.st_datetime, ${CREATED_IST}) < '${w.next}') AS completed_month
            ${FROM_ORDERS}
            WHERE ${OWNER_RM} = ${Number(rmId)} AND ${ELIGIBLE} AND ${COUNT_ELIGIBLE}
         ) x`,
        next
    );
    return rows && rows[0] ? rows[0] : {};
}

/** Running order aggregates (not completed). Used for running orders total value. */
async function fetchRunningOrdersAggregates(rmId, w, next) {
    const runningCondition = `NOT (ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED')`;
    const rows = await getData(
        `SELECT
            COUNT(*) AS total_count,
            IFNULL(SUM(x.val), 0) AS total_value
         FROM (
            SELECT
                ${VALUE_ELIGIBLE} AS val
            ${FROM_ORDERS}
            WHERE ${OWNER_RM} = ${Number(rmId)} AND ${ELIGIBLE} AND ${COUNT_ELIGIBLE} AND ${runningCondition}
         ) x`,
        next
    );
    return rows && rows[0] ? rows[0] : {};
}

/** Completed order aggregates only (all three statuses COMPLETED). Used for monetary totals. */
async function fetchCompletedOrderAggregates(rmId, w, next) {
    const completedCondition = `ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'`;
    const completionDateIST = `IFNULL(ot.st_datetime, ${CREATED_IST})`;
    const rows = await getData(
        `SELECT
            COUNT(*)                                      AS total_count,
            IFNULL(SUM(x.val), 0)                         AS total_value,
            IFNULL(SUM(x.is_buy), 0)                      AS total_buy_count,
            IFNULL(SUM(x.is_buy * x.val), 0)              AS total_buy_value,
            IFNULL(SUM(1 - x.is_buy), 0)                  AS total_sell_count,
            IFNULL(SUM((1 - x.is_buy) * x.val), 0)        AS total_sell_value,

            IFNULL(SUM(x.in_month), 0)                    AS month_count,
            IFNULL(SUM(x.in_month * x.val), 0)            AS month_value,
            IFNULL(SUM(x.in_month * x.is_buy), 0)         AS month_buy_count,
            IFNULL(SUM(x.in_month * x.is_buy * x.val), 0) AS month_buy_value,
            IFNULL(SUM(x.in_month * (1 - x.is_buy)), 0)   AS month_sell_count,
            IFNULL(SUM(x.in_month * (1 - x.is_buy) * x.val), 0) AS month_sell_value,

            IFNULL(SUM(x.is_partner), 0)                  AS partner_count,
            IFNULL(SUM(x.is_partner * x.is_buy), 0)       AS partner_buy_count,
            IFNULL(SUM(x.is_partner * (1 - x.is_buy)), 0) AS partner_sell_count,
            IFNULL(SUM(1 - x.is_partner), 0)              AS user_count,
            IFNULL(SUM((1 - x.is_partner) * x.is_buy), 0) AS user_buy_count,
            IFNULL(SUM((1 - x.is_partner) * (1 - x.is_buy)), 0) AS user_sell_count
         FROM (
            SELECT
                ${VALUE_ELIGIBLE} AS val,
                (ot.transaction_type = 'BUY') AS is_buy,
                (ot.addedPartnerID IS NOT NULL) AS is_partner,
                (${completionDateIST} >= '${w.start}' AND ${completionDateIST} < '${w.next}') AS in_month
            ${FROM_ORDERS}
            WHERE ${OWNER_RM} = ${Number(rmId)} AND ${ELIGIBLE} AND ${COUNT_ELIGIBLE} AND ${completedCondition}
         ) x`,
        next
    );
    return rows && rows[0] ? rows[0] : {};
}

const dashboardController = {
    /* ---------------------------------------------------------------
     * GET /dashboard/rm/overview
     * Cards: assigned users, leads converted, total orders (month / total),
     * incentives, and the user / partner order pills.
     * Leads converted and incentives have no data source in the database yet.
     * --------------------------------------------------------------- */
    async rmOverview(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;
            const w = monthWindows();

            const usersRows = await getData(
                `SELECT COUNT(*) AS assigned_users
                 FROM users
                 WHERE assign_to = ${Number(rm.user_id)} AND user_type = 'user'
                   AND is_deleted = 0 AND is_verified = 1`,
                next
            );
            const a = await fetchCompletedOrderAggregates(rm.user_id, w, next);
            // month_value uses the same conditions as the Contest's achieved amount
            const monthAchieved = num(a.month_value);

            return res.json({
                success: true,
                data: {
                    assigned_users: num(usersRows?.[0]?.assigned_users),
                    leads_converted: { available: false },
                    incentives: {
                        available: true,
                        amount: incentiveFromRevenue(monthAchieved),
                        achieved: monthAchieved,
                        month_label: w.label,
                    },
                    month_label: w.label,
                    orders: {
                        month: splitTotals(a, 'month_'),
                        total: splitTotals(a, 'total_'),
                    },
                    user_orders: { buy: num(a.user_buy_count), sell: num(a.user_sell_count) },
                    partner_orders: { buy: num(a.partner_buy_count), sell: num(a.partner_sell_count) },
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/contest
     * Monthly contest of the current calendar month + leaderboards (live month and last month, all RMs).
     * --------------------------------------------------------------- */
    async rmContest(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;
            const w = monthWindows();

            // Only count COMPLETED orders (all three statuses are COMPLETED).
            // Use completion date (st_datetime, fallback to created_at) for the monthly window.
            const completedCondition = `ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'`;
            const completionDateIST = `IFNULL(ot.st_datetime, ${CREATED_IST})`;

            const achievedRows = await getData(
                `SELECT IFNULL(SUM(${VALUE_ELIGIBLE}), 0) AS achieved, COUNT(*) AS orders
                 ${FROM_ORDERS}
                 WHERE ${OWNER_RM} = ${Number(rm.user_id)} AND ${ELIGIBLE} AND ${COUNT_ELIGIBLE} AND ${completedCondition}
                   AND ${completionDateIST} >= '${w.start}' AND ${completionDateIST} < '${w.next}'`,
                next
            );
            const achieved = num(achievedRows?.[0]?.achieved);

            // Leaderboards for the live month and last month: every active RM, same attribution rule,
            // ranked by achieved order value (RMs with no orders are listed with 0).
            // Only count COMPLETED orders.
            const perRm = await getData(
                `SELECT ${OWNER_RM} AS rm_id,
                        IFNULL(SUM(CASE WHEN ${completionDateIST} >= '${w.start}' THEN ${VALUE_ELIGIBLE} ELSE 0 END), 0) AS live_value,
                        IFNULL(SUM(CASE WHEN ${completionDateIST} < '${w.start}' THEN ${VALUE_ELIGIBLE} ELSE 0 END), 0) AS prev_value
                 ${FROM_ORDERS}
                 WHERE ${ELIGIBLE} AND ${COUNT_ELIGIBLE} AND ${completedCondition} AND ${OWNER_RM} IS NOT NULL
                   AND ${completionDateIST} >= '${w.prevStart}' AND ${completionDateIST} < '${w.next}'
                 GROUP BY rm_id`,
                next
            );
            const rms = await getData(
                `SELECT user_id, username,
                        TRIM(CONCAT_WS(' ', first_name, middle_name, last_name)) AS full_name
                 FROM users
                 WHERE user_type = 'RM' AND is_deleted = 0 AND is_verified = 1`,
                next
            );
            // Applicable targets (current month for the live board and the own card, previous month for the
            // last-month board). Achieved values above are unchanged; only the divisor is per RM now.
            const prevMonth = shiftMonth(w.year, w.month0 + 1, -1);
            const rmIds = [...new Set([Number(rm.user_id), ...(rms || []).map((r) => Number(r.user_id))])];
            const liveTargets = await resolveTargets(rmIds, w.year, w.month0 + 1, next);
            const prevTargets = await resolveTargets(rmIds, prevMonth.year, prevMonth.month, next);
            const own = liveTargets[Number(rm.user_id)];
            const target = own.target;

            const valuesByRm = {};
            (perRm || []).forEach((r) => {
                valuesByRm[r.rm_id] = { live: num(r.live_value), prev: num(r.prev_value) };
            });
            const buildBoard = (field, targets) =>
                (rms || [])
                    .map((r) => {
                        const achievedValue = valuesByRm[r.user_id]?.[field] || 0;
                        return {
                            rm_id: Number(r.user_id),
                            name: r.full_name || r.username || `RM ${r.user_id}`,
                            achieved: achievedValue,
                            percentage: targetPercentage(achievedValue, targets[Number(r.user_id)].target),
                            is_you: Number(r.user_id) === Number(rm.user_id),
                        };
                    })
                    .sort((a, b) => b.achieved - a.achieved || a.name.localeCompare(b.name))
                    .map((r, i) => ({ ...r, rank: i + 1 }));
            const achieversLive = buildBoard('live', liveTargets);
            const achieversPrevious = buildBoard('prev', prevTargets);

            return res.json({
                success: true,
                data: {
                    target,
                    target_source: own.source,
                    achieved,
                    orders: num(achievedRows?.[0]?.orders),
                    remaining: remainingToTarget(achieved, target),
                    percentage: targetPercentage(achieved, target),
                    qualified: achieved >= target,
                    incentive: incentiveFromRevenue(achieved),
                    incentive_formula: INCENTIVE_FORMULA,
                    month: w.month0 + 1,
                    year: w.year,
                    month_label: w.label,
                    days_remaining: w.daysRemaining,
                    previous_month_label: w.prevLabel,
                    achievers_live: achieversLive,
                    achievers_previous: achieversPrevious,
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/running-orders?type=all|user|partner&limit=6
     * Running = not finished, not rejected / cancelled, not a mark-as-sold order:
     *   PENDING          RM stage not approved yet (BUY and SELL except PROCCESSING)
     *   APPROVED         BUY: RM approved, no payment entered yet.
     *                    SELL: RM status = PROCCESSING
     *   PAYMENT_PENDING  BUY: payment entered but AM not completed.
     *                    SELL: share debited (ST done), AM payment pending
     *   SHARE_TRANSFER   BUY: AM completed, ST pending.  SELL: RM approved, ST (share debit) pending
     * --------------------------------------------------------------- */
    async rmRunningOrders(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;

            const { error, value } = Joi.object({
                type: Joi.string().valid('all', 'user', 'partner').default('all'),
                limit: Joi.number().integer().min(1).max(200).default(6),
            }).validate(req.query);
            if (error) return next(error);

            const typeCond =
                value.type === 'partner'
                    ? ' AND ot.addedPartnerID IS NOT NULL'
                    : value.type === 'user'
                        ? ' AND ot.addedPartnerID IS NULL'
                        : '';

            const inner = `
                SELECT
                    ot.order_id, ot.order_custom_id, ot.transaction_type, ot.quantity,
                    ${VALUE} AS order_value,
                    ot.created_at,
                    (ot.addedPartnerID IS NOT NULL) AS is_partner,
                    TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS client_name,
                    u.username AS client_username,
                    TRIM(CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name)) AS partner_name,
                    sd.company_name,
                    ${BUCKET} AS bucket
                ${FROM_ORDERS}
                JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
                WHERE ${OWNER_RM} = ${Number(rm.user_id)}
                  AND ${COUNT_ELIGIBLE}${typeCond}`;
            const RUNNING = `('PENDING', 'APPROVED', 'PAYMENT_PENDING', 'SHARE_TRANSFER')`;

            const counts = await getData(
                `SELECT x.bucket, COUNT(*) AS c FROM (${inner}) x
                 WHERE x.bucket IN ${RUNNING} GROUP BY x.bucket`,
                next
            );
            const rows = await getData(
                `SELECT x.* FROM (${inner}) x
                 WHERE x.bucket IN ${RUNNING}
                 ORDER BY x.order_id DESC
                 LIMIT ${Number(value.limit)}`,
                next
            );

            const buckets = { pending: 0, approved: 0, payment_pending: 0, share_transfer: 0 };
            (counts || []).forEach((c) => {
                buckets[String(c.bucket).toLowerCase()] = num(c.c);
            });
            const total = Object.values(buckets).reduce((s, n) => s + n, 0);

            const statusLabel = (r) => {
                if (r.bucket === 'PENDING') return 'Pending';
                if (r.bucket === 'APPROVED') return 'Approved';
                if (r.bucket === 'PAYMENT_PENDING') return 'Payment Pending';
                return r.transaction_type === 'SELL' ? 'Share Debit' : 'Share Transfer';
            };

            return res.json({
                success: true,
                data: {
                    type: value.type,
                    total,
                    buckets,
                    rows: (rows || []).map((r) => ({
                        order_id: r.order_id,
                        order_custom_id: r.order_custom_id,
                        client_name: r.client_name || r.client_username || '-',
                        is_partner: !!num(r.is_partner),
                        partner_name: r.partner_name || null,
                        company_name: r.company_name,
                        transaction_type: r.transaction_type,
                        quantity: num(r.quantity),
                        order_value: num(r.order_value),
                        status: statusLabel(r),
                        bucket: r.bucket,
                        created_at: r.created_at,
                    })),
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/orders-summary
     * --------------------------------------------------------------- */
    async rmOrdersSummary(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;
            const w = monthWindows();
            const a = await fetchOrderAggregates(rm.user_id, w, next);
            const ac = await fetchCompletedOrderAggregates(rm.user_id, w, next);
            const ar = await fetchRunningOrdersAggregates(rm.user_id, w, next);

            return res.json({
                success: true,
                data: {
                    total_orders: num(a.total_count),
                    user_orders: {
                        total: num(a.user_count),
                        buy: num(a.user_buy_count),
                        sell: num(a.user_sell_count),
                    },
                    partner_orders: {
                        total: num(a.partner_count),
                        buy: num(a.partner_buy_count),
                        sell: num(a.partner_sell_count),
                    },
                    completed_this_month: num(a.completed_month),
                    month_order_value: num(ac.month_value),
                    running_orders_count: num(ar.total_count),
                    running_orders_value: num(ar.total_value),
                    month_label: w.label,
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/month-on-month
     * Last 12 calendar months (current month included), BUY and SELL separately.
     * Quarterly / Buy / Sell views and the summary tiles are derived from this series.
     * Only count COMPLETED orders; use completion date for monthly windows.
     * --------------------------------------------------------------- */
    async rmMonthOnMonth(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;
            const w = monthWindows();

            // the 12 months, oldest first
            const months = [];
            for (let i = 11; i >= 0; i--) {
                const d = new Date(Date.UTC(w.year, w.month0 - i, 1));
                const y = d.getUTCFullYear();
                const m = d.getUTCMonth();
                months.push({
                    key: `${y}-${pad(m + 1)}`,
                    year: y,
                    month: m + 1,
                    label: MONTH_SHORT[m],
                    buy_value: 0,
                    sell_value: 0,
                    buy_count: 0,
                    sell_count: 0,
                });
            }
            const rangeStart = `${months[0].key}-01 00:00:00`;
            const completedCondition = `ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'`;
            const completionDateIST = `IFNULL(ot.st_datetime, ${CREATED_IST})`;

            const data = await getData(
                `SELECT DATE_FORMAT(${completionDateIST}, '%Y-%m') AS ym,
                        ot.transaction_type AS t,
                        COUNT(*) AS c,
                        IFNULL(SUM(${VALUE_ELIGIBLE}), 0) AS v
                 ${FROM_ORDERS}
                 WHERE ${OWNER_RM} = ${Number(rm.user_id)} AND ${ELIGIBLE} AND ${COUNT_ELIGIBLE} AND ${completedCondition}
                   AND ${completionDateIST} >= '${rangeStart}' AND ${completionDateIST} < '${w.next}'
                 GROUP BY ym, t`,
                next
            );

            const byKey = Object.fromEntries(months.map((m) => [m.key, m]));
            (data || []).forEach((r) => {
                const m = byKey[r.ym];
                if (!m) return;
                if (r.t === 'BUY') {
                    m.buy_value = num(r.v);
                    m.buy_count = num(r.c);
                } else {
                    m.sell_value = num(r.v);
                    m.sell_count = num(r.c);
                }
            });
            months.forEach((m) => {
                m.total_value = m.buy_value + m.sell_value;
                m.total_count = m.buy_count + m.sell_count;
            });

            return res.json({ success: true, data: { current_key: months[11].key, months } });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/mark-as-sold-orders?limit=6
     * SELL orders marked as sold (markAsSold = 1) with status counts
     * --------------------------------------------------------------- */
    async rmMarkAsSoldOrders(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;

            const { error, value } = Joi.object({
                limit: Joi.number().integer().min(1).max(200).default(6),
            }).validate(req.query);
            if (error) return next(error);

            const inner = `
                SELECT
                    ot.order_id, ot.order_custom_id, ot.transaction_type, ot.quantity,
                    ${VALUE} AS order_value,
                    ot.created_at,
                    (ot.addedPartnerID IS NOT NULL) AS is_partner,
                    TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS client_name,
                    u.username AS client_username,
                    TRIM(CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name)) AS partner_name,
                    sd.company_name,
                    ot.markAsSoldStatus AS bucket
                ${FROM_ORDERS}
                JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
                WHERE ${OWNER_RM} = ${Number(rm.user_id)}
                  AND ot.markAsSold = 1
                  AND ot.transaction_type = 'SELL'`;

            const counts = await getData(
                `SELECT x.bucket, COUNT(*) AS c FROM (${inner}) x
                 WHERE x.bucket IN ('PENDING', 'APPROVED', 'CANCELLED') GROUP BY x.bucket`,
                next
            );
            const rows = await getData(
                `SELECT x.* FROM (${inner}) x
                 WHERE x.bucket IN ('PENDING', 'APPROVED', 'CANCELLED')
                 ORDER BY x.order_id DESC
                 LIMIT ${Number(value.limit)}`,
                next
            );

            const buckets = { pending: 0, accepted: 0, rejected: 0 };
            (counts || []).forEach((c) => {
                const bucket = String(c.bucket).toLowerCase();
                if (bucket === 'pending') buckets.pending = num(c.c);
                else if (bucket === 'approved') buckets.accepted = num(c.c);
                else if (bucket === 'cancelled') buckets.rejected = num(c.c);
            });
            const total = Object.values(buckets).reduce((s, n) => s + n, 0);

            const statusLabel = (r) => {
                if (r.bucket === 'PENDING') return 'Pending';
                if (r.bucket === 'APPROVED') return 'Accepted';
                if (r.bucket === 'CANCELLED') return 'Rejected';
                return '-';
            };

            return res.json({
                success: true,
                data: {
                    total,
                    buckets,
                    rows: (rows || []).map((r) => ({
                        order_id: r.order_id,
                        order_custom_id: r.order_custom_id,
                        client_name: r.client_name || r.client_username || '-',
                        is_partner: !!num(r.is_partner),
                        partner_name: r.partner_name || null,
                        company_name: r.company_name,
                        transaction_type: r.transaction_type,
                        quantity: num(r.quantity),
                        order_value: num(r.order_value),
                        status: statusLabel(r),
                        bucket: r.bucket,
                        created_at: r.created_at,
                    })),
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/partner-orders?limit=15
     * Partner orders (partner_stock_orders) of the logged-in RM created in the current IST
     * calendar month: status counts (before the row limit), latest rows, and the number of
     * partners currently assigned to the RM (no month filter).
     * Scope = same rule as GET /getPartnerOrders?rm_id=: COALESCE(pso.owner_rm_id,
     * partner.partner_rm_id, partner.assign_to) = the RM; the RM comes from the token.
     * --------------------------------------------------------------- */
    async rmPartnerOrders(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;

            const { error, value } = Joi.object({
                limit: Joi.number().integer().min(1).max(200).default(15),
            }).validate(req.query);
            if (error) return next(error);

            const w = monthWindows();
            const rmId = Number(rm.user_id);
            const inner = `
                SELECT
                    pso.partener_order_id, pso.added_orderID, pso.order_type, pso.quantity, pso.price,
                    pso.status, pso.created_at,
                    pp.client_firm_name,
                    sd.company_name,
                    TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS partner_name
                FROM partner_stock_orders pso
                LEFT JOIN partner_prospects pp ON pp.partner_prospect_id = pso.partner_prospect_id
                LEFT JOIN stock_details sd ON sd.stock_details_id = pso.stock_details_id
                LEFT JOIN users u ON u.user_id = pso.user_id
                WHERE COALESCE(pso.owner_rm_id, u.partner_rm_id, u.assign_to) = ${rmId}
                  AND CONVERT_TZ(pso.created_at, '+00:00', '+05:30') >= '${w.start}'
                  AND CONVERT_TZ(pso.created_at, '+00:00', '+05:30') < '${w.next}'`;

            const counts = await getData(
                `SELECT x.status, COUNT(*) AS c FROM (${inner}) x GROUP BY x.status`,
                next
            );
            const rows = await getData(
                `SELECT x.* FROM (${inner}) x ORDER BY x.created_at DESC, x.partener_order_id DESC LIMIT ${Number(value.limit)}`,
                next
            );
            const partners = await getData(
                `SELECT COUNT(*) AS c FROM users u
                 WHERE u.user_type = 'PARTNER' AND u.is_deleted = 0 AND u.is_verified = 1
                   AND COALESCE(u.partner_rm_id, u.assign_to) = ${rmId}`,
                next
            );

            const buckets = { pending: 0, approved: 0, completed: 0, rejected: 0 };
            (counts || []).forEach((c) => {
                const k = String(c.status || '').toLowerCase();
                if (k in buckets) buckets[k] = num(c.c);
            });
            const total = Object.values(buckets).reduce((s, n) => s + n, 0);

            return res.json({
                success: true,
                data: {
                    month_label: w.label,
                    assigned_partners: num(partners?.[0]?.c),
                    total,
                    buckets,
                    rows: (rows || []).map((r) => ({
                        partener_order_id: r.partener_order_id,
                        order_id: r.added_orderID,
                        partner_name: r.partner_name || '-',
                        client_name: r.client_firm_name || '-',
                        company_name: r.company_name || '-',
                        order_type: String(r.order_type || '').toUpperCase(),
                        quantity: num(r.quantity),
                        order_amount: num(r.quantity) * num(r.price),
                        status: r.status,
                        created_at: r.created_at,
                    })),
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/kyc-verification?type=all|user|partner&page=&per_page=
     * PAN / Bank / CMR verification of the RM's running orders (same ownership, eligibility and
     * running-stage rules as /running-orders). Read-only.
     *   PAN  = the customer's active PAN document (worst status if several).
     *   Bank = the customer-level status (same rule as kycHelper.getKYCStatus): any active bank
     *          REJECTED -> REJECTED; all VERIFIED -> VERIFIED; otherwise PENDING; no active bank ->
     *          NOT UPLOADED. Independent of the order's selected bank; deleted banks are ignored.
     *   CMR  = the customer's active CMRs (crm_status Active, not deleted) of the order's broker;
     *          worst status if several.
     *   NOT UPLOADED = no applicable record; NOT SELECTED (CMR only) = the customer has CMRs but
     *   none for this order's broker.
     * --------------------------------------------------------------- */
    async rmKycVerification(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;

            const { error, value } = Joi.object({
                type: Joi.string().valid('all', 'user', 'partner').default('all'),
                page: Joi.number().integer().min(1).default(1),
                per_page: Joi.number().integer().min(1).max(50).default(5),
            }).validate(req.query);
            if (error) return next(error);

            const typeCond =
                value.type === 'partner'
                    ? ' AND ot.addedPartnerID IS NOT NULL'
                    : value.type === 'user'
                        ? ' AND ot.addedPartnerID IS NULL'
                        : '';

            const inner = `
                SELECT
                    ot.order_id, ot.order_custom_id, ot.transaction_type, ot.user_id, ot.bank_id, ot.broker_id,
                    (ot.addedPartnerID IS NOT NULL) AS is_partner,
                    TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS client_name,
                    u.username AS client_username,
                    TRIM(CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name)) AS partner_name,
                    sd.company_name,
                    ${BUCKET} AS bucket
                ${FROM_ORDERS}
                JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
                WHERE ${OWNER_RM} = ${Number(rm.user_id)}
                  AND ${COUNT_ELIGIBLE}${typeCond}`;
            const RUNNING = `('PENDING', 'APPROVED', 'PAYMENT_PENDING', 'SHARE_TRANSFER')`;

            const totalRows = await getData(
                `SELECT COUNT(*) AS c FROM (${inner}) x WHERE x.bucket IN ${RUNNING}`,
                next
            );
            const total = num(totalRows?.[0]?.c);
            const totalPages = Math.max(1, Math.ceil(total / value.per_page));
            const page = Math.min(value.page, totalPages);
            const offset = (page - 1) * value.per_page;

            // worst status first: REJECTED 3, PENDING 2 (also an empty status), VERIFIED 1
            const rank = (col) => `CASE IFNULL(${col}, 'PENDING') WHEN 'REJECTED' THEN 3 WHEN 'VERIFIED' THEN 1 ELSE 2 END`;
            const rows = await getData(
                `SELECT x.*,
                    (SELECT MAX(${rank('ud.pan_verification_status')}) FROM user_documents ud
                      WHERE ud.user_id = x.user_id AND ud.document_name = 'PAN' AND IFNULL(ud.is_deleted, 0) = 0) AS pan_rank,
                    (SELECT MAX(${rank('ub.bank_verification_status')}) FROM user_bank_details ub
                      WHERE ub.user_id = x.user_id AND IFNULL(ub.is_deleted, 0) = 0) AS bank_rank,
                    (SELECT MAX(${rank('uc.cmr_verification_status')}) FROM user_cmr_details uc
                      WHERE uc.user_id = x.user_id AND uc.broker_id = x.broker_id AND x.broker_id IS NOT NULL
                        AND IFNULL(uc.is_deleted, 0) = 0 AND uc.crm_status = 'Active') AS cmr_rank,
                    EXISTS (SELECT 1 FROM user_cmr_details uc WHERE uc.user_id = x.user_id
                        AND IFNULL(uc.is_deleted, 0) = 0 AND uc.crm_status = 'Active') AS has_cmr
                 FROM (${inner}) x
                 WHERE x.bucket IN ${RUNNING}
                 ORDER BY x.order_id DESC
                 LIMIT ${offset}, ${Number(value.per_page)}`,
                next
            );

            const label = (r) => ({ 1: 'VERIFIED', 2: 'PENDING', 3: 'REJECTED' }[Number(r)] || null);
            const resolved = (rankValue, hasAny) => label(rankValue) || (num(hasAny) ? 'NOT SELECTED' : 'NOT UPLOADED');

            return res.json({
                success: true,
                data: {
                    type: value.type,
                    total,
                    page,
                    per_page: value.per_page,
                    total_pages: totalPages,
                    rows: (rows || []).map((r) => {
                        return {
                            order_id: r.order_id,
                            order_custom_id: r.order_custom_id,
                            client_name: r.client_name || r.client_username || '-',
                            is_partner: !!num(r.is_partner),
                            partner_name: r.partner_name || null,
                            company_name: r.company_name,
                            transaction_type: r.transaction_type,
                            pan_status: label(r.pan_rank) || 'NOT UPLOADED',
                            bank_status: label(r.bank_rank) || 'NOT UPLOADED',
                            cmr_status: resolved(r.cmr_rank, r.has_cmr),
                        };
                    }),
                },
            });
        } catch (error) {
            next(error);
        }
    },

    /* ---------------------------------------------------------------
     * GET /dashboard/rm/month-refunds?limit=
     * Refund requests raised this IST calendar month on the RM's own BUY orders. One row per request
     * (rejected ones included). Read-only.
     *   requested = refund_requests.refundable_amount when stored (set when the AM accepts); a Pending
     *               or Accepted request without one uses the order's AM-confirmed received total
     *               (amount_is_live = true); a Rejected request without one has no amount (null).
     *   refunded  = REFUNDED slots of THAT request only (separate subquery, no join multiplication).
     *   pending   = max(0, requested - refunded) for Pending / Accepted; 0 for Rejected / Completed.
     *   cards     = sums over non-rejected requests, in integer paise.
     * --------------------------------------------------------------- */
    async rmMonthRefunds(req, res, next) {
        try {
            const rm = await requireRm(req, next);
            if (!rm) return;

            const { error, value } = Joi.object({
                limit: Joi.number().integer().min(1).max(200).default(15),
            }).validate(req.query);
            if (error) return next(error);

            const w = monthWindows();
            const rows = await getData(
                `SELECT rr.refund_request_id, rr.order_id, ot.order_custom_id, rr.status AS request_status,
                        rr.requested_datetime, rr.refundable_amount,
                        (ot.addedPartnerID IS NOT NULL) AS is_partner,
                        TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS client_name,
                        u.username AS client_username,
                        sd.company_name,
                        (SELECT IFNULL(SUM(pt.amount), 0) FROM payment_transactions pt
                          WHERE pt.order_id = rr.order_id AND pt.am_status = 'RECEVIED') AS live_received,
                        (SELECT IFNULL(SUM(rt.amount), 0) FROM refund_transactions rt
                          WHERE rt.refund_request_id = rr.refund_request_id AND rt.status = 'REFUNDED') AS refunded
                 FROM refund_requests rr
                 JOIN order_transactions ot ON ot.order_id = rr.order_id
                 JOIN users u ON u.user_id = ot.user_id
                 LEFT JOIN users p ON p.user_id = ot.addedPartnerID
                 JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
                 WHERE ot.transaction_type = 'BUY'
                   AND ${OWNER_RM} = ${Number(rm.user_id)}
                   AND rr.requested_datetime >= '${w.start}' AND rr.requested_datetime < '${w.next}'
                 ORDER BY rr.requested_datetime DESC, rr.refund_request_id DESC`,
                next
            );

            const toC = refundHelper.toCents;
            const fromC = refundHelper.fromCents;
            let requestedC = 0;
            let refundedC = 0;
            let pendingC = 0;

            const list = (rows || []).map((r) => {
                const status = r.request_status;
                const active = status === 'Pending' || status === 'Accepted';
                const stored = r.refundable_amount !== null && r.refundable_amount !== undefined;
                let reqC = null;
                let live = false;
                if (stored) reqC = toC(r.refundable_amount);
                else if (active) { reqC = toC(r.live_received); live = true; }
                const refC = toC(r.refunded);
                const penC = active ? Math.max(0, (reqC || 0) - refC) : 0;

                if (status !== 'Rejected') {
                    requestedC += reqC || 0;
                    refundedC += refC;
                    pendingC += penC;
                }

                let statusLabel = status;
                if (status === 'Accepted') {
                    // fully paid out but the request not yet closed (trigger lag) reads as Refunded
                    statusLabel = refC > 0 ? (penC > 0 ? 'Partially Refunded' : 'Refunded') : 'Accepted';
                } else if (status === 'Completed') statusLabel = 'Refunded';

                return {
                    refund_request_id: r.refund_request_id,
                    order_id: r.order_id,
                    order_custom_id: r.order_custom_id,
                    client_name: r.client_name || r.client_username || '-',
                    is_partner: !!num(r.is_partner),
                    company_name: r.company_name,
                    requested_datetime: r.requested_datetime,
                    requested_amount: reqC === null ? null : fromC(reqC),
                    amount_is_live: live,
                    refunded_amount: fromC(refC),
                    pending_amount: fromC(penC),
                    request_status: status,
                    status_label: statusLabel,
                };
            });

            return res.json({
                success: true,
                data: {
                    month_label: w.label,
                    total: list.length,
                    cards: {
                        requested: fromC(requestedC),
                        refunded: fromC(refundedC),
                        pending: fromC(pendingC),
                    },
                    rows: list.slice(0, Number(value.limit)),
                },
            });
        } catch (error) {
            next(error);
        }
    },
};

/* The Contest's SQL pieces, shared read-only with the Admin target history (rmTargetController) so the
 * achieved amount there is computed by exactly the same conditions. */
export const CONTEST_SQL = Object.freeze({
    FROM_ORDERS,
    OWNER_RM,
    ELIGIBLE,
    COUNT_ELIGIBLE,
    VALUE_ELIGIBLE,
    CREATED_IST,
    BUCKET,
    COMPLETED: `ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'`,
    COMPLETION_DATE_IST: `IFNULL(ot.st_datetime, ${CREATED_IST})`,
});

export default dashboardController;
