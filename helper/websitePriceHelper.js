import { getData } from '../config/index.js';

/*
 * Approval-time Website Price snapshot (order_transactions.rm_approval_website_price, migration 031).
 *
 * The value is the valid stock_price.today_prices in force (today IST, else the latest earlier date) at the moment the RM approves
 * (or re-approves) the price of an eligible Partner BUY order. It is read here, on the server, and never
 * accepted from a request. Used only by the BUY partner commission formula (helper/commissionHelper.js).
 *
 * The column exists only after migration 031. It is detected through information_schema (same pattern as
 * refundHelper.hasRequestId): a found column is remembered, a missing one is re-checked after a minute.
 * Without it every reader gets NULL and every caller keeps the old behaviour.
 */
let column = { exists: false, checkedAt: 0 };
const RECHECK_MS = 60 * 1000;

const websitePriceHelper = {
    /** true when order_transactions.rm_approval_website_price exists (migration 031 applied) */
    async hasColumn(next) {
        if (column.exists) return true;
        if (Date.now() - column.checkedAt < RECHECK_MS) return false;
        const rows = await getData(
            `SELECT COUNT(*) AS c FROM information_schema.columns
             WHERE table_schema = DATABASE() AND table_name = 'order_transactions'
               AND column_name = 'rm_approval_website_price'`,
            next
        );
        column = { exists: Number(rows?.[0]?.c || 0) > 0, checkedAt: Date.now() };
        return column.exists;
    },

    /** SQL expression for the snapshot of the order aliased `alias` (NULL when the column is missing) */
    sql(alias, has) {
        return has ? `${alias}.rm_approval_website_price` : 'NULL';
    },

    /** Test hook: forget the cached detection. */
    _reset() {
        column = { exists: false, checkedAt: 0 };
    },

    /**
     * Eligible = Partner BUY order that goes through the commission workflow: transaction BUY, placed
     * through a partner (addedPartnerID), not an advisor-2 BUY (never commissioned), not mark-as-sold.
     * SELL orders never get a snapshot.
     */
    isEligibleOrder(order) {
        if (!order) return false;
        return (
            String(order.transaction_type).toUpperCase() === 'BUY' &&
            Number(order.addedPartnerID) > 0 &&
            Number(order.advisor_id) !== 2 &&
            Number(order.markAsSold || 0) !== 1
        );
    },

    /**
     * The snapshot is frozen once the partner has verified the order (verify >= 1, which includes the
     * AM-paid state 2) or a commission row exists: those commission records must not change.
     */
    isFrozen(order, commissionRowCount) {
        return Number(order?.verify || 0) >= 1 || Number(commissionRowCount || 0) > 0;
    },

    /** Today's calendar date in IST (YYYY-MM-DD), the convention used by the other app-entered dates. */
    istToday(nowMs = Date.now()) {
        return new Date(nowMs + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    },

    /**
     * The valid Website Price in force at RM price approval: the price dated today (IST); when today has
     * none, the latest valid price of an earlier date. Chosen by the actual price date (present_date)
     * in descending order, ties broken by the newest stock_price_id (the existing tie rule). Excluded:
     * future-dated rows, NULL / zero / negative / non-numeric prices and rows without a date.
     * `run` is tx.getData inside the approval transaction.
     * Returns { price, price_date, source: 'TODAY' | 'PREVIOUS' } (price rounded to 2 decimals), or null
     * when the stock has no valid price on or before today (the caller reports that and invents nothing).
     */
    async latestPrice(run, stockDetailsId, nowMs = Date.now()) {
        const today = websitePriceHelper.istToday(nowMs);
        const rows = await run(
            `SELECT today_prices, DATE_FORMAT(present_date, '%Y-%m-%d') AS price_date FROM stock_price
              WHERE stock_details_id = ${Number(stockDetailsId)}
                AND present_date IS NOT NULL
                AND DATE(present_date) <= '${today}'
                AND today_prices IS NOT NULL
                AND today_prices > 0
              ORDER BY present_date DESC, stock_price_id DESC
              LIMIT 1`
        );
        const raw = rows?.[0]?.today_prices;
        if (raw === null || raw === undefined || raw === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n <= 0) return null;
        const price_date = String(rows[0].price_date).slice(0, 10);
        return {
            price: Math.round((n + Number.EPSILON) * 100) / 100,
            price_date,
            source: price_date === today ? 'TODAY' : 'PREVIOUS',
        };
    },
};

export default websitePriceHelper;
