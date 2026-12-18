import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import withTransaction from '../../helper/withTransaction.js';
import inv from '../../helper/stockInventoryHelper.js';
import vp from '../../helper/vendorPurchaseHelper.js';
import { stockClass } from '../../helper/sectorSearch.js';

/*
 * Vendor Stock Purchase (Phase 4), ADMIN only (role from users.user_type, never from the request).
 *   GET  /vendor-purchases           list / one purchase with its ledger rows (?vst_id=)
 *   GET  /vendor-purchases/options   vendors and configured Thangiv Demat accounts for the form
 *   POST /vendor-purchase            add, or edit a PENDING purchase when vst_id is sent
 *   POST /vendor-purchase/confirm    confirm share receipt (ledger IN + RECEIVED, one transaction)
 *   POST /vendor-purchase/cancel     cancel a PENDING purchase
 *   POST /vendor-purchase/reverse    reverse a RECEIVED purchase (reason required)
 * Balances are never written here; see helper/vendorPurchaseHelper.js. Vendor Stock Sell does not exist.
 */

const forbidden = (m) => new CustomErrorHandler(403, m);

async function requireAdmin(req, next) {
    const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
    if (!actor || actor.user_type !== 'ADMIN') {
        next(forbidden('Only an Admin can manage vendor stock purchases'));
        return null;
    }
    return actor;
}

const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v);
const intId = Joi.number().integer().positive();
const num = Joi.alternatives().try(Joi.string().trim().max(40), Joi.number());
const dateStr = Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/);
const STATUSES = ['PENDING', 'RECEIVED', 'CANCELLED', 'REVERSED'];

const vendorPurchaseController = {
    async getPurchases(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const { error, value } = Joi.object({
                vst_id: intId.optional(),
                search: Joi.string().trim().max(150).allow('').empty('').default(''),
                status: Joi.string().valid('ALL', ...STATUSES).default('ALL'),
                vendor_id: intId.optional(),
                stock_details_id: intId.optional(),
                broker_type: Joi.string().valid('NSDL', 'CDSL').optional(),
                from_date: dateStr.optional(),
                to_date: dateStr.optional(),
                current_page: Joi.number().integer().min(1).default(1),
                per_page_records: Joi.number().integer().min(1).max(100).default(10),
            }).validate(req.query);
            if (error) return next(error);
            if (value.from_date && !inv.isRealDate(value.from_date)) return next(new CustomErrorHandler(422, 'From Date is not a valid date'));
            if (value.to_date && !inv.isRealDate(value.to_date)) return next(new CustomErrorHandler(422, 'To Date is not a valid date'));
            if (value.from_date && value.to_date && value.from_date > value.to_date) return next(new CustomErrorHandler(400, 'From Date cannot be after To Date'));

            const where = [`v.txn_type = 'PURCHASE'`];
            if (value.vst_id) where.push(`v.vst_id = ${value.vst_id}`);
            if (value.status !== 'ALL') where.push(`v.status = ${inv.sqlStr(value.status)}`);
            if (value.vendor_id) where.push(`v.vendor_id = ${value.vendor_id}`);
            if (value.stock_details_id) where.push(`v.stock_details_id = ${value.stock_details_id}`);
            if (value.broker_type) where.push(`v.broker_type = ${inv.sqlStr(value.broker_type)}`);
            if (value.from_date) where.push(`v.txn_date >= ${inv.sqlStr(value.from_date)}`);
            if (value.to_date) where.push(`v.txn_date <= ${inv.sqlStr(value.to_date)}`);
            if (value.search) {
                const like = inv.likeStr(clean(value.search));
                where.push(`(v.vst_custom_id LIKE ${like} OR vd.vendor_name LIKE ${like} OR s.company_name LIKE ${like} OR s.script_name LIKE ${like} OR ${stockClass('s')} LIKE ${like})`);
            }
            const cond = `WHERE ${where.join(' AND ')}`;
            const join = `FROM vendor_stock_transactions v LEFT JOIN vendors vd ON vd.vendor_id = v.vendor_id LEFT JOIN stock_details s ON s.stock_details_id = v.stock_details_id`;

            const total = Number((await getData(`SELECT COUNT(*) AS n ${join} ${cond}`, next))?.[0]?.n || 0);
            const perPage = value.per_page_records;
            const page = value.current_page;
            const rows = await getData(`${vp.SELECT_PURCHASE} ${cond} ORDER BY v.vst_id DESC LIMIT ${(page - 1) * perPage}, ${perPage}`, next);
            const data = (rows || []).map(vp.shapeRow);

            let ledger;
            if (value.vst_id && data.length) {
                ledger = ((await getData(
                    `SELECT ledger_id, direction, source_type, CAST(quantity AS CHAR) AS quantity, CAST(price_per_share AS CHAR) AS price_per_share,
                            DATE_FORMAT(txn_date, '%Y-%m-%d') AS txn_date, reverses_ledger_id, remark, created_by, created_at
                       FROM stock_ledger WHERE vst_id = ${value.vst_id} ORDER BY ledger_id`, next)) || [])
                    .map((l) => ({ ...l, quantity: inv.normalizeQty(l.quantity), txn_date: inv.dateOnly(l.txn_date) }));
            }
            return res.json({
                message: 'success', total_records: total, number_of_pages: Math.ceil(total / perPage), currentPage: page,
                data, ...(ledger ? { ledger } : {}),
            });
        } catch (err) { next(err); }
    },

    async getOptions(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const vendors = await getData(`SELECT vendor_id, vendor_custom_id, vendor_name FROM vendors ORDER BY vendor_name ASC`, next);
            const accounts = await inv.getConfiguredAccounts((sql) => getData(sql, next));
            return res.json({ message: 'success', data: { vendors: vendors || [], accounts } });
        } catch (err) { next(err); }
    },

    /* POST /vendor-purchase: add, or edit a PENDING purchase when vst_id is sent */
    async savePurchase(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({
                vst_id: intId.optional(),
                vendor_id: intId.required().messages({ 'any.required': 'Vendor is required' }),
                stock_details_id: intId.required().messages({ 'any.required': 'Stock is required' }),
                txn_date: Joi.string().trim().required().messages({ 'any.required': 'Purchase Date is required', 'string.empty': 'Purchase Date is required' }),
                thangiv_broker_id: intId.required().messages({ 'any.required': 'Receiving Demat Account is required' }),
                price_per_share: num.required().messages({ 'any.required': 'Purchase Price Per Share is required' }),
                quantity: num.required().messages({ 'any.required': 'Quantity is required' }),
                remark: Joi.string().trim().max(500).allow('').optional(),
            }).validate(req.body || {});
            if (error) return next(error);

            const fields = {
                vendorId: value.vendor_id, stockId: value.stock_details_id, txnDate: value.txn_date, brokerId: value.thangiv_broker_id,
                price: String(value.price_per_share).trim(), quantity: String(value.quantity).trim(), remark: value.remark,
            };
            const purchase = await withTransaction((tx) => (value.vst_id
                ? vp.editPurchase(tx, value.vst_id, fields, actor.user_id)
                : vp.addPurchase(tx, fields, actor.user_id)));
            return res.json({ success: true, message: value.vst_id ? 'Purchase updated successfully' : 'Purchase added successfully', data: purchase });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },

    async confirmReceipt(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({ vst_id: intId.required() }).validate(req.body || {});
            if (error) return next(error);
            const result = await withTransaction((tx) => vp.confirmReceipt(tx, value.vst_id, actor.user_id));
            return res.json({ success: true, message: 'Share receipt confirmed. Stock added to the Demat account.', data: result });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },

    async cancelPurchase(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({ vst_id: intId.required() }).validate(req.body || {});
            if (error) return next(error);
            const purchase = await withTransaction((tx) => vp.cancelPurchase(tx, value.vst_id, actor.user_id));
            return res.json({ success: true, message: 'Purchase cancelled', data: purchase });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },

    async reversePurchase(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;
            const { error, value } = Joi.object({
                vst_id: intId.required(),
                reason: Joi.string().trim().min(1).max(500).required().messages({ 'any.required': 'Reversal reason is required', 'string.empty': 'Reversal reason is required' }),
            }).validate(req.body || {});
            if (error) return next(error);
            const result = await withTransaction((tx) => vp.reversePurchase(tx, value.vst_id, value.reason, actor.user_id));
            return res.json({ success: true, message: 'Purchase reversed. Stock deducted from the Demat account.', data: result });
        } catch (err) { next(inv.mapLedgerError(err)); }
    },
};

export default vendorPurchaseController;
