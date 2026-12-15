import { CustomErrorHandler } from '../service/index.js';
import inv from './stockInventoryHelper.js';

/*
 * Vendor Stock Purchase (Phase 4). Thangiv buys shares from a vendor into one of its own Demat accounts.
 *
 *   PENDING   : no inventory impact. May be edited or cancelled.
 *   RECEIVED  : confirmed. ONE ledger row (VENDOR_PURCHASE, IN) is inserted and the purchase becomes RECEIVED
 *               in the same database transaction. The database triggers move the balance.
 *   CANCELLED : only from PENDING. No inventory impact.
 *   REVERSED  : only from RECEIVED, with a mandatory reason. ONE ledger row (REVERSAL, OUT, same quantity) is
 *               inserted and the purchase becomes REVERSED in the same transaction; refused when the stock
 *               is no longer available (no negative inventory).
 *
 * Application code never writes a balance. Migration 035 is used as it is: the ledger trigger requires a
 * matching PENDING purchase for the VENDOR_PURCHASE row, and the purchase trigger requires the ledger row
 * before it accepts RECEIVED / REVERSED, which is why the order of the statements below matters.
 * Vendor Stock Sell is not implemented (txn_type SELL stays dormant and is never read or written).
 */

const err = (status, message, code) => {
    const e = new CustomErrorHandler(status, message);
    if (code) e.code = code;
    return e;
};

const int = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error('vendorPurchaseHelper: positive integer expected');
    return n;
};

const MAX_TOTAL_UNITS = 10n ** 20n; // total_value is DECIMAL(20,2): at most 18 integer digits (in 1e-2 units: 1e20)

/** Price: positive, at most 4 decimals, at most 14 integer digits (DECIMAL(18,4)). Returns 1e-4 units or null. */
export const priceUnits = (v) => inv.toUnits(v);

/**
 * Exact total = ROUND(price * quantity, 2), half away from zero like MySQL DECIMAL ROUND. Both inputs are
 * 1e-4 BigInt units, so the product is in 1e-8 units and one cent is 1e6 of them. Returns a string "123.45"
 * or null when it does not fit DECIMAL(20,2).
 */
export function totalValue(price, quantity) {
    const p = priceUnits(price);
    const q = inv.toUnits(quantity);
    if (p === null || q === null) return null;
    const cents = (p * q + 500000n) / 1000000n;
    if (cents >= MAX_TOTAL_UNITS) return null;
    const s = cents.toString().padStart(3, '0');
    return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

const cleanText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

const SELECT_ROW = `
    SELECT v.vst_id, v.vst_custom_id, v.vendor_id, vd.vendor_name, vd.vendor_custom_id, v.stock_details_id,
           s.company_name, s.script_name, DATE_FORMAT(v.txn_date, '%Y-%m-%d') AS txn_date,
           v.thangiv_broker_id, v.broker_type, CAST(v.price_per_share AS CHAR) AS price_per_share,
           CAST(v.quantity AS CHAR) AS quantity, CAST(v.total_value AS CHAR) AS total_value, v.status, v.remark,
           v.confirmed_by, v.confirmed_at, v.cancelled_by, v.cancelled_at, v.reversed_by, v.reversed_at,
           v.reversal_remark, v.created_by, v.updated_by, v.created_at, v.updated_on
      FROM vendor_stock_transactions v
      LEFT JOIN vendors vd ON vd.vendor_id = v.vendor_id
      LEFT JOIN stock_details s ON s.stock_details_id = v.stock_details_id`;

export function shapeRow(r) {
    if (!r) return null;
    return {
        ...r,
        txn_date: inv.dateOnly(r.txn_date),
        price_per_share: fixed(r.price_per_share, 4),
        quantity: inv.normalizeQty(r.quantity),
        total_value: fixed(r.total_value, 2),
    };
}

function fixed(v, d) {
    if (v === null || v === undefined) return null;
    const m = /^(-?\d+)(?:\.(\d+))?$/.exec(String(v).trim());
    if (!m) return String(v);
    return `${m[1]}.${(m[2] || '').padEnd(d, '0').slice(0, d)}`;
}

export async function getPurchase(tx, vstId, { lock = false } = {}) {
    const rows = await tx.getData(`${SELECT_ROW} WHERE v.vst_id = ${int(vstId)} AND v.txn_type = 'PURCHASE'${lock ? ' FOR UPDATE OF v' : ''}`);
    return rows?.length ? shapeRow(rows[0]) : null;
}

/** Validate and normalise the editable fields; checks vendor, stock, account and opening stock. */
async function validateFields(tx, f, now) {
    const vendorId = int(f.vendorId);
    const stockId = int(f.stockId);
    const brokerId = int(f.brokerId);
    if (!inv.isRealDate(f.txnDate)) throw err(422, 'Purchase Date must be a valid date (YYYY-MM-DD).');
    if (f.txnDate > inv.istToday(now)) throw err(422, 'Purchase Date cannot be in the future.');
    const price = priceUnits(f.price);
    if (price === null) throw err(422, 'Purchase Price Per Share must be greater than 0, with at most 4 decimals.');
    const qty = inv.toUnits(f.quantity);
    if (qty === null) throw err(422, 'Quantity must be greater than 0, with at most 4 decimals.');
    const total = totalValue(f.price, f.quantity);
    if (total === null) throw err(422, 'The Total Purchase Value is too large.');
    if (total === '0.00') throw err(422, 'The Total Purchase Value rounds to 0.00. Increase the price or quantity.');

    const vendor = await tx.getData(`SELECT vendor_id, vendor_name FROM vendors WHERE vendor_id = ${vendorId}`);
    if (!vendor?.length) throw err(404, 'Vendor not found');
    const stock = await tx.getData(`SELECT stock_details_id, company_name FROM stock_details WHERE stock_details_id = ${stockId} AND (is_deleted IS NULL OR is_deleted <> 1)`);
    if (!stock?.length) throw err(404, 'Stock not found');
    const acc = await tx.getData(`SELECT thangiv_broker_id, broker_type FROM thangiv_brokers WHERE thangiv_broker_id = ${brokerId}`);
    if (!acc?.length) throw err(404, 'Thangiv Demat account not found');

    await inv.ensureZeroInit(tx, { stockId });
    const init = await tx.getData(
        `SELECT DATE_FORMAT(opening_date, '%Y-%m-%d') AS opening_date FROM stock_inventory_init
          WHERE stock_details_id = ${stockId} AND thangiv_broker_id = ${brokerId}`);
    if (!init?.length) throw err(409, `Opening stock has not been entered for ${stock[0].company_name} in the ${acc[0].broker_type} account. Enter the opening stock first.`, 'NOT_INITIALISED');
    const opening = inv.dateOnly(init[0].opening_date);
    if (f.txnDate < opening) throw err(409, `Purchase Date cannot be before the opening date of this stock and account (${opening}).`, 'BEFORE_OPENING_DATE');

    return { vendorId, stockId, brokerId, brokerType: acc[0].broker_type, vendorName: vendor[0].vendor_name, txnDate: f.txnDate, price: inv.fromUnits(price), quantity: inv.fromUnits(qty), total, remark: cleanText(f.remark) || null };
}

/** Add a PENDING purchase (no inventory impact). */
export async function addPurchase(tx, f, actorId, now) {
    const v = await validateFields(tx, f, now);
    let r;
    try {
        r = await tx.insertData('INSERT INTO vendor_stock_transactions SET ?', {
            txn_type: 'PURCHASE', vendor_id: v.vendorId, stock_details_id: v.stockId, txn_date: v.txnDate,
            thangiv_broker_id: v.brokerId, broker_type: v.brokerType, price_per_share: v.price, quantity: v.quantity,
            total_value: v.total, status: 'PENDING', remark: v.remark, created_by: actorId, updated_by: actorId,
        });
    } catch (e) { throw inv.mapLedgerError(e); }
    return getPurchase(tx, r.insertId);
}

/** Edit a PENDING purchase only. */
export async function editPurchase(tx, vstId, f, actorId, now) {
    const cur = await getPurchase(tx, vstId, { lock: true });
    if (!cur) throw err(404, 'Purchase not found');
    if (cur.status !== 'PENDING') throw err(409, `A ${cur.status.toLowerCase()} purchase cannot be edited.`, 'NOT_PENDING');
    const v = await validateFields(tx, f, now);
    let r;
    try {
        r = await tx.getData(
            `UPDATE vendor_stock_transactions
                SET vendor_id = ${v.vendorId}, stock_details_id = ${v.stockId}, txn_date = ${inv.sqlStr(v.txnDate)},
                    thangiv_broker_id = ${v.brokerId}, broker_type = ${inv.sqlStr(v.brokerType)},
                    price_per_share = ${v.price}, quantity = ${v.quantity}, total_value = ${v.total},
                    remark = ${v.remark === null ? 'NULL' : inv.sqlStr(v.remark)}, updated_by = ${int(actorId)}
              WHERE vst_id = ${int(vstId)} AND txn_type = 'PURCHASE' AND status = 'PENDING'`);
    } catch (e) { throw inv.mapLedgerError(e); }
    if (!r || r.affectedRows !== 1) throw err(409, 'This purchase was changed by someone else. Reload and try again.', 'NOT_PENDING');
    return getPurchase(tx, vstId);
}

/** Cancel a PENDING purchase. */
export async function cancelPurchase(tx, vstId, actorId) {
    const cur = await getPurchase(tx, vstId, { lock: true });
    if (!cur) throw err(404, 'Purchase not found');
    if (cur.status === 'CANCELLED') throw err(409, 'This purchase is already cancelled.', 'ALREADY_CANCELLED');
    if (cur.status !== 'PENDING') throw err(409, 'Only a pending purchase can be cancelled. Reverse a received purchase instead.', 'NOT_PENDING');
    const r = await tx.getData(
        `UPDATE vendor_stock_transactions SET status = 'CANCELLED', cancelled_by = ${int(actorId)}, cancelled_at = NOW(6), updated_by = ${int(actorId)}
          WHERE vst_id = ${int(vstId)} AND txn_type = 'PURCHASE' AND status = 'PENDING'`);
    if (!r || r.affectedRows !== 1) throw err(409, 'This purchase was changed by someone else. Reload and try again.', 'NOT_PENDING');
    return getPurchase(tx, vstId);
}

/** Confirm share receipt: ledger IN row, then RECEIVED, in the caller's single transaction. */
export async function confirmReceipt(tx, vstId, actorId, now) {
    const cur = await getPurchase(tx, vstId, { lock: true }); // purchase row first, then the balance row (same order everywhere)
    if (!cur) throw err(404, 'Purchase not found');
    if (cur.status === 'RECEIVED') throw err(409, 'Share receipt has already been confirmed for this purchase.', 'ALREADY_CONFIRMED');
    if (cur.status !== 'PENDING') throw err(409, `A ${cur.status.toLowerCase()} purchase cannot be confirmed.`, 'NOT_PENDING');
    if (cur.txn_date > inv.istToday(now)) throw err(422, 'Purchase Date cannot be in the future.');

    const bal = await inv.lockBalance(tx, cur.stock_details_id, cur.thangiv_broker_id);
    if (!bal) throw err(409, `Opening stock has not been entered for ${cur.company_name} in the ${cur.broker_type} account.`, 'NOT_INITIALISED');
    if (cur.txn_date < bal.opening_date) throw err(409, `Purchase Date cannot be before the opening date of this stock and account (${bal.opening_date}).`, 'BEFORE_OPENING_DATE');

    const { ledger_id } = await inv.recordMovement(tx, {
        stock_details_id: cur.stock_details_id, thangiv_broker_id: cur.thangiv_broker_id, broker_type: cur.broker_type,
        direction: 'IN', source_type: 'VENDOR_PURCHASE', quantity: cur.quantity, price_per_share: cur.price_per_share,
        txn_date: cur.txn_date, vst_id: cur.vst_id, party_type: 'VENDOR', party_id: cur.vendor_id,
        party_name: cur.vendor_name, reference: cur.vst_custom_id, remark: cur.remark, created_by: actorId,
    });
    const r = await tx.getData(
        `UPDATE vendor_stock_transactions SET status = 'RECEIVED', confirmed_by = ${int(actorId)}, confirmed_at = NOW(6), updated_by = ${int(actorId)}
          WHERE vst_id = ${int(vstId)} AND txn_type = 'PURCHASE' AND status = 'PENDING'`);
    if (!r || r.affectedRows !== 1) throw err(409, 'This purchase was changed by someone else. Reload and try again.', 'ALREADY_CONFIRMED');
    return { purchase: await getPurchase(tx, vstId), ledger_id, balance_after: inv.normalizeQty(String((await inv.lockBalance(tx, cur.stock_details_id, cur.thangiv_broker_id)).quantity)) };
}

/** Reverse a RECEIVED purchase: ledger REVERSAL (OUT) row, then REVERSED, in the caller's single transaction. */
export async function reversePurchase(tx, vstId, reason, actorId, now) {
    const why = cleanText(reason);
    if (!why) throw err(422, 'Reversal reason is required.');
    if (why.length > 500) throw err(422, 'Reversal reason must be at most 500 characters.');
    const cur = await getPurchase(tx, vstId, { lock: true });
    if (!cur) throw err(404, 'Purchase not found');
    if (cur.status === 'REVERSED') throw err(409, 'This purchase has already been reversed.', 'ALREADY_REVERSED');
    if (cur.status !== 'RECEIVED') throw err(409, 'Only a received purchase can be reversed.', 'NOT_RECEIVED');

    const orig = await tx.getData(`SELECT ledger_id FROM stock_ledger WHERE vst_id = ${int(vstId)} AND source_type = 'VENDOR_PURCHASE'`);
    if (orig?.length !== 1) throw err(409, 'The stock movement of this purchase was not found.', 'LEDGER_MISSING');

    const bal = await inv.lockBalance(tx, cur.stock_details_id, cur.thangiv_broker_id);
    if (!bal) throw err(409, 'Inventory is not initialised for this stock and account.', 'NOT_INITIALISED');
    if (inv.toUnits(bal.quantity, { allowZero: true }) < inv.toUnits(cur.quantity)) {
        throw err(409, `Cannot reverse: only ${inv.normalizeQty(bal.quantity)} is available in the ${cur.broker_type} account but ${cur.quantity} must be deducted. Part of this stock has already been used.`, 'INSUFFICIENT_INVENTORY');
    }

    const today = inv.istToday(now);
    const { ledger_id } = await inv.recordMovement(tx, {
        stock_details_id: cur.stock_details_id, thangiv_broker_id: cur.thangiv_broker_id, broker_type: cur.broker_type,
        direction: 'OUT', source_type: 'REVERSAL', quantity: cur.quantity, price_per_share: cur.price_per_share,
        txn_date: today < cur.txn_date ? cur.txn_date : today, vst_id: cur.vst_id, reverses_ledger_id: orig[0].ledger_id,
        party_type: 'VENDOR', party_id: cur.vendor_id, party_name: cur.vendor_name, reference: cur.vst_custom_id,
        remark: why, created_by: actorId,
    });
    const r = await tx.getData(
        `UPDATE vendor_stock_transactions SET status = 'REVERSED', reversed_by = ${int(actorId)}, reversed_at = NOW(6),
                reversal_remark = ${inv.sqlStr(why)}, updated_by = ${int(actorId)}
          WHERE vst_id = ${int(vstId)} AND txn_type = 'PURCHASE' AND status = 'RECEIVED'`);
    if (!r || r.affectedRows !== 1) throw err(409, 'This purchase was changed by someone else. Reload and try again.', 'ALREADY_REVERSED');
    return { purchase: await getPurchase(tx, vstId), ledger_id, balance_after: inv.normalizeQty(String((await inv.lockBalance(tx, cur.stock_details_id, cur.thangiv_broker_id)).quantity)) };
}

export const SELECT_PURCHASE = SELECT_ROW;

export default { totalValue, priceUnits, shapeRow, getPurchase, addPurchase, editPurchase, cancelPurchase, confirmReceipt, reversePurchase, SELECT_PURCHASE };
