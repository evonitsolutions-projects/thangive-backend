import { CustomErrorHandler } from '../service/index.js';

/*
 * Stock inventory core (Vendor Management & Stock Inventory module, migrations 034 / 035).
 *
 * RULES
 *  - The ONLY write this module makes to the inventory is an INSERT into stock_ledger (append-only).
 *    stock_inventory_balance and stock_inventory_init are maintained by the database triggers
 *    (after_insert_stock_ledger) inside the same statement. Application code NEVER updates a balance:
 *    doing so would double count a movement (and the balance table refuses writes outside the trigger).
 *  - Quantities are DECIMAL(18,4). They travel as strings and are compared as integer "units" of 0.0001 with
 *    BigInt, never as floating point. Rows are read back with CAST(... AS CHAR) so no precision is lost.
 *  - Every function that writes takes `tx` (from helper/withTransaction.js) so the caller (opening stock,
 *    adjustment, and later vendor purchase / sell and the ST completion) decides the transaction boundary.
 *  - Database refusals (insufficient inventory, uninitialised pair, date before the opening date, duplicate
 *    movement) are mapped to clear 409 errors. The pre-checks here only give friendlier messages; the
 *    triggers and unique keys are the real guard and stay authoritative under concurrency.
 *  - stock_inventory_config.ST_ENFORCEMENT_STARTED_AT is READ only (reported), never written here.
 */

const SCALE = 4;
const UNIT = 10n ** BigInt(SCALE);
const MAX_INT_DIGITS = 14; // DECIMAL(18,4)

const err = (status, message, code) => {
    const e = new CustomErrorHandler(status, message);
    if (code) e.code = code;
    return e;
};

/* ---------------------------------------------------------------- quantities */

/** Parse a quantity (string or number) with at most 4 decimals into BigInt units. Returns null when invalid. */
export function toUnits(value, { allowZero = false } = {}) {
    if (value === null || value === undefined) return null;
    const s = String(value).trim();
    const m = /^(\d{1,14})(?:\.(\d{1,4}))?$/.exec(s);
    if (!m || m[1].length > MAX_INT_DIGITS) return null;
    const units = BigInt(m[1]) * UNIT + BigInt((m[2] || '').padEnd(SCALE, '0') || '0');
    if (units === 0n && !allowZero) return null;
    return units;
}

/** BigInt units -> "1234.5000" (always four decimals) */
export function fromUnits(units) {
    const neg = units < 0n;
    const u = neg ? -units : units;
    const s = `${u / UNIT}.${String(u % UNIT).padStart(SCALE, '0')}`;
    return neg ? `-${s}` : s;
}

/** Normalise a DECIMAL read back from the database (string or number) to "n.nnnn" */
export function normalizeQty(v) {
    if (v === null || v === undefined) return null;
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
    if (!m) return null;
    const u = BigInt(m[2]) * UNIT + BigInt((m[3] || '').slice(0, SCALE).padEnd(SCALE, '0'));
    return fromUnits(m[1] ? -u : u);
}

/* -------------------------------------------------------------------- dates */

/** Today's calendar date in IST (YYYY-MM-DD), like the other application-entered dates */
export function istToday(nowMs = Date.now()) {
    return new Date(nowMs + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Normalise a DATE read from MySQL to "YYYY-MM-DD". The mysql driver returns DATE columns as JavaScript Date
 * objects (local-time midnight), and String(date) is NOT an ISO date, so a DATE must never be sliced or
 * compared as text unless it went through here. The SQL below also asks MySQL for DATE_FORMAT(...) so a
 * plain string normally arrives; this is the second line of defence. A Date is read with its LOCAL
 * components, which is exactly how the driver built it (no UTC conversion, no day shift).
 */
export function dateOnly(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) {
        if (Number.isNaN(v.getTime())) return null;
        const p = (n) => String(n).padStart(2, '0');
        return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    }
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v).trim());
    return m ? m[1] : null;
}

/** A real calendar date YYYY-MM-DD (rejects 2026-02-30) */
export function isRealDate(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* ------------------------------------------------------------ SQL helpers */

const ESC = { '\0': '\\0', '\n': '\\n', '\r': '\\r', '\\': '\\\\', "'": "\\'", '"': '\\"', '\x1a': '\\Z' };
export const sqlStr = (v) => `'${String(v).replace(/[\0\n\r\\'"\x1a]/g, (c) => ESC[c])}'`;
export const likeStr = (v) => sqlStr(`%${String(v).replace(/[\\%_]/g, '\\$&')}%`);
const int = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error('stockInventoryHelper: integer expected');
    return n;
};

/* ------------------------------------------------------------ error mapping */

/** Translate a database refusal into a clear application error; anything else is returned unchanged. */
export function mapLedgerError(e) {
    if (e instanceof CustomErrorHandler) return e; // already an application error (the real class uses statusCode)
    const msg = String(e?.sqlMessage || e?.message || '');
    if (/Insufficient inventory/i.test(msg)) return err(409, 'Insufficient inventory for this stock and Thangiv Demat account.', 'INSUFFICIENT_INVENTORY');
    if (/not initialised/i.test(msg)) return err(409, 'Opening stock has not been entered for this stock and Thangiv Demat account.', 'NOT_INITIALISED');
    if (/before the opening date/i.test(msg)) return err(409, 'The date is before the opening date of this stock and account.', 'BEFORE_OPENING_DATE');
    if (/Unknown Thangiv Demat account|type does not match/i.test(msg)) return err(409, 'Unknown Thangiv Demat account, or its type does not match.', 'BAD_ACCOUNT');
    if (/Unknown stock/i.test(msg)) return err(404, 'Stock not found');
    if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062)) {
        if (/uq_ledger_opening/.test(msg)) return err(409, 'Opening stock has already been entered for this stock and Thangiv Demat account.', 'ALREADY_INITIALISED');
        if (/uq_ledger_request_key/.test(msg)) return err(409, 'This request was already processed.', 'DUPLICATE_REQUEST');
        if (/uq_ledger_allocation|uq_ledger_vst_source|uq_ledger_reverses/.test(msg)) return err(409, 'This movement has already been recorded.', 'DUPLICATE_MOVEMENT');
        return err(409, 'This movement has already been recorded.', 'DUPLICATE_MOVEMENT');
    }
    return e;
}

/* ------------------------------------------------------------------ reads */

/** Thangiv Demat accounts currently configured (one NSDL and one CDSL at most) */
export async function getConfiguredAccounts(getData) {
    const rows = await getData(
        `SELECT thangiv_broker_id, broker_type, broker_name FROM thangiv_brokers`);
    // NSDL first, then CDSL (the order every screen shows them in)
    return (rows || [])
        .map((r) => ({ thangiv_broker_id: Number(r.thangiv_broker_id), broker_type: r.broker_type, broker_name: r.broker_name }))
        .sort((a, b) => (a.broker_type === b.broker_type ? 0 : a.broker_type === 'NSDL' ? -1 : 1));
}

/** Read-only cutover switch (NULL until the Admin activates ST enforcement in a later phase) */
export async function getEnforcementStartedAt(getData) {
    const rows = await getData(`SELECT config_value FROM stock_inventory_config WHERE config_key = 'ST_ENFORCEMENT_STARTED_AT'`);
    return rows?.[0]?.config_value ?? null;
}

/**
 * Stock-wise, Demat-wise availability: one entry per configured account, with initialisation status.
 * `quantity` is the stored balance (string, 4 decimals) or null when the pair is not initialised.
 */
export async function getAvailability(getData, stockId) {
    const sid = int(stockId);
    const accounts = await getConfiguredAccounts(getData);
    const rows = await getData(
        `SELECT i.thangiv_broker_id, i.broker_type, DATE_FORMAT(i.opening_date, '%Y-%m-%d') AS opening_date, CAST(i.opening_quantity AS CHAR) AS opening_quantity,
                CAST(b.quantity AS CHAR) AS quantity
           FROM stock_inventory_init i
           LEFT JOIN stock_inventory_balance b
                  ON b.stock_details_id = i.stock_details_id AND b.thangiv_broker_id = i.thangiv_broker_id
          WHERE i.stock_details_id = ${sid}`);
    const byId = new Map((rows || []).map((r) => [Number(r.thangiv_broker_id), r]));
    const list = accounts.map((a) => {
        const r = byId.get(a.thangiv_broker_id);
        return {
            thangiv_broker_id: a.thangiv_broker_id,
            broker_type: a.broker_type,
            broker_name: a.broker_name,
            initialised: !!r,
            opening_date: r ? dateOnly(r.opening_date) : null,
            opening_quantity: r ? normalizeQty(r.opening_quantity) : null,
            quantity: r ? normalizeQty(r.quantity ?? '0') : null,
        };
    });
    let total = 0n;
    list.forEach((a) => { if (a.quantity !== null) total += toUnits(a.quantity, { allowZero: true }) ?? 0n; });
    const initCount = list.filter((a) => a.initialised).length;
    return {
        stock_details_id: sid,
        accounts: list,
        total_quantity: fromUnits(total),
        status: !list.length || initCount === 0 ? 'NOT_INITIALISED' : initCount === list.length ? 'INITIALISED' : 'PARTIAL',
    };
}

/* ---------------------------------------------------------------- movements */

/**
 * Append one movement to the ledger (the database trigger updates the balance in the same statement).
 * `m`: stock_details_id, thangiv_broker_id, broker_type, direction IN|OUT, source_type, quantity (string,
 * 4 decimals, or "0" for OPENING), txn_date, plus the optional columns of stock_ledger. Quantity is
 * validated here; the shape rules (which columns each source type needs) are CHECK constraints.
 * Returns { ledger_id }.
 */
export async function recordMovement(tx, m) {
    const units = toUnits(m.quantity, { allowZero: m.source_type === 'OPENING' });
    if (units === null) throw err(422, 'Quantity must be a positive number with at most 4 decimals.');
    if (!['IN', 'OUT'].includes(m.direction)) throw err(422, 'Direction must be IN or OUT.');
    if (!isRealDate(m.txn_date)) throw err(422, 'Date must be a valid date (YYYY-MM-DD).');

    const row = {
        stock_details_id: int(m.stock_details_id),
        thangiv_broker_id: int(m.thangiv_broker_id),
        broker_type: m.broker_type,
        direction: m.direction,
        source_type: m.source_type,
        quantity: fromUnits(units),
        price_per_share: m.price_per_share ?? null,
        txn_date: m.txn_date,
        vst_id: m.vst_id ?? null,
        order_id: m.order_id ?? null,
        allocation_id: m.allocation_id ?? null,
        reverses_ledger_id: m.reverses_ledger_id ?? null,
        party_type: m.party_type ?? null,
        party_id: m.party_id ?? null,
        party_name: m.party_name ?? null,
        reference: m.reference ?? null,
        request_key: m.request_key ?? null,
        remark: m.remark ?? null,
        created_by: m.created_by ?? null,
    };
    if (m.direction === 'OUT' && m.source_type !== 'OPENING') await assertHistoricalBalance(tx, row, units);
    try {
        const r = await tx.insertData('INSERT INTO stock_ledger SET ?', row);
        return { ledger_id: r.insertId };
    } catch (e) {
        throw mapLedgerError(e);
    }
}

/**
 * A stock OUT dated in the past must not make the balance of that account negative on ANY date from its
 * own date onward (the date is never changed). Checked at the movement date and at every later ledger
 * date, using the ledger rows of this pair (read with a locking read; callers already hold the balance lock).
 * An uninitialised pair is left to the existing checks and the database trigger.
 */
export async function assertHistoricalBalance(tx, row, units) {
    const rows = await tx.getData(
        `SELECT DATE_FORMAT(txn_date, '%Y-%m-%d') AS d, direction, CAST(quantity AS CHAR) AS q
           FROM stock_ledger
          WHERE stock_details_id = ${int(row.stock_details_id)} AND thangiv_broker_id = ${int(row.thangiv_broker_id)} FOR UPDATE`);
    if (!rows?.length) return;
    const net = new Map();
    for (const r of rows) {
        const d = dateOnly(r.d);
        const u = toUnits(r.q, { allowZero: true }) ?? 0n;
        net.set(d, (net.get(d) || 0n) + (r.direction === 'IN' ? u : -u));
    }
    const date = row.txn_date;
    const checkpoints = [...new Set([date, ...[...net.keys()].filter((d) => d > date)])].sort();
    for (const cp of checkpoints) {
        let bal = 0n;
        for (const [d, v] of net) if (d <= cp) bal += v;
        if (bal < units) {
            throw err(409, `This ${row.direction === 'OUT' ? 'stock OUT' : 'movement'} dated ${date} would make the ${row.broker_type} balance negative on ${cp}: `
                + `${fromUnits(bal < 0n ? 0n : bal)} available on that date, ${fromUnits(units)} required. `
                + 'Choose a later date or correct the earlier movements first.', 'NEGATIVE_HISTORICAL_BALANCE');
        }
    }
}

/** Current balance of one pair with the row locked (call inside a transaction). null = not initialised. */
export async function lockBalance(tx, stockId, brokerId) {
    const rows = await tx.getData(
        `SELECT CAST(b.quantity AS CHAR) AS quantity, DATE_FORMAT(i.opening_date, '%Y-%m-%d') AS opening_date
           FROM stock_inventory_balance b
           JOIN stock_inventory_init i ON i.stock_details_id = b.stock_details_id AND i.thangiv_broker_id = b.thangiv_broker_id
          WHERE b.stock_details_id = ${int(stockId)} AND b.thangiv_broker_id = ${int(brokerId)} FOR UPDATE`);
    if (!rows?.length) return null;
    return { quantity: normalizeQty(rows[0].quantity), opening_date: dateOnly(rows[0].opening_date) };
}

/** Ledger rows already written for these request keys (idempotent retries) */
export async function findByRequestKeys(tx, keys) {
    if (!keys.length) return [];
    return (await tx.getData(
        `SELECT ledger_id, stock_details_id, thangiv_broker_id, broker_type, direction, source_type,
                CAST(quantity AS CHAR) AS quantity, DATE_FORMAT(txn_date, '%Y-%m-%d') AS txn_date, request_key
           FROM stock_ledger WHERE request_key IN (${keys.map(sqlStr).join(',')})`)) || [];
}

/**
 * Opening stock: one OPENING row per configured Thangiv account of the stock, all in the caller's single
 * transaction (both accounts or none). `quantities` maps broker_type -> quantity string (explicit zero is a
 * valid balance). Returns { already_processed, entries[] }.
 */
export async function initialiseStock(tx, { stockId, openingDate, quantities, actorId, requestKey, now }) {
    const sid = int(stockId);
    if (!isRealDate(openingDate)) throw err(422, 'Opening Date must be a valid date.');
    if (openingDate > istToday(now)) throw err(422, 'Opening Date cannot be in the future.');

    // serialise concurrent openings of the same stock; the unique key remains the last line of defence
    const stock = await tx.getData(
        `SELECT stock_details_id FROM stock_details WHERE stock_details_id = ${sid} AND (is_deleted IS NULL OR is_deleted <> 1) FOR UPDATE`);
    if (!stock?.length) throw err(404, 'Stock not found');

    const accounts = await getConfiguredAccounts(tx.getData);
    if (!accounts.length) throw err(409, 'No Thangiv Demat account is configured. Add the NSDL / CDSL accounts in Thangiv Brokers first.');

    const keyFor = (a) => (requestKey ? `${requestKey}-${a.broker_type === 'NSDL' ? 'N' : 'C'}` : null);
    const prior = await findByRequestKeys(tx, accounts.map(keyFor).filter(Boolean));
    if (prior.length) return { already_processed: true, entries: prior.map(shapeEntry) };

    const done = await tx.getData(`SELECT thangiv_broker_id FROM stock_inventory_init WHERE stock_details_id = ${sid}`);
    const doneIds = new Set((done || []).map((r) => Number(r.thangiv_broker_id)));

    // an unconfigured type may only be sent as zero / omitted
    for (const t of ['NSDL', 'CDSL']) {
        if (!accounts.some((a) => a.broker_type === t) && quantities[t] !== undefined && toUnits(quantities[t], { allowZero: true }) !== 0n) {
            throw err(409, `No ${t} account is configured in Thangiv Brokers, so a ${t} quantity cannot be entered.`);
        }
    }

    const todo = [];
    for (const a of accounts) {
        const q = quantities[a.broker_type];
        if (doneIds.has(a.thangiv_broker_id)) {
            if (q !== undefined) throw err(409, `Opening stock has already been entered for ${a.broker_type}. It cannot be entered again or changed.`, 'ALREADY_INITIALISED');
            continue;
        }
        if (q === undefined || q === null || String(q).trim() === '') throw err(422, `${a.broker_type} Opening Quantity is required (enter 0 for an explicit zero balance).`);
        const u = toUnits(q, { allowZero: true });
        if (u === null) throw err(422, `${a.broker_type} Opening Quantity must be a number with at most 4 decimals.`);
        todo.push({ a, qty: fromUnits(u) });
    }
    if (!todo.length) throw err(409, 'Opening stock has already been entered for this stock. It cannot be entered again or changed.', 'ALREADY_INITIALISED');

    const entries = [];
    for (const { a, qty } of todo) {
        const { ledger_id } = await recordMovement(tx, {
            stock_details_id: sid, thangiv_broker_id: a.thangiv_broker_id, broker_type: a.broker_type,
            direction: 'IN', source_type: 'OPENING', quantity: qty, txn_date: openingDate,
            request_key: keyFor(a), remark: 'Opening stock', created_by: actorId ?? null,
        });
        entries.push({ ledger_id, thangiv_broker_id: a.thangiv_broker_id, broker_type: a.broker_type, quantity: qty, txn_date: openingDate });
    }
    return { already_processed: false, entries };
}

/**
 * Default zero initialisation (business rule 2026-12-15): every active stock is initialised with a zero
 * OPENING row for every configured Thangiv account, dated far in the past so that no valid purchase,
 * adjustment or transfer date is ever blocked by it. Only MISSING pairs are created (existing balances,
 * ledger rows and manual openings are never touched). Idempotent and safe under concurrency: the stock
 * row is locked before inserting and the unique OPENING key is the last guard.
 * stockId = null initialises every stock (used when a new Demat account is configured).
 */
export const ZERO_INIT_DATE = '2000-01-01';
export async function ensureZeroInit(tx, { stockId = null, actorId = null } = {}) {
    const missingSql = (sid) => `SELECT s.stock_details_id, b.thangiv_broker_id, b.broker_type
           FROM stock_details s CROSS JOIN thangiv_brokers b
          WHERE (s.is_deleted IS NULL OR s.is_deleted <> 1)${sid ? ` AND s.stock_details_id = ${int(sid)}` : ''}
            AND NOT EXISTS (SELECT 1 FROM stock_inventory_init i
                             WHERE i.stock_details_id = s.stock_details_id AND i.thangiv_broker_id = b.thangiv_broker_id)
          ORDER BY s.stock_details_id, b.thangiv_broker_id`;
    let todo = (await tx.getData(missingSql(stockId))) || [];
    if (!todo.length) return { created: 0 };
    if (!stockId) {
        let created = 0;
        for (const id of [...new Set(todo.map((r) => Number(r.stock_details_id)))]) created += (await ensureZeroInit(tx, { stockId: id, actorId })).created;
        return { created };
    }
    // serialise with other writers of this stock, then look again
    await tx.getData(`SELECT stock_details_id FROM stock_details WHERE stock_details_id = ${int(stockId)} FOR UPDATE`);
    todo = (await tx.getData(missingSql(stockId))) || [];
    let created = 0;
    for (const r of todo) {
        try {
            await recordMovement(tx, {
                stock_details_id: Number(r.stock_details_id), thangiv_broker_id: Number(r.thangiv_broker_id), broker_type: r.broker_type,
                direction: 'IN', source_type: 'OPENING', quantity: '0', txn_date: ZERO_INIT_DATE,
                remark: 'Default zero initialisation', created_by: actorId ?? null,
            });
            created += 1;
        } catch (e) {
            if (e?.code !== 'ALREADY_INITIALISED') throw e; // created by a concurrent request: fine
        }
    }
    return { created };
}

/**
 * Stock adjustment (physical discrepancy). Appends an ADJUSTMENT row; never edits history. The balance is
 * locked first so the expected balance reported and the OUT check agree; the trigger stays the real guard.
 */
export async function adjustStock(tx, { stockId, brokerId, type, quantity, adjustmentDate, reason, reference, actorId, requestKey, now }) {
    const sid = int(stockId);
    const bid = int(brokerId);
    if (!['IN', 'OUT'].includes(type)) throw err(422, 'Adjustment Type must be Stock IN or Stock OUT.');
    const units = toUnits(quantity);
    if (units === null) throw err(422, 'Quantity must be greater than 0, with at most 4 decimals.');
    if (!isRealDate(adjustmentDate)) throw err(422, 'Adjustment Date must be a valid date.');
    if (adjustmentDate > istToday(now)) throw err(422, 'Adjustment Date cannot be in the future.');
    const why = String(reason ?? '').replace(/\s+/g, ' ').trim();
    if (!why) throw err(422, 'Reason is required.');
    if (why.length > 500) throw err(422, 'Reason must be at most 500 characters.');

    const acc = await tx.getData(`SELECT thangiv_broker_id, broker_type FROM thangiv_brokers WHERE thangiv_broker_id = ${bid}`);
    if (!acc?.length) throw err(404, 'Thangiv Demat account not found');
    const stock = await tx.getData(
        `SELECT stock_details_id FROM stock_details WHERE stock_details_id = ${sid} AND (is_deleted IS NULL OR is_deleted <> 1)`);
    if (!stock?.length) throw err(404, 'Stock not found');

    if (requestKey) {
        const prior = await findByRequestKeys(tx, [requestKey]);
        if (prior.length) {
            const cur = await lockBalance(tx, sid, bid);
            return { already_processed: true, entry: shapeEntry(prior[0]), balance_after: cur?.quantity ?? null };
        }
    }

    await ensureZeroInit(tx, { stockId: sid, actorId });
    const cur = await lockBalance(tx, sid, bid);
    if (!cur) throw err(409, 'Opening stock has not been entered for this stock and Thangiv Demat account.', 'NOT_INITIALISED');
    if (adjustmentDate < cur.opening_date) {
        // the date is never silently changed: the Admin must correct it
        throw err(409, `Adjustment Date cannot be before the opening date of this stock and account (${cur.opening_date}).`, 'BEFORE_OPENING_DATE');
    }
    const have = toUnits(cur.quantity, { allowZero: true });
    if (type === 'OUT' && units > have) {
        throw err(409, `Insufficient inventory. Available ${cur.quantity}, adjustment ${fromUnits(units)}.`, 'INSUFFICIENT_INVENTORY');
    }

    const { ledger_id } = await recordMovement(tx, {
        stock_details_id: sid, thangiv_broker_id: bid, broker_type: acc[0].broker_type,
        direction: type, source_type: 'ADJUSTMENT', quantity: fromUnits(units), txn_date: adjustmentDate,
        reference: reference ? String(reference).replace(/\s+/g, ' ').trim().slice(0, 100) || null : null,
        request_key: requestKey || null, remark: why, created_by: actorId ?? null,
    });
    const after = type === 'IN' ? have + units : have - units;
    return {
        already_processed: false,
        entry: { ledger_id, thangiv_broker_id: bid, broker_type: acc[0].broker_type, direction: type, quantity: fromUnits(units), txn_date: adjustmentDate },
        balance_before: cur.quantity,
        balance_after: fromUnits(after),
    };
}

function shapeEntry(r) {
    return {
        ledger_id: Number(r.ledger_id), thangiv_broker_id: Number(r.thangiv_broker_id), broker_type: r.broker_type,
        direction: r.direction, source_type: r.source_type, quantity: normalizeQty(r.quantity), txn_date: dateOnly(r.txn_date),
    };
}

/* ----------------------------------------------------------- reconciliation */

/**
 * Read-only consistency check. `getData` is the plain reader. Returns the problems found (empty = consistent)
 * plus advisory cutover notes. Nothing is repaired automatically: a mismatch is investigated by a person.
 */
export async function reconcile(getData, stockId = null) {
    const f = stockId ? `AND x.stock_details_id = ${int(stockId)}` : '';
    const NET = `SELECT stock_details_id, thangiv_broker_id,
                        SUM(CASE WHEN direction = 'IN' THEN quantity ELSE -quantity END) AS net
                   FROM stock_ledger GROUP BY stock_details_id, thangiv_broker_id`;

    const balanceMismatch = await getData(
        `SELECT x.stock_details_id, x.thangiv_broker_id, CAST(x.quantity AS CHAR) AS balance_quantity,
                CAST(IFNULL(l.net, 0) AS CHAR) AS ledger_quantity
           FROM stock_inventory_balance x
           LEFT JOIN (${NET}) l ON l.stock_details_id = x.stock_details_id AND l.thangiv_broker_id = x.thangiv_broker_id
          WHERE ROUND(x.quantity - IFNULL(l.net, 0), 4) <> 0 ${f}`);

    const ledgerWithoutInit = await getData(
        `SELECT x.stock_details_id, x.thangiv_broker_id, CAST(x.net AS CHAR) AS ledger_quantity
           FROM (${NET}) x
           LEFT JOIN stock_inventory_init i ON i.stock_details_id = x.stock_details_id AND i.thangiv_broker_id = x.thangiv_broker_id
          WHERE i.stock_details_id IS NULL ${f}`);

    const initProblems = await getData(
        `SELECT x.stock_details_id, x.thangiv_broker_id, CAST(x.opening_quantity AS CHAR) AS opening_quantity,
                CAST(o.quantity AS CHAR) AS ledger_opening_quantity
           FROM stock_inventory_init x
           LEFT JOIN stock_ledger o ON o.ledger_id = x.opening_ledger_id
          WHERE (o.ledger_id IS NULL OR o.source_type <> 'OPENING' OR ROUND(o.quantity - x.opening_quantity, 4) <> 0) ${f}`);

    const initWithoutBalance = await getData(
        `SELECT x.stock_details_id, x.thangiv_broker_id
           FROM stock_inventory_init x
           LEFT JOIN stock_inventory_balance b ON b.stock_details_id = x.stock_details_id AND b.thangiv_broker_id = x.thangiv_broker_id
          WHERE b.stock_details_id IS NULL ${f}`);

    const negative = await getData(
        `SELECT x.stock_details_id, x.thangiv_broker_id, CAST(x.quantity AS CHAR) AS balance_quantity
           FROM stock_inventory_balance x WHERE x.quantity < 0 ${f}`);

    // advisory: client allocations dated on/after an opening date that the ledger does not contain
    const untracked = await getData(
        `SELECT i.stock_details_id, i.thangiv_broker_id, i.broker_type, DATE_FORMAT(i.opening_date, '%Y-%m-%d') AS opening_date, COUNT(*) AS allocations
           FROM order_thangiv_allocations a
           JOIN order_transactions ot ON ot.order_id = a.order_id
           JOIN stock_inventory_init i ON i.stock_details_id = ot.stock_details_id AND i.thangiv_broker_id = a.thangiv_broker_id
           LEFT JOIN stock_ledger l ON l.allocation_id = a.allocation_id
          WHERE l.ledger_id IS NULL AND DATE(a.created_at) >= i.opening_date ${f.replace('x.', 'i.')}
          GROUP BY i.stock_details_id, i.thangiv_broker_id, i.broker_type, i.opening_date`);

    const partial = await getData(
        `SELECT s.stock_details_id, COUNT(DISTINCT i.thangiv_broker_id) AS initialised,
                (SELECT COUNT(*) FROM thangiv_brokers) AS configured
           FROM stock_details s JOIN stock_inventory_init i ON i.stock_details_id = s.stock_details_id
          ${stockId ? `WHERE s.stock_details_id = ${int(stockId)}` : ''}
          GROUP BY s.stock_details_id HAVING COUNT(DISTINCT i.thangiv_broker_id) < (SELECT COUNT(*) FROM thangiv_brokers)`);

    const problems = {
        balance_mismatch: balanceMismatch || [],
        ledger_without_initialisation: ledgerWithoutInit || [],
        initialisation_mismatch: initProblems || [],
        initialisation_without_balance: initWithoutBalance || [],
        negative_balance: negative || [],
    };
    const count = Object.values(problems).reduce((n, a) => n + a.length, 0);
    return {
        consistent: count === 0,
        problem_count: count,
        problems,
        advisory: {
            // initialised for one configured account but not the other: ST enforcement must not be switched on yet
            partially_initialised_stocks: (partial || []).map((r) => ({ stock_details_id: Number(r.stock_details_id), initialised: Number(r.initialised), configured: Number(r.configured) })),
            // client allocations on/after the opening date that are not in the ledger (see the cutover notes)
            allocations_not_in_ledger: (untracked || []).map((r) => ({ ...r, allocations: Number(r.allocations) })),
        },
        enforcement_started_at: await getEnforcementStartedAt(getData),
    };
}

const stockInventoryHelper = {
    toUnits, fromUnits, normalizeQty, dateOnly, istToday, isRealDate, sqlStr, likeStr, mapLedgerError,
    getConfiguredAccounts, getEnforcementStartedAt, getAvailability, recordMovement, lockBalance, findByRequestKeys,
    initialiseStock, ensureZeroInit, ZERO_INIT_DATE, adjustStock, reconcile,
};
export default stockInventoryHelper;
