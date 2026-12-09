/*
 * Final Invoice data for the customer order statement (GET /orderStatement).
 *
 * The invoice needs, per order, the saved Thangiv allocation rows and the saved customer demat
 * snapshot. Both are read in two batched queries (not one per order) and attached with an explicit
 * field allowlist, so nothing else from those tables (broker master data, document paths,
 * passwords, bank details, source ids, verification history) can reach the response.
 *
 * Access: the data is attached only when the caller is the customer who owns the statement or a
 * staff user (RM, AM, ST, SM, ADMIN). For anybody else the fields are null and the existing
 * statement answer is unchanged. getOrderDetails permissions are not touched.
 *
 * Missing tables (migrations 028 / 020 not applied): detected once through information_schema
 * (re-checked after a minute) and reported as "not available" (null). Any other database error
 * is NOT swallowed.
 */
import { getData } from '../config/index.js';

const STAFF = ['RM', 'AM', 'ST', 'SM', 'ADMIN'];
const RECHECK_MS = 60 * 1000;

// Explicit allowlists: only what the invoice prints.
export const ALLOCATION_FIELDS = ['broker_type', 'broker_name', 'broker_custom_id', 'client_id', 'quantity'];
export const SNAPSHOT_FIELDS = [
    'client_name', 'client_email', 'client_phone', 'pan_number',
    'demat_client_name', 'dp_name', 'dp_id', 'demat_client_id',
    'security_name', 'isin_no',
];

const tableCache = new Map(); // name -> { exists, checkedAt }

export async function tableExists(name, next) {
    const hit = tableCache.get(name);
    if (hit && (hit.exists || Date.now() - hit.checkedAt < RECHECK_MS)) return hit.exists;
    const rows = await getData(
        `SELECT COUNT(*) AS c FROM information_schema.tables
          WHERE table_schema = DATABASE() AND table_name = '${name}'`, next);
    const exists = Number(rows?.[0]?.c) > 0;
    tableCache.set(name, { exists, checkedAt: Date.now() });
    return exists;
}

export function canReceiveInvoiceData(actor, statementUserId) {
    if (!actor) return false;
    return STAFF.includes(actor.user_type) || Number(actor.user_id) === Number(statementUserId);
}

const pick = (row, fields) => {
    const out = {};
    fields.forEach((f) => { out[f] = row[f] ?? null; });
    return out;
};

/**
 * Adds to every statement row: thangiv_allocations (array | null) and snapshot (object | null). null = not available to this caller / table missing; an empty array =
 * the order has no saved allocation.
 */
export async function attachInvoiceData(rows, actor, statementUserId, next) {
    const list = rows || [];
    list.forEach((r) => {
        r.thangiv_allocations = null;
        r.snapshot = null;
    });
    const ids = list.map((r) => Number(r.order_id)).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length || !canReceiveInvoiceData(actor, statementUserId)) return list;

    if (await tableExists('order_thangiv_allocations', next)) {
        const allocs = await getData(
            `SELECT order_id, ${ALLOCATION_FIELDS.join(', ')}
               FROM order_thangiv_allocations
              WHERE order_id IN (${ids.join(',')}) ORDER BY broker_type`, next) || [];
        const byOrder = new Map();
        allocs.forEach((a) => {
            if (!byOrder.has(a.order_id)) byOrder.set(a.order_id, []);
            byOrder.get(a.order_id).push(pick(a, ALLOCATION_FIELDS));
        });
        list.forEach((r) => { r.thangiv_allocations = byOrder.get(r.order_id) || []; });
    }

    if (await tableExists('order_document_snapshots', next)) {
        const snaps = await getData(
            `SELECT order_id, ${SNAPSHOT_FIELDS.join(', ')}
               FROM order_document_snapshots
              WHERE order_id IN (${ids.join(',')})`, next) || [];
        const byOrder = new Map(snaps.map((s) => [s.order_id, pick(s, SNAPSHOT_FIELDS)]));
        list.forEach((r) => { r.snapshot = byOrder.get(r.order_id) || null; });
    }
    return list;
}

export default { attachInvoiceData, canReceiveInvoiceData, tableExists, ALLOCATION_FIELDS, SNAPSHOT_FIELDS };
