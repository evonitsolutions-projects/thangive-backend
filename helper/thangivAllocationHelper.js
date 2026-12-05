/*
 * Thangiv Brokers allocation rules (ST Share Transfer to client / Share Received).
 *
 * Pure functions (no database access) so they can be unit-tested; the database reads and the
 * atomic write live in transactionController.updateOrderStatus.
 *
 *   BUY  : Thangiv broker type NSDL | CDSL | BOTH (shown as NSDL/CDSL). BOTH needs an NSDL and a CDSL
 *          quantity that add up to the order quantity. Direction TRANSFER.
 *   SELL : NSDL | CDSL only. The whole order quantity is received into that account. Direction RECEIVED.
 *
 * Quantities are compared at 4 decimals, so decimals do not suffer from floating point noise.
 */

export const BROKER_TYPES = ['NSDL', 'CDSL'];
export const QTY_SCALE = 10000;
export const MAX_QTY_DECIMALS = 4;

export const scaled = (v) => Math.round(Number(v) * QTY_SCALE);

const decimalsOf = (v) => {
    const s = String(v).trim();
    if (/e/i.test(s)) return Infinity;
    const i = s.indexOf('.');
    return i === -1 ? 0 : s.length - i - 1;
};

const isPositiveQty = (v) =>
    v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0;

/**
 * Does completing ST on this order really move shares through a Thangiv account?
 *   BUY  : not advisor 2 (OTHER): those BUY orders are inserted already completed and never pass ST.
 *   SELL : every SELL where ST performs the share receipt, whatever the advisor, except mark-as-sold
 *          orders (completed in one step, no shares are received into a Thangiv account).
 */
export function requiresAllocation(order) {
    if (!order) return false;
    const type = String(order.transaction_type || '').toUpperCase();
    if (type === 'BUY') return Number(order.advisor_id) !== 2;
    if (type === 'SELL') return Number(order.markAsSold || 0) !== 1;
    return false;
}

/**
 * Validate the ST selection against the order and the configured Thangiv accounts.
 * @param order    {transaction_type, quantity}
 * @param input    {thangiv_broker_type, nsdl_quantity, cdsl_quantity}
 * @param accounts rows of thangiv_brokers (any subset; only the types that exist are usable)
 * @returns {{ error: string } | { rows: Array }}  rows = allocation rows to insert (without order_id)
 */
export function buildAllocations(order, input, accounts) {
    const type = String(order.transaction_type).toUpperCase();
    const selected = String(input?.thangiv_broker_type || '').toUpperCase();
    const direction = type === 'BUY' ? 'TRANSFER' : 'RECEIVED';
    const byType = {};
    (accounts || []).forEach((a) => { byType[String(a.broker_type).toUpperCase()] = a; });
    const orderQty = Number(order.quantity);

    if (!selected) {
        return { error: type === 'BUY'
            ? 'Select the Thangiv broker type the shares are transferred from.'
            : 'Select the Thangiv broker type the shares are received into.' };
    }

    const allowed = type === 'BUY' ? ['NSDL', 'CDSL', 'BOTH'] : ['NSDL', 'CDSL'];
    if (!allowed.includes(selected)) {
        return { error: type === 'SELL' && selected === 'BOTH'
            ? 'For SELL orders only NSDL or CDSL can be selected.'
            : 'Invalid Thangiv broker type.' };
    }

    const need = selected === 'BOTH' ? BROKER_TYPES : [selected];
    for (const t of need) {
        if (!byType[t]) return { error: `Thangiv ${t} broker account is not configured. Ask the Admin to add it in Thangiv Brokers.` };
    }

    const snap = (t, qty) => ({
        thangiv_broker_id: byType[t].thangiv_broker_id,
        broker_type: t,
        broker_name: byType[t].broker_name,
        broker_custom_id: byType[t].broker_custom_id,
        client_id: byType[t].client_id,
        client_name: byType[t].client_name,
        direction,
        quantity: qty,
    });

    if (selected !== 'BOTH') {
        return { rows: [snap(selected, orderQty)] };
    }

    // BUY split
    const n = input.nsdl_quantity;
    const c = input.cdsl_quantity;
    if (!isPositiveQty(n)) return { error: 'NSDL Transfer Quantity must be greater than 0.' };
    if (!isPositiveQty(c)) return { error: 'CDSL Transfer Quantity must be greater than 0.' };
    if (decimalsOf(n) > MAX_QTY_DECIMALS || decimalsOf(c) > MAX_QTY_DECIMALS) {
        return { error: `Quantities can have at most ${MAX_QTY_DECIMALS} decimal places.` };
    }
    if (scaled(n) + scaled(c) !== scaled(orderQty)) {
        return { error: `NSDL and CDSL quantities must add up to the order quantity (${orderQty}).` };
    }
    return { rows: [snap('NSDL', Number(n)), snap('CDSL', Number(c))] };
}

export default { BROKER_TYPES, requiresAllocation, buildAllocations, scaled };
