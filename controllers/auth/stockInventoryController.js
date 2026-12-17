import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import withTransaction from '../../helper/withTransaction.js';
import inv from '../../helper/stockInventoryHelper.js';
import { sectorName } from '../../helper/sectorSearch.js';

/*
 * Stock Inventory core (Phase 3): the inventory report, opening stock, stock adjustment, availability and
 * reconciliation. The role is read from users.user_type of the token user, never from the request.
 *   ADMIN : report, stock options, opening stock, adjustment, reconciliation, availability
 *   ST    : availability only (used later by the share transfer screen)
 *   other : 403
 * Balances are never written here: every change is an INSERT into stock_ledger and the database triggers
 * maintain stock_inventory_balance (see helper/stockInventoryHelper.js). ST_ENFORCEMENT_STARTED_AT is only
 * read. No existing ST / order handler is touched.
 */

const forbidden = (m) => new CustomErrorHandler(403, m);

async function requireRole(req, next, roles, message) {
    const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
    if (!actor || !roles.includes(actor.user_type)) {
        next(forbidden(message));
        return null;
    }
    return actor;
}

const requireAdmin = (req, next) => requireRole(req, next, ['ADMIN'], 'Only an Admin can manage stock inventory');

const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v);
const intId = Joi.number().integer().positive();
// quantities arrive as strings or numbers; the helper validates precision with integer arithmetic
const qtyField = Joi.alternatives().try(Joi.string().trim().max(40), Joi.number());
const requestKey = Joi.string().trim().pattern(/^[A-Za-z0-9_-]{8,50}$/).messages({ 'string.pattern.base': 'request_key is invalid' });

/** Run a write transaction; the helper throws mapped application errors, anything else is passed on. */
const inTx = (fn) => withTransaction(fn);

const stockInventoryController = {
    /* GET /stock-inventory  (ADMIN)  stock-wise report: NSDL, CDSL, total, initialisation status */
    async getInventory(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({
                search: Joi.string().trim().max(150).allow('').empty('').default(''),
                status: Joi.string().valid('ALL', 'INITIALISED', 'PARTIAL', 'NOT_INITIALISED').default('ALL'),
                current_page: Joi.number().integer().min(1).default(1),
                per_page_records: Joi.number().integer().min(1).max(100).default(10),
            }).validate(req.query);
            if (error) return next(error);

            const where = [`(s.is_deleted IS NULL OR s.is_deleted <> 1)`];
            if (value.search) {
                const like = inv.likeStr(clean(value.search));
                where.push(`(s.company_name LIKE ${like} OR s.script_name LIKE ${like} OR ${sectorName('s')} LIKE ${like})`);
            }
            const configured = Number((await getData(`SELECT COUNT(*) AS n FROM thangiv_brokers`, next))?.[0]?.n || 0);
            // initialisation status of a stock = how many of the configured accounts have an opening row
            const initCount = `(SELECT COUNT(*) FROM stock_inventory_init i0 WHERE i0.stock_details_id = s.stock_details_id)`;
            if (value.status === 'NOT_INITIALISED') where.push(`${initCount} = 0`);
            if (value.status === 'INITIALISED') where.push(`${initCount} > 0 AND ${initCount} >= ${configured}`);
            if (value.status === 'PARTIAL') where.push(`${initCount} > 0 AND ${initCount} < ${configured}`);
            const cond = `WHERE ${where.join(' AND ')}`;

            const total = Number((await getData(`SELECT COUNT(*) AS n FROM stock_details s ${cond}`, next))?.[0]?.n || 0);
            const perPage = value.per_page_records;
            const page = value.current_page;

            const rows = await getData(
                `SELECT s.stock_details_id, s.company_name, s.script_name,
                        MAX(CASE WHEN i.broker_type = 'NSDL' THEN 1 ELSE 0 END) AS nsdl_initialised,
                        MAX(CASE WHEN i.broker_type = 'CDSL' THEN 1 ELSE 0 END) AS cdsl_initialised,
                        CAST(SUM(CASE WHEN i.broker_type = 'NSDL' THEN b.quantity ELSE 0 END) AS CHAR) AS nsdl_quantity,
                        CAST(SUM(CASE WHEN i.broker_type = 'CDSL' THEN b.quantity ELSE 0 END) AS CHAR) AS cdsl_quantity,
                        CAST(IFNULL(SUM(b.quantity), 0) AS CHAR) AS total_quantity,
                        COUNT(i.thangiv_broker_id) AS initialised_accounts,
                        DATE_FORMAT(MIN(i.opening_date), '%Y-%m-%d') AS opening_date
                   FROM stock_details s
                   LEFT JOIN stock_inventory_init i ON i.stock_details_id = s.stock_details_id
                   LEFT JOIN stock_inventory_balance b ON b.stock_details_id = i.stock_details_id AND b.thangiv_broker_id = i.thangiv_broker_id
                  ${cond}
                  GROUP BY s.stock_details_id, s.company_name, s.script_name
                  ORDER BY s.company_name ASC, s.stock_details_id ASC
                  LIMIT ${(page - 1) * perPage}, ${perPage}`, next);

            const data = (rows || []).map((r) => {
                const n = Number(r.initialised_accounts || 0);
                const nsdl = Number(r.nsdl_initialised) === 1;
                const cdsl = Number(r.cdsl_initialised) === 1;
                return {
                    stock_details_id: Number(r.stock_details_id),
                    company_name: r.company_name,
                    script_name: r.script_name,
                    nsdl_initialised: nsdl,
                    cdsl_initialised: cdsl,
                    // null = the account is not initialised (shown as "-", not as zero)
                    nsdl_quantity: nsdl ? inv.normalizeQty(r.nsdl_quantity) : null,
                    cdsl_quantity: cdsl ? inv.normalizeQty(r.cdsl_quantity) : null,
                    total_quantity: inv.normalizeQty(r.total_quantity),
                    initialisation_status: n === 0 || configured === 0 ? 'NOT_INITIALISED' : n >= configured ? 'INITIALISED' : 'PARTIAL',
                    opening_date: inv.dateOnly(r.opening_date),
                };
            });
            return res.json({
                message: 'success',
                total_records: total,
                number_of_pages: Math.ceil(total / perPage),
                currentPage: page,
                configured_accounts: configured,
                data,
            });
        } catch (err) { next(err); }
    },

    /* GET /stock-inventory/stock-options  (ADMIN)  stocks of the Stock Master for the dialogs */
    async getStockOptions(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({
                search: Joi.string().trim().max(150).allow('').empty('').default(''),
                limit: Joi.number().integer().min(1).max(500).default(200),
            }).validate(req.query);
            if (error) return next(error);
            const where = [`(is_deleted IS NULL OR is_deleted <> 1)`];
            if (value.search) {
                const like = inv.likeStr(clean(value.search));
                where.push(`(company_name LIKE ${like} OR script_name LIKE ${like} OR ${sectorName('stock_details')} LIKE ${like})`);
            }
            const rows = await getData(
                `SELECT stock_details_id, company_name, script_name FROM stock_details
                  WHERE ${where.join(' AND ')} ORDER BY company_name ASC, stock_details_id ASC LIMIT ${value.limit}`, next);
            return res.json({ message: 'success', data: rows || [] });
        } catch (err) { next(err); }
    },

    /* GET /stock-inventory/availability?stock_details_id=  (ADMIN, ST)  available quantity per Demat account */
    async getAvailability(req, res, next) {
        try {
            if (!(await requireRole(req, next, ['ADMIN', 'ST'], 'Only an Admin or Share Transfer user can view stock availability'))) return;
            const { error, value } = Joi.object({ stock_details_id: intId.required() }).validate(req.query);
            if (error) return next(error);
            const stock = await getData(
                `SELECT stock_details_id, company_name, script_name FROM stock_details
                  WHERE stock_details_id = ${value.stock_details_id} AND (is_deleted IS NULL OR is_deleted <> 1)`, next);
            if (!stock?.length) return next(CustomErrorHandler.notFound('Stock not found'));
            await inTx((tx) => inv.ensureZeroInit(tx, { stockId: value.stock_details_id })); // default zero initialisation (idempotent)
            const a = await inv.getAvailability(getData_(next), value.stock_details_id);
            return res.json({
                message: 'success',
                data: { ...a, company_name: stock[0].company_name, script_name: stock[0].script_name,
                        enforcement_started_at: await inv.getEnforcementStartedAt(getData_(next)) },
            });
        } catch (err) { next(err); }
    },

    /* POST /stock-inventory/opening: manual opening stock is switched off (2026-12-15). Stocks are initialised
       with zero automatically; the original implementation is kept below as saveOpeningManual for future use. */
    async saveOpening(req, res, next) {
        return next(new CustomErrorHandler(410, 'Manual opening stock is not available. Stocks are initialised with zero automatically; record holdings through Vendor Stock Purchase.'));
    },

    /* NOT ROUTED (kept for possible future use) */
    async saveOpeningManual(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({
                stock_details_id: intId.required(),
                opening_date: Joi.string().trim().required().messages({ 'any.required': 'Opening Date is required', 'string.empty': 'Opening Date is required' }),
                nsdl_quantity: qtyField.allow('').optional(),
                cdsl_quantity: qtyField.allow('').optional(),
                request_key: requestKey.optional(),
            }).validate(req.body || {});
            if (error) return next(error);

            const quantities = {};
            if (value.nsdl_quantity !== undefined) quantities.NSDL = String(value.nsdl_quantity).trim();
            if (value.cdsl_quantity !== undefined) quantities.CDSL = String(value.cdsl_quantity).trim();

            const result = await inTx((tx) => inv.initialiseStock(tx, {
                stockId: value.stock_details_id, openingDate: value.opening_date, quantities,
                actorId: actor.user_id, requestKey: value.request_key,
            }));
            const availability = await inv.getAvailability(getData_(next), value.stock_details_id);
            return res.json({
                success: true,
                message: result.already_processed ? 'This request was already processed' : 'Opening stock saved successfully',
                already_processed: result.already_processed,
                data: { entries: result.entries, availability },
            });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },

    /* POST /stock-inventory/adjustment  (ADMIN)  correct a physical discrepancy (append-only) */
    async saveAdjustment(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({
                stock_details_id: intId.required(),
                thangiv_broker_id: intId.required().messages({ 'any.required': 'Demat Account is required' }),
                adjustment_type: Joi.string().valid('IN', 'OUT').required().messages({ 'any.only': 'Adjustment Type must be Stock IN or Stock OUT', 'any.required': 'Adjustment Type is required' }),
                quantity: qtyField.required(),
                adjustment_date: Joi.string().trim().required().messages({ 'any.required': 'Adjustment Date is required', 'string.empty': 'Adjustment Date is required' }),
                reason: Joi.string().trim().min(1).max(500).required().messages({ 'any.required': 'Reason is required', 'string.empty': 'Reason is required' }),
                reference: Joi.string().trim().max(100).allow('').optional(),
                request_key: requestKey.optional(),
            }).validate(req.body || {});
            if (error) return next(error);

            const result = await inTx((tx) => inv.adjustStock(tx, {
                stockId: value.stock_details_id, brokerId: value.thangiv_broker_id, type: value.adjustment_type,
                quantity: String(value.quantity).trim(), adjustmentDate: value.adjustment_date, reason: value.reason,
                reference: value.reference, actorId: actor.user_id, requestKey: value.request_key,
            }));
            return res.json({
                success: true,
                message: result.already_processed ? 'This request was already processed' : 'Stock adjustment saved successfully',
                already_processed: result.already_processed,
                data: result,
            });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },

    /* GET /stock-inventory/reconcile?stock_details_id=  (ADMIN)  read-only ledger / balance check */
    async reconcile(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({ stock_details_id: intId.optional() }).validate(req.query);
            if (error) return next(error);
            const r = await inv.reconcile(getData_(next), value.stock_details_id || null);
            return res.json({ message: 'success', data: r });
        } catch (err) { next(err); }
    },
};

// the shared reader takes (sql, next); the helper takes a one-argument reader
function getData_(next) { return (sql) => getData(sql, next); }

export default stockInventoryController;
