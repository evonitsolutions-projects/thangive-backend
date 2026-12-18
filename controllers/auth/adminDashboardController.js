import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import refundHelper from '../../helper/refundHelper.js';
import { CONTEST_SQL as S } from './dashboardController.js';
import { loadRms, buildLine } from './rmTargetController.js';
import { loadTargetRows, currentIstMonth, monthLabel } from '../../helper/rmTargetHelper.js';
import { loadPartnerRows } from './accountsDashboardController.js';
import { inventoryRows } from './stockReportsController.js';
import { toUnits, fromUnits } from '../../helper/stockInventoryHelper.js';

/*
 * Admin Dashboard APIs (all GET /dashboard/admin/*, ADMIN only, read only; nothing is written).
 *
 * This controller only aggregates. The rules are the ones already used elsewhere:
 *   Business         completed orders (RM, AM and ST COMPLETED), BUY with the OTHER advisor
 *                    (advisor_id 2), mark-as-sold SELL and cancelled orders excluded. An order is dated by
 *                    its latest valid RM / AM / ST completion time (IST).
 *   RM targets       current IST month; targets as the Admin RM Targets page, achievement credited
 *                    by order_transactions.revenue_rm_id only (no owner or assignment fallback).
 *   Mark as sold     the rows the Admin Mark As Sold page can show; "our price" is the website price
 *                    (stock_price.today_prices) in force on the sale date.
 *   Partner business and commission  accountsDashboardController.loadPartnerRows (net commission), limited
 *                    to the orders counted as Business in the period, so it uses the same date and exclusions.
 *   Inventory        stockReportsController.inventoryRows (same figures as the Stock Inventory Report).
 *   Open orders      the RM dashboard stage rules, company wide.
 * Period filter: IST calendar month, quarter or year. Current-state figures (open orders, pending
 * actions, outstanding refunds, sales awaiting verification, inventory) ignore it.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (v) => Number(v || 0);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const NAME = (a) => `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${a}.first_name, ${a}.middle_name, ${a}.last_name)), ''), ${a}.username)`;
const IST = (col) => `CONVERT_TZ(${col}, '+00:00', '+05:30')`;
const VALUE = `(ot.price_per_share * ot.quantity)`;

const istNow = (now = Date.now()) => new Date(now + IST_OFFSET_MS);
const stamp = (y, m0) => {
    const x = new Date(Date.UTC(y, m0, 1));
    return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-01 00:00:00`;
};

/** IST calendar window [start, end) of the selected period. */
export function periodWindow(period, now = Date.now()) {
    const d = istNow(now);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    if (period === 'year') return { period, start: stamp(y, 0), end: stamp(y + 1, 0), label: String(y) };
    if (period === 'quarter') {
        const q = Math.floor(m / 3) * 3;
        return { period, start: stamp(y, q), end: stamp(y, q + 3), label: `${MONTHS[q]} - ${MONTHS[q + 2]} ${y}` };
    }
    return { period: 'month', start: stamp(y, m), end: stamp(y, m + 1), label: monthLabel(y, m + 1) };
}

const periodKey = Joi.string().valid('month', 'quarter', 'year').default('month');
const pageKey = Joi.number().integer().min(1).default(1);
const perPageKey = (def) => Joi.number().integer().min(1).max(50).default(def);

async function requireAdmin(req, next) {
    const actor = await refundHelper.getActor(req.user?._id, next);
    if (!actor || actor.user_type !== 'ADMIN') {
        next(new CustomErrorHandler(403, 'Only an Admin can open the Admin dashboard'));
        return null;
    }
    return actor;
}

/** Common wrapper: Admin check, query validation, one JSON shape. */
function handler(shape, work) {
    return async (req, res, next) => {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object(shape).validate(req.query);
            if (error) return next(error);
            const query = async (sql) => (await getData(sql, next)) || [];
            const data = await work(value, query, next);
            return res.json({ success: true, data });
        } catch (error) {
            next(error);
        }
    };
}

const paginate = (list, page, perPage) => {
    const totalPages = Math.max(1, Math.ceil(list.length / perPage));
    const current = Math.min(page, totalPages);
    return { rows: list.slice((current - 1) * perPage, current * perPage), page: current, total: list.length, total_pages: totalPages };
};

const sumBy = (list, key) => round2(list.reduce((s, r) => s + num(r[key]), 0));
const percent = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

/* ---------------- business (completed orders) ---------------- */
const BUSINESS_WHERE = `${S.ELIGIBLE} AND ${S.COUNT_ELIGIBLE} AND ${S.COMPLETED}
    AND NOT (ot.transaction_type = 'BUY' AND ot.advisor_id = 2)`;

/**
 * The date an order was completed: the latest of its RM, AM and ST timestamps (entered as IST). A missing,
 * zero or future-dated value is not valid and is ignored; with none valid the creation time (IST) is used.
 */
export function completionDateSql(now = Date.now()) {
    const tomorrow = `${istNow(now + 86400000).toISOString().slice(0, 10)} 00:00:00`;
    const none = `CAST('1000-01-01 00:00:00' AS DATETIME)`;
    const valid = (col) => `COALESCE(CASE WHEN ${col} > '1970-01-01 00:00:00' AND ${col} < '${tomorrow}' THEN ${col} END, ${none})`;
    const latest = `GREATEST(${['ot.rm_datetime', 'ot.am_datetime', 'ot.st_datetime'].map(valid).join(', ')})`;
    return `IFNULL(NULLIF(${latest}, ${none}), ${S.CREATED_IST})`;
}

const completedIn = (w) => {
    const date = completionDateSql();
    return `${date} >= '${w.start}' AND ${date} < '${w.end}'`;
};

async function businessTotals(w, query) {
    const [r = {}] = await query(
        `SELECT COUNT(*) AS orders,
                IFNULL(SUM(${S.VALUE_ELIGIBLE}), 0) AS total,
                IFNULL(SUM(CASE WHEN ot.transaction_type = 'BUY' THEN ${S.VALUE_ELIGIBLE} ELSE 0 END), 0) AS buy,
                IFNULL(SUM(CASE WHEN ot.transaction_type = 'SELL' THEN ${S.VALUE_ELIGIBLE} ELSE 0 END), 0) AS sell
         ${S.FROM_ORDERS}
         WHERE ${BUSINESS_WHERE} AND ${completedIn(w)}`
    );
    return { orders: num(r.orders), total: round2(r.total), buy: round2(r.buy), sell: round2(r.sell) };
}

/* ---------------- open orders ---------------- */
/* The order's own origin, never the client's current RM assignment. */
const SOURCE = `CASE
    WHEN ot.addedPartnerID IS NOT NULL OR ot.origin_type IN ('PARTNER_RM_VERIFIED', 'PARTNER_ON_BEHALF') THEN 'PARTNER'
    WHEN ot.origin_type = 'RM_DIRECT' THEN 'RM'
    WHEN ot.origin_type = 'SELF' THEN 'USER'
    WHEN ot.origin_type = 'ADMIN' THEN 'ADMIN'
    WHEN au.user_type = 'RM' THEN 'RM'
    ELSE 'USER'
END`;
const OPEN_BUCKETS = ['PENDING', 'APPROVED', 'PAYMENT_PENDING', 'SHARE_TRANSFER'];

function stageLabel(bucket, type) {
    if (bucket === 'PENDING') return 'Pending approval';
    if (bucket === 'APPROVED') return 'Approved';
    if (bucket === 'PAYMENT_PENDING') return type === 'SELL' ? 'Payout pending' : 'Payment pending';
    return type === 'SELL' ? 'Share debit' : 'Share transfer';
}

/** Whole IST days between a date-time string (IST) and today. */
export function daysOpen(createdIst, now = Date.now()) {
    const day = String(createdIst || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return 0;
    const today = istNow(now).toISOString().slice(0, 10);
    return Math.max(0, Math.round((Date.parse(today) - Date.parse(day)) / 86400000));
}

async function loadOpenOrders(query) {
    const rows = await query(
        `SELECT x.* FROM (
            SELECT ot.order_id, ot.order_custom_id, ot.transaction_type, ot.quantity, ot.price_per_share, ${VALUE} AS order_value,
                   DATE_FORMAT(${S.CREATED_IST}, '%Y-%m-%d %H:%i:%s') AS created_ist,
                   ${NAME('u')} AS client_name, ${NAME('p')} AS partner_name, ${NAME('au')} AS added_name,
                   sd.company_name, ${SOURCE} AS source, ${S.BUCKET} AS bucket
            ${S.FROM_ORDERS}
            LEFT JOIN users au ON au.user_id = ot.addedUserId
            LEFT JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
            WHERE ${S.COUNT_ELIGIBLE} AND IFNULL(ot.markAsSold, 0) <> 1
         ) x
         WHERE x.bucket IN (${OPEN_BUCKETS.map((b) => `'${b}'`).join(', ')})
         ORDER BY x.order_id DESC`
    );
    return rows.map((r) => ({
        order_id: r.order_id,
        order_custom_id: r.order_custom_id,
        source: r.source,
        source_name: r.source === 'PARTNER' ? r.partner_name || '-' : r.source === 'USER' ? 'Direct' : r.added_name || '-',
        client_name: r.client_name || '-',
        company_name: r.company_name || '-',
        transaction_type: r.transaction_type,
        quantity: num(r.quantity),
        price: num(r.price_per_share),
        value: round2(r.order_value),
        stage: stageLabel(r.bucket, r.transaction_type),
        days_open: daysOpen(r.created_ist),
    }));
}

function sourceCard(list) {
    return {
        count: list.length,
        value: sumBy(list, 'value'),
        buy: list.filter((r) => r.transaction_type === 'BUY').length,
        sell: list.filter((r) => r.transaction_type === 'SELL').length,
        over_3_days: list.filter((r) => r.days_open > 3).length,
    };
}

/* ---------------- refunds ---------------- */
async function loadRefunds(w, query) {
    return query(
        `SELECT rr.refund_request_id, rr.status, rr.refundable_amount, ot.order_id, ot.order_custom_id, ot.transaction_type,
                DATE_FORMAT(rr.requested_datetime, '%Y-%m-%d %H:%i:%s') AS requested_at,
                ${NAME('u')} AS client_name, ${NAME('rm')} AS rm_name, sd.company_name,
                (SELECT IFNULL(SUM(pt.amount), 0) FROM payment_transactions pt
                  WHERE pt.order_id = rr.order_id AND pt.am_status = 'RECEVIED') AS received,
                (SELECT IFNULL(SUM(rt.amount), 0) FROM refund_transactions rt
                  WHERE rt.refund_request_id = rr.refund_request_id AND rt.status = 'REFUNDED') AS refunded,
                (SELECT COUNT(*) FROM refund_transactions rt2
                  WHERE rt2.refund_request_id = rr.refund_request_id AND rt2.status = 'REFUNDED'
                    AND rt2.refund_Datetime >= '${w.start}' AND rt2.refund_Datetime < '${w.end}') AS paid_in_period
         FROM refund_requests rr
         JOIN order_transactions ot ON ot.order_id = rr.order_id
         JOIN users u ON u.user_id = ot.user_id
         LEFT JOIN users p ON p.user_id = ot.addedPartnerID
         LEFT JOIN users rm ON rm.user_id = ${S.OWNER_RM}
         LEFT JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
         WHERE rr.status <> 'Rejected'
         ORDER BY rr.requested_datetime DESC, rr.refund_request_id DESC`
    );
}

/**
 * One refund request, amounts in integer paise so partial slots add up exactly. It belongs to the period
 * view when it is still outstanding (whatever its age), was requested in the period, or was paid in it.
 */
export function shapeRefund(r, w) {
    const open = r.status === 'Pending' || r.status === 'Accepted';
    const stored = r.refundable_amount === null || r.refundable_amount === undefined ? null : Math.round(num(r.refundable_amount) * 100);
    const refunded = Math.round(num(r.refunded) * 100);
    const requested = stored ?? (open ? Math.round(num(r.received) * 100) : refunded);
    const pending = open ? Math.max(0, requested - refunded) : 0;
    const settled = !open || (pending === 0 && refunded > 0);
    const inSet = !settled
        || (r.requested_at >= w.start && r.requested_at < w.end)
        || num(r.paid_in_period) > 0;
    const status = settled ? 'Processed' : refunded > 0 ? 'Partially refunded' : 'Pending refund';
    return { inSet, settled, requested, refunded, pending, status };
}

/* ---------------- mark as sold ---------------- */
const SALE_DATE = `ot.trasaction_date`;
/* Same visibility as the Admin Mark As Sold page (GET /stockOrderList): THANGIV advisor, not
 * cancelled, and the order's client, stock, broker and a stock price row exist. */
const SOLD_FROM = `FROM order_transactions ot
    JOIN users u ON u.user_id = ot.user_id
    JOIN stock_details sd ON sd.stock_details_id = ot.stock_details_id
    JOIN broker br ON br.broker_id = ot.broker_id`;
const SOLD_WHERE = `ot.transaction_type = 'SELL' AND ot.markAsSold = 1 AND ot.advisor_id = 1
    AND ot.cancellation_status <> 'COMPLETED'
    AND EXISTS (SELECT 1 FROM stock_price any_price WHERE any_price.stock_details_id = ot.stock_details_id)`;
/* The website price in force on the sale date: never a later (or today's) price. */
const OUR_PRICE = `(SELECT sp.today_prices FROM stock_price sp
    WHERE sp.stock_details_id = ot.stock_details_id AND sp.present_date IS NOT NULL
      AND DATE(sp.present_date) <= DATE(${SALE_DATE}) AND sp.today_prices > 0
    ORDER BY sp.present_date DESC, sp.stock_price_id DESC LIMIT 1)`;

/** ((sold - ours) / ours) x 100, or null when there is no usable comparison price. */
export function priceDifference(sold, our) {
    const o = Number(our);
    if (our === null || our === undefined || !Number.isFinite(o) || o <= 0) return null;
    return ((Number(sold) - o) / o) * 100;
}

async function loadSold(statusWhere, query) {
    const rows = await query(
        `SELECT ot.order_id, ot.order_custom_id, ot.quantity, ot.price_per_share, ${VALUE} AS value,
                DATE_FORMAT(${SALE_DATE}, '%Y-%m-%d') AS sale_date,
                ${NAME('u')} AS client_name, sd.company_name, br.broker_name, ${OUR_PRICE} AS our_price
         ${SOLD_FROM}
         WHERE ${SOLD_WHERE} AND ${statusWhere}
         ORDER BY ${SALE_DATE} DESC, ot.order_id DESC`
    );
    return rows.map((r) => {
        const difference = priceDifference(r.price_per_share, r.our_price);
        return {
            order_id: r.order_id,
            order_custom_id: r.order_custom_id,
            client_name: r.client_name || '-',
            company_name: r.company_name || '-',
            quantity: num(r.quantity),
            sold_to: r.broker_name || '-',
            sold_price: num(r.price_per_share),
            our_price: difference === null ? null : num(r.our_price),
            difference_pct: difference,
            value: round2(r.value),
            sale_date: r.sale_date,
        };
    });
}

async function pendingSoldCount(query) {
    const [r = {}] = await query(
        `SELECT COUNT(*) AS c ${SOLD_FROM} WHERE ${SOLD_WHERE} AND ot.markAsSoldStatus = 'PENDING'`
    );
    return num(r.c);
}

/** Sales of the period (pending and verified): count, value and the average price difference. */
async function soldTotals(w, query) {
    const rows = await loadSold(
        `ot.markAsSoldStatus IN ('PENDING', 'APPROVED') AND ${SALE_DATE} >= '${w.start}' AND ${SALE_DATE} < '${w.end}'`,
        query
    );
    const compared = rows.filter((r) => r.difference_pct !== null);
    return {
        count: rows.length,
        value: sumBy(rows, 'value'),
        compared: compared.length,
        average_difference_pct: compared.length
            ? round2(compared.reduce((a, r) => a + r.difference_pct, 0) / compared.length)
            : null,
    };
}

/* ---------------- RM targets (current IST month) ---------------- */
/** Completed business of the month per revenue RM; orders without revenue_rm_id credit nobody. */
async function revenueByRm(cur, query) {
    const rows = await query(
        `SELECT ot.revenue_rm_id AS rm_id, IFNULL(SUM(${S.VALUE_ELIGIBLE}), 0) AS achieved
         ${S.FROM_ORDERS}
         WHERE ${BUSINESS_WHERE} AND ot.revenue_rm_id IS NOT NULL AND ${completedIn(periodWindow('month'))}
         GROUP BY ot.revenue_rm_id`
    );
    const ym = `${cur.year}-${pad(cur.month)}`;
    return Object.fromEntries(rows.map((r) => [`${Number(r.rm_id)}|${ym}`, { achieved: round2(r.achieved) }]));
}

async function rmTargets(next) {
    const query = async (sql) => (await getData(sql, next)) || [];
    const cur = currentIstMonth();
    const daysInMonth = new Date(Date.UTC(cur.year, cur.month, 0)).getUTCDate();
    const day = istNow().getUTCDate();
    const expected = percent(day, daysInMonth);
    const rms = (await loadRms(false, next)).filter((r) => r.active);
    const byRm = await loadTargetRows(null, cur.year, cur.month, next);
    const achieved = await revenueByRm(cur, query);
    const rows = rms
        .map((rm) => {
            const line = buildLine(rm, cur.year, cur.month, byRm[rm.rm_id], achieved);
            const status = line.qualified ? 'Achieved' : line.percentage >= expected ? 'On track' : 'Behind';
            return {
                rm_id: line.rm_id, rm_name: line.rm_name, target: line.target, target_source: line.target_source,
                achieved: line.achieved, percentage: line.percentage, status,
            };
        })
        .sort((a, b) => b.percentage - a.percentage || a.rm_name.localeCompare(b.rm_name));
    const target = sumBy(rows, 'target');
    const done = sumBy(rows, 'achieved');
    const countOf = (s) => rows.filter((r) => r.status === s).length;
    return {
        month_label: monthLabel(cur.year, cur.month),
        day,
        days_in_month: daysInMonth,
        expected_percentage: expected,
        team: {
            target,
            achieved: done,
            percentage: percent(done, target),
            achieved_count: countOf('Achieved'),
            on_track_count: countOf('On track'),
            behind_count: countOf('Behind'),
        },
        rows,
    };
}

/* ---------------- partner business ---------------- */
/** The partner orders among the period's Business orders, attributed by the order's addedPartnerID. */
async function partnerBusiness(w, next) {
    const counted = (await getData(
        `SELECT ot.order_id ${S.FROM_ORDERS}
         WHERE ot.addedPartnerID IS NOT NULL AND ${BUSINESS_WHERE} AND ${completedIn(w)}`,
        next
    )) || [];
    const inPeriod = new Set(counted.map((r) => Number(r.order_id)));
    const all = await loadPartnerRows(next);
    const byPartner = new Map();
    all.forEach((r) => {
        if (!inPeriod.has(Number(r.order_id))) return;
        const p = byPartner.get(r.partner_id) || {
            partner_id: r.partner_id, partner_name: r.partner_name || '-', buy: 0, sell: 0, total: 0,
            orders: 0, commission: 0, pending: 0, unestimated: 0,
        };
        p.orders += 1;
        p.total += r.business;
        if (r.transaction_type === 'BUY') p.buy += r.business;
        else p.sell += r.business;
        if (r.commission === null) p.unestimated += 1;
        else {
            p.commission += r.commission;
            if (!r.paid) p.pending += r.commission;
        }
        byPartner.set(r.partner_id, p);
    });
    const rows = [...byPartner.values()]
        .map((p) => ({ ...p, buy: round2(p.buy), sell: round2(p.sell), total: round2(p.total), commission: round2(p.commission), pending: round2(p.pending) }))
        .sort((a, b) => b.total - a.total || a.partner_name.localeCompare(b.partner_name));
    const totals = {};
    ['buy', 'sell', 'total', 'orders', 'commission', 'pending', 'unestimated'].forEach((k) => { totals[k] = sumBy(rows, k); });
    return { rows, totals };
}

/* ---------------- inventory and valuation ---------------- */
const units = (s) => {
    if (s === null || s === undefined || s === '') return 0n;
    const t = String(s);
    const neg = t.startsWith('-');
    const u = toUnits(neg ? t.slice(1) : t, { allowZero: true }) ?? 0n;
    return neg ? -u : u;
};
const signed = (u) => (u < 0n ? '-' : '') + fromUnits(u < 0n ? -u : u);
const divRound = (a, b) => (a * 2n + b) / (b * 2n); // both non-negative

/** Value at the weighted average price of the confirmed vendor purchases; null when there is no purchase. */
export function valueStock(availableUnits, purchaseValue, purchaseQty) {
    const value = units(purchaseValue);
    const qty = units(purchaseQty);
    if (qty <= 0n) return { avg_price: null, value: null };
    const available = availableUnits > 0n ? availableUnits : 0n;
    const paise = divRound(available * value, qty * 100n);
    return { avg_price: fromUnits(divRound(value * 10000n, qty)), value: fromUnits(paise * 100n) };
}

const adminDashboardController = {
    /* Summary cards and pending actions */
    adminSummary: handler({ period: periodKey }, async (value, query, next) => {
        const w = periodWindow(value.period);
        const business = await businessTotals(w, query);
        const partner = await partnerBusiness(w, next);
        const sold = await soldTotals(w, query);
        const soldPending = await pendingSoldCount(query);

        const [users = {}] = await query(
            `SELECT COUNT(*) AS total,
                    IFNULL(SUM(${IST('created_at')} >= '${w.start}' AND ${IST('created_at')} < '${w.end}'), 0) AS added,
                    IFNULL(SUM(IFNULL(assign_to, 0) = 0), 0) AS unassigned
             FROM users WHERE user_type = 'user' AND is_deleted = 0 AND is_verified = 1`
        );
        // same rule as the Partner Requests page: any KYC document or the agreement not yet Verified
        const [partners = {}] = await query(
            `SELECT COUNT(DISTINCT u.user_id) AS total,
                    COUNT(DISTINCT CASE WHEN COALESCE(f.aadhar_status, '') <> 'Verified'
                        OR COALESCE(f.pan_status, '') <> 'Verified'
                        OR COALESCE(f.cmr_status, '') <> 'Verified'
                        OR COALESCE(f.stamp_signature_status, '') <> 'Verified'
                        OR COALESCE(f.franchise_status, '') <> 'Verified' THEN u.user_id END) AS kyc_pending,
                    COUNT(DISTINCT CASE WHEN IFNULL(COALESCE(u.partner_rm_id, u.assign_to), 0) = 0 THEN u.user_id END) AS unassigned
             FROM users u
             LEFT JOIN partner_financial_details f ON f.user_id = u.user_id AND IFNULL(f.is_deleted, 0) = 0
             WHERE u.user_type = 'PARTNER' AND u.is_deleted = 0 AND u.is_verified = 1`
        );
        const today = istNow().toISOString().slice(0, 10);
        const [price = {}] = await query(
            `SELECT DATE_FORMAT(MAX(present_date), '%Y-%m-%d') AS last_date
             FROM stock_price WHERE present_date < DATE_ADD('${today}', INTERVAL 1 DAY)`
        );
        const [contact = {}] = await query(
            `SELECT COUNT(*) AS open_count,
                    IFNULL(SUM(created_at < DATE_SUB(NOW(), INTERVAL 2 DAY)), 0) AS older
             FROM contact
             WHERE status NOT IN ('Resolved', 'Closed', 'Cancel', 'Not Relatable')`
        );
        const rm = await rmTargets(next);

        return {
            period: w.period,
            period_label: w.label,
            business,
            marked_as_sold: { ...sold, to_verify: soldPending },
            rm_target: { month_label: rm.month_label, ...rm.team },
            partner_business: {
                total: partner.totals.total,
                share_percentage: percent(partner.totals.total, business.total),
                commission: partner.totals.commission,
            },
            users: {
                total: num(users.total), new: num(users.added), partners: num(partners.total),
                unassigned: num(users.unassigned), unassigned_partners: num(partners.unassigned),
            },
            actions: {
                mark_as_sold_pending: soldPending,
                daily_price: { updated: price.last_date === today, last_date: price.last_date || null },
                contact_open: num(contact.open_count),
                contact_older_than_2_days: num(contact.older),
                partner_kyc_pending: num(partners.kyc_pending),
            },
        };
    }),

    /* Partner Orders (partner_stock_orders) of the current IST month, company-wide: every RM and partner, including unassigned.
       Same row shape, status buckets and month filter as the RM dashboard section. */
    adminPartnerOrders: handler({ limit: Joi.number().integer().min(1).max(200).default(15) }, async (value, query) => {
        const w = periodWindow('month');
        const inner = `
            SELECT pso.partener_order_id, pso.added_orderID, pso.order_type, pso.quantity, pso.price, pso.status, pso.created_at,
                   pp.client_firm_name, sd.company_name,
                   TRIM(CONCAT_WS(' ', u.first_name, u.middle_name, u.last_name)) AS partner_name
            FROM partner_stock_orders pso
            LEFT JOIN partner_prospects pp ON pp.partner_prospect_id = pso.partner_prospect_id
            LEFT JOIN stock_details sd ON sd.stock_details_id = pso.stock_details_id
            LEFT JOIN users u ON u.user_id = pso.user_id
            WHERE CONVERT_TZ(pso.created_at, '+00:00', '+05:30') >= '${w.start}'
              AND CONVERT_TZ(pso.created_at, '+00:00', '+05:30') < '${w.end}'`;
        const counts = await query(`SELECT x.status, COUNT(*) AS c FROM (${inner}) x GROUP BY x.status`);
        const rows = await query(`SELECT x.* FROM (${inner}) x ORDER BY x.created_at DESC, x.partener_order_id DESC LIMIT ${Number(value.limit)}`);
        const partners = await query(`SELECT COUNT(*) AS c FROM users u WHERE u.user_type = 'PARTNER' AND u.is_deleted = 0 AND u.is_verified = 1`);
        const buckets = { pending: 0, approved: 0, completed: 0, rejected: 0 };
        counts.forEach((c) => { const k = String(c.status || '').toLowerCase(); if (k in buckets) buckets[k] = num(c.c); });
        return {
            month_label: w.label,
            assigned_partners: num(partners[0]?.c),
            total: Object.values(buckets).reduce((a, n) => a + n, 0),
            buckets,
            rows: rows.map((r) => ({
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
        };
    }),

    adminOpenOrders: handler(
        { source: Joi.string().valid('all', 'rm', 'partner', 'user').default('all'), page: pageKey, per_page: perPageKey(8) },
        async (value, query) => {
            const all = await loadOpenOrders(query);
            const by = (s) => all.filter((r) => r.source === s);
            const list = value.source === 'all' ? all : by(value.source.toUpperCase());
            return {
                source: value.source,
                total: all.length,
                cards: { rm: sourceCard(by('RM')), partner: sourceCard(by('PARTNER')), user: sourceCard(by('USER')) },
                other: by('ADMIN').length,
                list: paginate(list, value.page, value.per_page),
            };
        }
    ),

    adminRefunds: handler({ period: periodKey }, async (value, query) => {
        const w = periodWindow(value.period);
        const rows = (await loadRefunds(w, query)).map((r) => ({ r, s: shapeRefund(r, w) })).filter((x) => x.s.inSet);
        const sum = (key) => rows.reduce((a, x) => a + x.s[key], 0) / 100;
        return {
            period_label: w.label,
            total: { amount: sum('requested'), count: rows.length },
            pending: { amount: sum('pending'), count: rows.filter((x) => !x.s.settled).length },
            completed: { amount: sum('refunded'), count: rows.filter((x) => x.s.settled).length },
            rows: rows.slice(0, 5).map(({ r, s }) => ({
                refund_request_id: r.refund_request_id,
                order_id: r.order_id,
                order_custom_id: r.order_custom_id,
                transaction_type: r.transaction_type,
                client_name: r.client_name || '-',
                company_name: r.company_name || '-',
                rm_name: r.rm_name || '-',
                amount: s.requested / 100,
                status: s.status,
                requested_at: r.requested_at,
            })),
        };
    }),

    adminMarkAsSold: handler(
        { period: periodKey, tab: Joi.string().valid('pending', 'verified').default('pending'), page: pageKey, per_page: perPageKey(5) },
        async (value, query) => {
            const w = periodWindow(value.period);
            // everything still awaiting verification stays listed; verified sales follow the period
            const where = value.tab === 'pending'
                ? `ot.markAsSoldStatus = 'PENDING'`
                : `ot.markAsSoldStatus = 'APPROVED' AND ${SALE_DATE} >= '${w.start}' AND ${SALE_DATE} < '${w.end}'`;
            const shaped = (await loadSold(where, query)).map((r) => ({
                ...r,
                difference_pct: r.difference_pct === null ? null : round2(r.difference_pct),
            }));
            return {
                tab: value.tab,
                period_label: w.label,
                to_verify: await pendingSoldCount(query),
                lost: await soldTotals(w, query),
                list: paginate(shaped, value.page, value.per_page),
            };
        }
    ),

    adminInventory: handler({ page: pageKey, per_page: perPageKey(8) }, async (value, query) => {
        const stocks = await inventoryRows({}, query);
        const purchases = await query(
            `SELECT stock_details_id, CAST(SUM(total_value) AS CHAR) AS value, CAST(SUM(quantity) AS CHAR) AS qty
             FROM vendor_stock_transactions
             WHERE txn_type = 'PURCHASE' AND status = 'RECEIVED'
             GROUP BY stock_details_id`
        );
        const byStock = new Map(purchases.map((p) => [Number(p.stock_details_id), p]));
        let inStock = 0;
        let unvalued = 0;
        let quantity = 0n;
        let total = 0n;
        const rows = [];
        for (const r of stocks) {
            const u = r._u;
            if (u.total === null) continue; // no inventory record
            const available = u.total;
            if (available === 0n && u.purchase === 0n && u.buy === 0n) continue; // never had any stock
            const p = byStock.get(Number(r.stock_details_id));
            const v = valueStock(available, p?.value, p?.qty);
            if (available > 0n) {
                inStock += 1;
                quantity += available;
                if (v.value === null) unvalued += 1;
                else total += units(v.value);
            }
            rows.push({
                stock_details_id: r.stock_details_id,
                stock_name: r.stock_name,
                purchased: signed(u.purchase),
                sold: signed(u.buy),
                available: signed(available),
                avg_price: v.avg_price,
                value: v.value,
            });
        }
        return {
            stocks_in_inventory: inStock,
            available_quantity: signed(quantity),
            inventory_value: signed(total),
            unvalued_stocks: unvalued,
            list: paginate(rows, value.page, value.per_page),
        };
    }),

    adminRmTargets: handler({}, async (value, query, next) => rmTargets(next)),

    adminPartnerBusiness: handler({ period: periodKey }, async (value, query, next) => {
        const w = periodWindow(value.period);
        return { period_label: w.label, ...(await partnerBusiness(w, next)) };
    }),

    adminTrend: handler({}, async (value, query) => {
        const w = periodWindow('year');
        const data = await query(
            `SELECT MONTH(${completionDateSql()}) AS m, ot.transaction_type AS t,
                    IFNULL(SUM(${S.VALUE_ELIGIBLE}), 0) AS v,
                    IFNULL(SUM(IF(ot.addedPartnerID IS NOT NULL, ${S.VALUE_ELIGIBLE}, 0)), 0) AS pv
             ${S.FROM_ORDERS}
             WHERE ${BUSINESS_WHERE} AND ${completedIn(w)}
             GROUP BY m, t`
        );
        const now = istNow();
        const months = MONTHS.slice(0, now.getUTCMonth() + 1).map((label, i) => ({ month: i + 1, label, buy: 0, sell: 0, total: 0, partner: 0 }));
        data.forEach((r) => {
            const m = months[num(r.m) - 1];
            if (!m) return;
            if (r.t === 'BUY') m.buy = round2(r.v);
            else m.sell = round2(r.v);
            m.partner = round2(m.partner + num(r.pv));
        });
        months.forEach((m) => { m.total = round2(m.buy + m.sell); });
        return { year: now.getUTCFullYear(), months };
    }),
};

export default adminDashboardController;
