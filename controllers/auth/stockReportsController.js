import Joi from 'joi';
import XLSX from 'xlsx';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import inv, { sqlStr, likeStr, toUnits, fromUnits } from '../../helper/stockInventoryHelper.js';
import { sectorName } from '../../helper/sectorSearch.js';

/*
 * Stock Inventory Report and Stock Transaction Report (Phase 5/6, ADMIN only, read only).
 *
 *   GET /stock-reports/inventory[/export]      one summary row per stock (purchase, client sell / buy,
 *                                              net adjustments, NSDL / CDSL / total available)
 *   GET /stock-reports/transactions[/export]   every individual stock_ledger movement
 *   GET /stock-reports/options                 stocks, vendors and Demat accounts for the filters
 *
 * The stock ledger is the only source: pending and cancelled vendor purchases never reach it. The role is read
 * from users.user_type of the token user, never from the request. Quantities are exact decimal strings (4 places)
 * and are summed with BigInt units; amounts are ROUND(price x quantity, 2) in the database. Nothing is written.
 */

const EXPORT_ROW_CAP = 50000;
const forbidden = (m) => new CustomErrorHandler(403, m);
const IST_NOW = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');

async function requireAdmin(req, next) {
    const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
    if (!actor || actor.user_type !== 'ADMIN') {
        next(forbidden('Only an Admin can open the stock inventory reports'));
        return null;
    }
    return actor;
}

/* ---------------- exact quantity helpers ---------------- */
const U = (s) => {
    if (s === null || s === undefined || s === '') return 0n;
    const str = String(s);
    const neg = str.startsWith('-');
    const t = toUnits(neg ? str.slice(1) : str, { allowZero: true });
    return neg ? -(t ?? 0n) : (t ?? 0n);
};
// "1.2957" or "150000.0000" -> exactly 2 decimals (half up); the database already rounds, this only fixes the format
const money2 = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const u = U(v);
    const rounded = ((u < 0n ? u - 50n : u + 50n) / 100n) * 100n;
    return fromUnits(rounded).slice(0, -2);
};
const S = (u) => (u < 0n ? '-' : '') + fromUnits(u < 0n ? -u : u);

/* ---------------- query validation ---------------- */
const dateStr = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).empty('');
const base = {
    page: Joi.number().integer().min(1).default(1),
    per_page: Joi.number().integer().min(1).max(100).default(10),
    search: Joi.string().trim().max(100).empty(''),
    from_date: dateStr,
    to_date: dateStr,
    broker_type: Joi.string().valid('NSDL', 'CDSL').empty(''),
    stock_details_id: Joi.number().integer().min(1).empty(''),
    format: Joi.string().valid('xlsx', 'json').default('xlsx'),
};
const TYPES = {
    OPENING: 'Opening Stock', VENDOR_PURCHASE: 'Vendor Purchase', CLIENT_BUY: 'Client BUY',
    CLIENT_SELL: 'Client SELL', ADJUSTMENT: 'Adjustment', REVERSAL: 'Reversal',
};
// manual Opening Stock is switched off: it is no longer a filter choice (a non-zero OPENING row, if one exists, still shows with its label)
const FILTER_TYPES = Object.keys(TYPES).filter((k) => k !== 'OPENING');
const SCHEMAS = {
    inventory: Joi.object(base),
    transactions: Joi.object({
        ...base,
        type: Joi.string().valid('ALL', ...FILTER_TYPES).empty('').default('ALL'),
        vendor_id: Joi.number().integer().min(1).empty(''),
        client: Joi.string().trim().max(100).empty(''),
        reference: Joi.string().trim().max(100).empty(''),
        stock: Joi.string().trim().max(100).empty(''),
    }),
};

function parse(key, req, next) {
    const { error, value } = SCHEMAS[key].validate(req.query, { abortEarly: true });
    if (error) { next(error); return null; }
    if (value.from_date && !inv.isRealDate(value.from_date)) { next(CustomErrorHandler.badRequest('From date is not a valid date')); return null; }
    if (value.to_date && !inv.isRealDate(value.to_date)) { next(CustomErrorHandler.badRequest('To date is not a valid date')); return null; }
    if (value.from_date && value.to_date && value.from_date > value.to_date) { next(CustomErrorHandler.badRequest('From date cannot be after To date')); return null; }
    return value;
}

const SIGNED = `(CASE WHEN l.direction = 'IN' THEN l.quantity ELSE -l.quantity END)`;
const sumIf = (cond, expr) => `CAST(COALESCE(SUM(CASE WHEN ${cond} THEN ${expr} ELSE 0 END), 0) AS CHAR)`;

/* ---------------- Stock Inventory Report ---------------- */
const INV_COLUMNS = [
    { key: 'sr_no', label: 'Sr. No.', type: 'number' },
    { key: 'stock_name', label: 'Stock Name', type: 'text' },
    { key: 'purchase', label: 'Vendor Purchase Quantity', type: 'qty_in' },
    { key: 'client_sell', label: 'Client SELL Quantity (Stock IN)', type: 'qty_in' },
    { key: 'client_buy', label: 'Client BUY Quantity (Stock OUT)', type: 'qty_out' },
    { key: 'net_adjustment', label: 'Net Adjustments / Reversals', type: 'qty_net' },
    { key: 'nsdl', label: 'NSDL Available', type: 'qty_na' },
    { key: 'cdsl', label: 'CDSL Available', type: 'qty_na' },
    { key: 'total', label: 'Total Available', type: 'qty_na' },
    { key: 'details', label: 'View Details', type: 'stocklink', pdf: false },
];

/** Grouped ledger sums for the stocks matching the filters (all of them: the stock count is small). */
export async function inventoryRows(f, getDataFn) {
    const from = f.from_date ? sqlStr(f.from_date) : null;
    const inPeriod = from ? `l.txn_date >= ${from}` : '1 = 1';
    const ledgerOn = [];
    if (f.to_date) ledgerOn.push(`l.txn_date <= ${sqlStr(f.to_date)}`);
    if (f.broker_type) ledgerOn.push(`l.broker_type = ${sqlStr(f.broker_type)}`);
    // every stock is listed (uninitialised ones too); retired stocks are dropped below unless they still hold inventory
    const where = ['1 = 1'];
    if (f.stock_details_id) where.push(`s.stock_details_id = ${Number(f.stock_details_id)}`);
    if (f.search) where.push(`(s.company_name LIKE ${likeStr(f.search)} OR s.script_name LIKE ${likeStr(f.search)} OR ${sectorName('s')} LIKE ${likeStr(f.search)})`);
    const rows = await getDataFn(
        `SELECT s.stock_details_id, s.company_name, s.script_name, s.is_deleted,
                ${from ? sumIf(`l.txn_date < ${from}`, SIGNED) : `CAST(0 AS CHAR)`} AS before_qty,
                ${sumIf(`l.source_type = 'OPENING' AND ${inPeriod}`, 'l.quantity')} AS opening_in,
                ${sumIf(`l.source_type = 'VENDOR_PURCHASE' AND ${inPeriod}`, 'l.quantity')} AS purchase_qty,
                ${sumIf(`l.source_type = 'CLIENT_SELL' AND ${inPeriod}`, 'l.quantity')} AS sell_qty,
                ${sumIf(`l.source_type = 'CLIENT_BUY' AND ${inPeriod}`, 'l.quantity')} AS buy_qty,
                ${sumIf(`l.source_type IN ('ADJUSTMENT','REVERSAL') AND ${inPeriod}`, SIGNED)} AS adj_qty,
                SUM(CASE WHEN l.source_type = 'VENDOR_PURCHASE' AND ${inPeriod} THEN 1 ELSE 0 END) AS purchase_rows,
                SUM(CASE WHEN l.source_type = 'REVERSAL' AND l.vst_id IS NOT NULL AND ${inPeriod} THEN 1 ELSE 0 END) AS reversal_rows,
                ${sumIf(`l.broker_type = 'NSDL'`, SIGNED)} AS nsdl_qty,
                SUM(CASE WHEN l.broker_type = 'NSDL' THEN 1 ELSE 0 END) AS nsdl_rows,
                ${sumIf(`l.broker_type = 'CDSL'`, SIGNED)} AS cdsl_qty,
                SUM(CASE WHEN l.broker_type = 'CDSL' THEN 1 ELSE 0 END) AS cdsl_rows
           FROM stock_details s
           LEFT JOIN stock_ledger l ON l.stock_details_id = s.stock_details_id${ledgerOn.length ? ' AND ' + ledgerOn.join(' AND ') : ''}
          WHERE ${where.join(' AND ')}
          GROUP BY s.stock_details_id, s.company_name, s.script_name, s.is_deleted
          ORDER BY s.company_name, s.stock_details_id`);
    const exNsdl = f.broker_type === 'CDSL', exCdsl = f.broker_type === 'NSDL'; // account left out by the Demat filter
    const out = [];
    for (const r of rows || []) {
        const opening = U(r.before_qty) + U(r.opening_in);
        const nsdl = exNsdl || !(Number(r.nsdl_rows) > 0) ? null : U(r.nsdl_qty);
        const cdsl = exCdsl || !(Number(r.cdsl_rows) > 0) ? null : U(r.cdsl_qty);
        const uninit = nsdl === null && cdsl === null;
        const total = uninit ? null : (nsdl ?? 0n) + (cdsl ?? 0n);
        // a retired (deleted) stock stays in the report only while it still holds inventory
        if (Number(r.is_deleted) === 1 && !f.stock_details_id && !(total !== null && total > 0n)) continue;
        out.push({
            stock_details_id: r.stock_details_id,
            stock_name: r.company_name,
            script_name: r.script_name || null,
            retired: Number(r.is_deleted) === 1,
            // confirmed vendor purchases in the period (a reversed purchase is no longer confirmed)
            purchase_count: Math.max(Number(r.purchase_rows || 0) - Number(r.reversal_rows || 0), 0),
            _u: { opening, purchase: U(r.purchase_qty), sell: U(r.sell_qty), buy: U(r.buy_qty), adj: U(r.adj_qty), nsdl, cdsl, total, exNsdl, exCdsl, uninit },
        });
    }
    return out;
}

function inventoryShape(list, offset = 0) {
    return list.map((r, i) => {
        const u = r._u;
        const q = (x) => (u.uninit ? null : S(x)); // uninitialised: no figures ("-"); a confirmed zero stays "0"
        return {
            sr_no: offset + i + 1,
            stock_details_id: r.stock_details_id,
            stock_name: r.stock_name,
            script_name: r.script_name,
            retired: r.retired,
            purchase_count: r.purchase_count,
                purchase: q(u.purchase),
            client_sell: q(u.sell),
            client_buy: q(u.buy),
            net_adjustment: q(u.adj),
            nsdl: u.exNsdl ? '-' : u.nsdl === null ? null : S(u.nsdl),
            cdsl: u.exCdsl ? '-' : u.cdsl === null ? null : S(u.cdsl),
            total: u.total === null ? null : S(u.total),
            details: r.stock_details_id,
        };
    });
}

function inventoryTotalRow(summary) {
    const v = (k) => summary.find((x) => x.key === k)?.value ?? null;
    return { sr_no: null, stock_name: 'Grand Total', purchase: v('purchase'), client_sell: v('client_sell'), client_buy: v('client_buy'),
        net_adjustment: v('net_adjustment'), nsdl: v('nsdl'), cdsl: v('cdsl'), total: v('total'), details: null };
}

function inventorySummary(list, brokerType) {
    const t = { opening: 0n, purchase: 0n, sell: 0n, buy: 0n, adj: 0n, nsdl: 0n, cdsl: 0n, total: 0n };
    list.forEach((r) => {
        t.opening += r._u.opening; t.purchase += r._u.purchase; t.sell += r._u.sell; t.buy += r._u.buy; t.adj += r._u.adj;
        t.nsdl += r._u.nsdl ?? 0n; t.cdsl += r._u.cdsl ?? 0n; t.total += r._u.total ?? 0n;
    });
    return [
        { key: 'stocks', label: 'Stocks', type: 'number', value: list.length },
        { key: 'purchase', label: 'Vendor Purchase Quantity', type: 'qty', value: S(t.purchase) },
        { key: 'client_sell', label: 'Client SELL Quantity (Stock IN)', type: 'qty', value: S(t.sell) },
        { key: 'client_buy', label: 'Client BUY Quantity (Stock OUT)', type: 'qty', value: S(t.buy) },
        { key: 'net_adjustment', label: 'Net Adjustments / Reversals', type: 'qty', value: S(t.adj) },
        { key: 'nsdl', label: 'NSDL Available', type: 'qty', value: brokerType === 'CDSL' ? '-' : S(t.nsdl) },
        { key: 'cdsl', label: 'CDSL Available', type: 'qty', value: brokerType === 'NSDL' ? '-' : S(t.cdsl) },
        { key: 'total', label: 'Total Available', type: 'qty', value: S(t.total) },
    ];
}

const INV_NOTES = [
    'Vendor Purchase, Client SELL, Client BUY and Net Adjustments are the movements inside the selected dates.',
    'Available balances are closing balances as at the To date (or today when no To date is given), built from every movement up to that date. "Not initialised" means the account has no inventory record yet; a real zero is shown as 0.',
];

/* ---------------- Stock Transaction Report ---------------- */
const TX_COLUMNS = [
    { key: 'sr_no', label: 'Sr. No.', type: 'number' },
    { key: 'txn_date', label: 'Transaction Date', type: 'text' },
    { key: 'reference', label: 'Reference ID / Order ID', type: 'text' },
    { key: 'type_label', label: 'Transaction Type', type: 'text' },
    { key: 'stock_name', label: 'Stock Name', type: 'text' },
    { key: 'party_name', label: 'Vendor / Client Name', type: 'text' },
    { key: 'broker_type', label: 'Demat Account', type: 'text' },
    { key: 'price', label: 'Price Per Share', type: 'inr4' },
    { key: 'qty_in', label: 'Stock IN Quantity', type: 'qty_in' },
    { key: 'qty_out', label: 'Stock OUT Quantity', type: 'qty_out' },
    { key: 'value', label: 'Transaction Value', type: 'inr' },
];

function txWhere(f) {
    // movements of retired stocks stay visible; the internal zero initialisation rows are not history
    const w = ["NOT (l.source_type = 'OPENING' AND l.quantity = 0)"];
    if (f.type && f.type !== 'ALL') w.push(`l.source_type = ${sqlStr(f.type)}`);
    if (f.stock_details_id) w.push(`l.stock_details_id = ${Number(f.stock_details_id)}`);
    if (f.stock) w.push(`(s.company_name LIKE ${likeStr(f.stock)} OR s.script_name LIKE ${likeStr(f.stock)} OR ${sectorName('s')} LIKE ${likeStr(f.stock)})`);
    if (f.vendor_id) w.push(`((l.party_type = 'VENDOR' AND l.party_id = ${Number(f.vendor_id)}) OR v.vendor_id = ${Number(f.vendor_id)})`);
    if (f.client) w.push(`(l.party_type = 'CLIENT' AND l.party_name LIKE ${likeStr(f.client)})`);
    if (f.broker_type) w.push(`l.broker_type = ${sqlStr(f.broker_type)}`);
    if (f.from_date) w.push(`l.txn_date >= ${sqlStr(f.from_date)}`);
    if (f.to_date) w.push(`l.txn_date <= ${sqlStr(f.to_date)}`);
    if (f.reference) w.push(`COALESCE(l.reference, v.vst_custom_id) LIKE ${likeStr(f.reference)}`);
    if (f.search) {
        const s = likeStr(f.search);
        w.push(`(COALESCE(l.reference, v.vst_custom_id) LIKE ${s} OR s.company_name LIKE ${s} OR s.script_name LIKE ${s} OR ${sectorName('s')} LIKE ${s} OR COALESCE(l.party_name, vn.vendor_name) LIKE ${s})`);
    }
    return w.join(' AND ');
}
const TX_FROM = `FROM stock_ledger l
           JOIN stock_details s ON s.stock_details_id = l.stock_details_id
           LEFT JOIN vendor_stock_transactions v ON v.vst_id = l.vst_id
           LEFT JOIN vendors vn ON vn.vendor_id = v.vendor_id`;

async function txRows(f, getDataFn, limit, offset) {
    const rows = await getDataFn(
        `SELECT l.ledger_id, l.stock_details_id, DATE_FORMAT(l.txn_date, '%Y-%m-%d') AS txn_date,
                COALESCE(l.reference, v.vst_custom_id) AS reference, l.source_type, l.direction, s.company_name,
                COALESCE(l.party_name, vn.vendor_name) AS party_name, l.broker_type,
                CAST(l.quantity AS CHAR) AS qty, CAST(l.price_per_share AS CHAR) AS price,
                CASE WHEN l.price_per_share IS NULL THEN 1 ELSE 0 END AS price_null,
                CAST(ROUND(l.price_per_share * l.quantity, 2) AS CHAR) AS value
           ${TX_FROM}
          WHERE ${txWhere(f)}
          ORDER BY l.txn_date DESC, l.ledger_id DESC
          ${limit ? `LIMIT ${Number(limit)} OFFSET ${Number(offset || 0)}` : ''}`);
    return (rows || []).map((r, i) => {
        const hasPrice = !Number(r.price_null);
        return {
            sr_no: Number(offset || 0) + i + 1,
            ledger_id: r.ledger_id,
            stock_details_id: r.stock_details_id,
            txn_date: inv.dateOnly(r.txn_date),
            reference: r.reference || null,
            type: r.source_type,
            type_label: TYPES[r.source_type] || r.source_type,
            stock_name: r.company_name,
            party_name: r.party_name || null,
            broker_type: r.broker_type,
            price: hasPrice ? inv.normalizeQty(r.price) : null,
            qty_in: r.direction === 'IN' ? inv.normalizeQty(r.qty) : null,
            qty_out: r.direction === 'OUT' ? inv.normalizeQty(r.qty) : null,
            value: hasPrice ? money2(r.value) : null,
        };
    });
}

async function txSummary(f, getDataFn) {
    const rows = await getDataFn(
        `SELECT COUNT(*) AS n,
                CAST(COALESCE(SUM(CASE WHEN l.direction = 'IN' THEN l.quantity ELSE 0 END), 0) AS CHAR) AS in_qty,
                CAST(COALESCE(SUM(CASE WHEN l.direction = 'OUT' THEN l.quantity ELSE 0 END), 0) AS CHAR) AS out_qty,
                CAST(COALESCE(SUM(CASE WHEN l.direction = 'IN' AND l.price_per_share IS NOT NULL THEN ROUND(l.price_per_share * l.quantity, 2) ELSE 0 END), 0) AS CHAR) AS in_value,
                CAST(COALESCE(SUM(CASE WHEN l.direction = 'OUT' AND l.price_per_share IS NOT NULL THEN ROUND(l.price_per_share * l.quantity, 2) ELSE 0 END), 0) AS CHAR) AS out_value
           ${TX_FROM}
          WHERE ${txWhere(f)}`);
    const r = rows?.[0] || {};
    const inU = U(r.in_qty), outU = U(r.out_qty);
    const money = (x) => money2(x) ?? '0.00';
    const out = [
        { key: 'count', label: 'Transactions', type: 'number', value: Number(r.n || 0) },
        { key: 'in_qty', label: 'Total Stock IN Quantity', type: 'qty_in', value: S(inU) },
        { key: 'out_qty', label: 'Total Stock OUT Quantity', type: 'qty_out', value: S(outU) },
        { key: 'net_qty', label: 'Net Quantity (IN - OUT)', type: 'qty', value: S(inU - outU) },
        { key: 'in_value', label: 'Total Stock IN Value', type: 'inr', value: money(r.in_value) },
        { key: 'out_value', label: 'Total Stock OUT Value', type: 'inr', value: money(r.out_value) },
    ];
    // one stock selected: add its inventory position for the same period and account
    if (f.stock_details_id) {
        const [one] = await inventoryRows({ from_date: f.from_date, to_date: f.to_date, broker_type: f.broker_type, stock_details_id: f.stock_details_id }, getDataFn);
        const u = one?._u || { opening: 0n, purchase: 0n, sell: 0n, buy: 0n, adj: 0n, nsdl: null, cdsl: null, total: null };
        const na = (x, excluded) => (excluded ? '-' : x === null ? null : S(x));
        out.push(
            { key: 'inv_purchase', label: 'Vendor Purchase Quantity', type: 'qty', value: S(u.purchase) },
            { key: 'inv_sell', label: 'Client SELL Quantity', type: 'qty', value: S(u.sell) },
            { key: 'inv_buy', label: 'Client BUY Quantity', type: 'qty', value: S(u.buy) },
            { key: 'inv_adj', label: 'Net Adjustments / Reversals', type: 'qty', value: S(u.adj) },
            { key: 'inv_nsdl', label: 'NSDL Available', type: 'qty_na', value: na(u.nsdl, u.exNsdl) },
            { key: 'inv_cdsl', label: 'CDSL Available', type: 'qty_na', value: na(u.cdsl, u.exCdsl) },
            { key: 'inv_total', label: 'Total Available', type: 'qty_na', value: na(u.total) },
        );
    }
    return out;
}

/** Account-wise position of one stock for the same dates (NSDL, CDSL, Total). Available is null when not initialised. */
async function accountSummary(f, getDataFn) {
    const base = { from_date: f.from_date, to_date: f.to_date, stock_details_id: f.stock_details_id };
    const pick = async (broker_type) => {
        const [one] = await inventoryRows({ ...base, broker_type }, getDataFn);
        if (!one || one._u.uninit) return null;
        const u = one._u;
        const t = (x) => (x === null ? null : S(x));
        return { purchase: S(u.purchase), client_sell: S(u.sell), client_buy: S(u.buy), net_adjustment: S(u.adj), available: t(broker_type === 'NSDL' ? u.nsdl : broker_type === 'CDSL' ? u.cdsl : u.total), script_name: one.script_name, stock_name: one.stock_name };
    };
    const [nsdl, cdsl, total] = [await pick('NSDL'), await pick('CDSL'), await pick(undefined)];
    const info = total || nsdl || cdsl;
    return { stock_name: info?.stock_name ?? null, script_name: info?.script_name ?? null, nsdl, cdsl, total };
}

const TX_NOTES = [
    'Every row is a stock ledger movement. Pending and cancelled vendor purchases are not movements and never appear here.',
    'A client BUY that was split between NSDL and CDSL shows one row per account. Transaction Value = Price Per Share x Quantity, rounded to 2 decimals.',
];

/* ---------------- shared list / export plumbing ---------------- */
const DEFS = {
    inventory: { title: 'Stock Inventory Report', columns: INV_COLUMNS, notes: INV_NOTES },
    transactions: { title: 'Stock Transaction Report', columns: TX_COLUMNS, notes: TX_NOTES },
};

async function run(key, f, forExport, next) {
    const g = (sql) => getData(sql, next);
    if (key === 'inventory') {
        const all = await inventoryRows(f, g);
        const summary = inventorySummary(all, f.broker_type);
        if (forExport) {
            return { rows: inventoryShape(all.slice(0, EXPORT_ROW_CAP)), total: all.length, summary, truncated: all.length > EXPORT_ROW_CAP, total_row: inventoryTotalRow(summary) };
        }
        const offset = (f.page - 1) * f.per_page;
        return { rows: inventoryShape(all.slice(offset, offset + f.per_page), offset), total: all.length, summary, total_row: inventoryTotalRow(summary) };
    }
    const summary = await txSummary(f, g);
    const total = summary.find((s) => s.key === 'count').value;
    const sv = (k) => summary.find((x) => x.key === k)?.value ?? null;
    const total_row = { sr_no: null, txn_date: null, reference: null, type_label: 'Total (filtered)', stock_name: null, party_name: null, broker_type: null, price: null, qty_in: sv('in_qty'), qty_out: sv('out_qty'), value: null };
    const account_summary = f.stock_details_id ? await accountSummary(f, g) : null;
    if (forExport) {
        return { rows: await txRows(f, g, EXPORT_ROW_CAP, 0), total, summary, truncated: total > EXPORT_ROW_CAP, total_row, account_summary };
    }
    const offset = (f.page - 1) * f.per_page;
    return { rows: await txRows(f, g, f.per_page, offset), total, summary, total_row, account_summary };
}

const columnMeta = (def) => def.columns.map((c) => ({ key: c.key, label: c.label, type: c.type, pdf: c.pdf !== false }));
const appliedFilters = (f) => {
    const out = {};
    ['search', 'stock_details_id', 'stock', 'broker_type', 'type', 'vendor_id', 'client', 'reference', 'from_date', 'to_date'].forEach((k) => {
        if (f[k] !== undefined && f[k] !== null && f[k] !== '' && !(k === 'type' && f[k] === 'ALL')) out[k] = f[k];
    });
    return out;
};
const cellValue = (c, v) => {
    if (v === null || v === undefined || v === '' || v === '-') return '-';
    if (['inr', 'inr4', 'number', 'qty', 'qty_in', 'qty_out', 'qty_net', 'qty_na'].includes(c.type)) return Number(v);
    return v;
};

function workbook(def, f, result) {
    const aoa = [
        [def.title],
        [`Generated (IST): ${IST_NOW()}`, 'Role: ADMIN'],
        [`Filters: ${Object.keys(appliedFilters(f)).length ? Object.entries(appliedFilters(f)).map(([k, v]) => `${k} = ${v}`).join(', ') : 'none'}`],
        [result.truncated ? `Only the first ${EXPORT_ROW_CAP} of ${result.total} rows are exported.` : `Rows: ${result.rows.length}`],
        [],
        ['Summary'],
        ...result.summary.map((s) => [s.label, s.value === null || s.value === '-' ? '-' : (s.type === 'number' || s.type.startsWith('qty') || (s.type === 'inr' || s.type === 'inr4') ? Number(s.value) : s.value)]),
        [],
        def.columns.filter((c) => c.type !== 'stocklink').map((c) => c.label),
        ...result.rows.map((r) => def.columns.filter((c) => c.type !== 'stocklink').map((c) => cellValue(c, r[c.key]))),
        ...(result.total_row ? [def.columns.filter((c) => c.type !== 'stocklink').map((c) => (c.key === (def.columns[1].key) && c.key === 'stock_name' ? 'Grand Total' : cellValue(c, result.total_row[c.key])))] : []),
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, def.title.slice(0, 31));
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const listHandler = (key) => async (req, res, next) => {
    try {
        if (!(await requireAdmin(req, next))) return;
        const f = parse(key, req, next);
        if (!f) return;
        const def = DEFS[key];
        const result = await run(key, f, false, next);
        return res.json({
            success: true,
            data: {
                report: { key, title: def.title },
                columns: columnMeta(def),
                summary: result.summary,
                rows: result.rows,
                total_row: result.total_row || null,
                account_summary: result.account_summary || null,
                notes: def.notes,
                range: null,
                page: f.page,
                per_page: f.per_page,
                total: result.total,
                total_pages: Math.max(Math.ceil(result.total / f.per_page), 1),
                filters_applied: appliedFilters(f),
            },
        });
    } catch (e) { next(e); }
};

const exportHandler = (key) => async (req, res, next) => {
    try {
        if (!(await requireAdmin(req, next))) return;
        const f = parse(key, req, next);
        if (!f) return;
        const def = DEFS[key];
        const result = await run(key, f, true, next);
        if (f.format === 'json') {
            return res.json({
                success: true,
                data: {
                    report: { key, title: def.title },
                    generated_at: IST_NOW(),
                    role: 'ADMIN',
                    columns: columnMeta(def),
                    summary: result.summary,
                    rows: result.rows,
                    total_row: result.total_row || null,
                    account_summary: result.account_summary || null,
                    notes: def.notes,
                    range: null,
                    total: result.total,
                    truncated: !!result.truncated,
                    filters_applied: appliedFilters(f),
                },
            });
        }
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="stock-${key}-report.xlsx"`);
        return res.send(workbook(def, f, result));
    } catch (e) { next(e); }
};

const stockReportsController = {
    stockInventoryReport: listHandler('inventory'),
    stockInventoryExport: exportHandler('inventory'),
    stockTransactionsReport: listHandler('transactions'),
    stockTransactionsExport: exportHandler('transactions'),

    /* GET /stock-reports/options : dropdown data for the filters */
    async stockReportOptions(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const stocks = await getData(
                `SELECT DISTINCT s.stock_details_id AS id, s.company_name AS name
                   FROM stock_details s JOIN stock_ledger l ON l.stock_details_id = s.stock_details_id
                  ORDER BY s.company_name`, next);
            const vendors = await getData(`SELECT vendor_id AS id, vendor_name AS name FROM vendors ORDER BY vendor_name`, next);
            return res.json({
                success: true,
                data: {
                    role: 'ADMIN',
                    stocks: stocks || [],
                    vendors: vendors || [],
                    accounts: [{ id: 'NSDL', name: 'NSDL' }, { id: 'CDSL', name: 'CDSL' }],
                    types: FILTER_TYPES.map((id) => [id, TYPES[id]]).map(([id, name]) => ({ id, name })),
                },
            });
        } catch (e) { next(e); }
    },
};

export default stockReportsController;
