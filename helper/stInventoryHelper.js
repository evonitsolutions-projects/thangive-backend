/*
 * ST completion -> Thangiv inventory (Phase 5). Reuses stockInventoryHelper and migration 035.
 *
 *   BUY  allocation (TRANSFER)  -> CLIENT_BUY  OUT of that Thangiv account
 *   SELL allocation (RECEIVED)  -> CLIENT_SELL IN  to  that Thangiv account
 *
 * Posting happens only when the switch ST_ENFORCEMENT_STARTED_AT is set (it is NULL; this code never sets
 * it). It runs inside the caller's transaction, so order status, allocation rows and ledger rows commit
 * together or not at all. Balances are changed only by the database triggers.
 */
import { CustomErrorHandler } from '../service/index.js';
import inv, { toUnits, fromUnits, normalizeQty, dateOnly, istToday, isRealDate } from './stockInventoryHelper.js';

const err = (status, message, code) => {
    const e = new CustomErrorHandler(status, message);
    if (code) e.code = code;
    return e;
};
const noTable = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146);

/** Switch value read through the given reader; null when the switch (or the inventory tables) is absent. */
export async function enforcementStartedAt(getData) {
    try {
        return (await inv.getEnforcementStartedAt(getData)) || null;
    } catch (e) {
        if (noTable(e)) return null;
        throw e;
    }
}

/** Number of client movements already posted for an order (0 when the ledger table does not exist). */
export async function postedMovementCount(getData, orderId) {
    try {
        const rows = await getData(
            `SELECT COUNT(*) AS c FROM stock_ledger
              WHERE order_id = ${Number(orderId)} AND source_type IN ('CLIENT_BUY','CLIENT_SELL')`);
        return Number(rows?.[0]?.c || 0);
    } catch (e) {
        if (noTable(e)) return 0;
        throw e;
    }
}

/**
 * A change that would invalidate a posted movement is refused (409). Once an order has posted inventory
 * movements nothing may change its quantity, price, date or stage; only an AM COMPLETED repeat is harmless.
 * `change` = { employee_type, status } of updateOrderStatus, or null for the generic order update.
 */
export async function postedMovementDate(getData, orderId) {
    try {
        const rows = await getData(`SELECT DATE_FORMAT(MIN(txn_date),'%Y-%m-%d') AS d FROM stock_ledger WHERE order_id = ${Number(orderId)} AND source_type IN ('CLIENT_BUY','CLIENT_SELL')`);
        return rows?.[0]?.d || null;
    } catch (e) { if (e && e.code === 'ER_NO_SUCH_TABLE') return null; throw e; }
}

export function assertChangeAllowed(postedCount, change) {
    if (!postedCount) return;
    if (change && change.employee_type === 'AM' && change.status === 'COMPLETED') return;
    // ST editing remark / document of an already completed order is harmless as long as the date
    // (the movement date in the ledger) is unchanged and the status stays COMPLETED.
    if (change && change.employee_type === 'ST' && change.status === 'COMPLETED' &&
        change.posted_date && change.st_date && String(change.st_date).slice(0, 10) === String(change.posted_date).slice(0, 10)) return;
    throw err(409, 'Inventory has already been posted for this order. Its status, quantity, price and date can no longer be changed.', 'INVENTORY_POSTED');
}

/** Business date of the movement = date part of the ST date/time (IST local text), else today (IST). Never clamped. */
export function movementDate(stDatetime, nowMs) {
    const today = istToday(nowMs);
    const d = stDatetime ? dateOnly(String(stDatetime).slice(0, 10)) : today;
    if (!isRealDate(d)) throw err(422, 'The share transfer date is not a valid date.');
    if (d > today) throw err(409, 'The share transfer date cannot be in the future.', 'FUTURE_DATE');
    return d;
}

const accountLabel = (a) => `${a.broker_type}${a.broker_name ? ` (${a.broker_name})` : ''}`;

/**
 * Post the ledger rows of one order. `order` is the LOCKED order row, `allocations` rows already inserted
 * ({allocation_id, thangiv_broker_id, broker_type, direction, quantity}). No-op unless enforcement is on.
 * Returns { posted: n } or { posted: 0, enforced: false }.
 */
export async function postOrderMovements(tx, { order, allocations, stDatetime, actorId, now }) {
    const started = await enforcementStartedAt(tx.getData);
    if (!started) return { posted: 0, enforced: false };
    const isBuy = String(order.transaction_type).toUpperCase() === 'BUY';
    const price = order.price_per_share;
    if (price === null || price === undefined || !(Number(price) >= 0)) throw err(422, 'The order has no price; inventory cannot be recorded.');
    const date = movementDate(stDatetime, now);

    const nameRows = await tx.getData(
        `SELECT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', first_name, middle_name, last_name)), ''), username) AS n
           FROM users WHERE user_id = ${Number(order.user_id)} LIMIT 1`);
    const clientName = nameRows?.[0]?.n || null;

    await inv.ensureZeroInit(tx, { stockId: order.stock_details_id, actorId });
    // fixed lock order (account id ascending) so concurrent transfers cannot deadlock each other
    const sorted = [...allocations].sort((a, b) => Number(a.thangiv_broker_id) - Number(b.thangiv_broker_id));
    const checks = [];
    for (const a of sorted) {
        const bal = await inv.lockBalance(tx, order.stock_details_id, a.thangiv_broker_id);
        if (!bal) throw err(409, `Opening stock has not been entered for ${accountLabel(a)} for this stock. Enter it before completing this share ${isBuy ? 'transfer' : 'receipt'}.`, 'NOT_INITIALISED');
        if (date < bal.opening_date) throw err(409, `The share ${isBuy ? 'transfer' : 'receipt'} date ${date} is before the opening date (${bal.opening_date}) of ${accountLabel(a)} for this stock.`, 'BEFORE_OPENING_DATE');
        if (isBuy) {
            const need = toUnits(a.quantity);
            const have = toUnits(bal.quantity, { allowZero: true });
            if (have < need) throw err(409, `Insufficient inventory in ${accountLabel(a)}: available ${normalizeQty(bal.quantity)}, required ${normalizeQty(a.quantity)}.`, 'INSUFFICIENT_INVENTORY');
        }
        checks.push(a);
    }
    for (const a of checks) {
        await inv.recordMovement(tx, {
            stock_details_id: order.stock_details_id,
            thangiv_broker_id: a.thangiv_broker_id,
            broker_type: a.broker_type,
            direction: isBuy ? 'OUT' : 'IN',
            source_type: isBuy ? 'CLIENT_BUY' : 'CLIENT_SELL',
            quantity: a.quantity,
            price_per_share: price,
            txn_date: date,
            order_id: order.order_id,
            allocation_id: a.allocation_id,
            party_type: 'CLIENT',
            party_id: order.user_id,
            party_name: clientName,
            reference: order.order_custom_id || null,
            created_by: actorId ?? null,
        });
    }
    return { posted: checks.length, enforced: true };
}

export default { enforcementStartedAt, postedMovementCount, postedMovementDate, assertChangeAllowed, movementDate, postOrderMovements };
