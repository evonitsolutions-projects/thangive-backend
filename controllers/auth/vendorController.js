import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';

/*
 * Vendor Master (Vendor Management / Stock Inventory module, migration 034).
 * ADMIN only: the role is read from users.user_type of the token user (never from the request); every other
 * role gets 403. Business fields are exactly three: Vendor ID (made by the database trigger, VND_01 ...),
 * Vendor Name (unique, case-insensitive: the column collation utf8mb4_general_ci) and Contact Person.
 * There is no delete route (the table also refuses DELETE). The Vendor ID is never accepted from the request:
 * a vendor_custom_id (or any other unknown key) in the body is a validation error.
 */

const FIELDS = `vendor_id, vendor_custom_id, vendor_name, contact_person, created_by, updated_by, created_at, updated_on`;
const forbidden = (m) => new CustomErrorHandler(403, m);

async function requireAdmin(req, next) {
    const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
    if (!actor || actor.user_type !== 'ADMIN') {
        next(forbidden('Only an Admin can manage vendors'));
        return null;
    }
    return actor;
}

// trim and collapse inner whitespace ("Alpha   Traders " -> "Alpha Traders")
const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v);

// SQL string literal / LIKE pattern (same escaping as the report controllers)
const ESC = { '\0': '\\0', '\n': '\\n', '\r': '\\r', '\\': '\\\\', "'": "\\'", '"': '\\"', '\x1a': '\\Z' };
const sqlStr = (v) => `'${String(v).replace(/[\0\n\r\\'"\x1a]/g, (c) => ESC[c])}'`;
const likeStr = (v) => sqlStr(`%${String(v).replace(/[\\%_]/g, '\\$&')}%`);

const isDup = (e) => !!e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062);
const DUP_MESSAGE = 'A vendor with this name already exists (names are not case-sensitive)';

const nameRule = (label) => Joi.string().trim().min(1).max(150).required().messages({
    'string.empty': `${label} is required`,
    'any.required': `${label} is required`,
    'string.max': `${label} must be at most 150 characters`,
});

const vendorController = {
    /* GET /vendors  (ADMIN)  search, pagination, or a single vendor with ?vendor_id= */
    async getVendors(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;

            const { error, value } = Joi.object({
                vendor_id: Joi.number().integer().positive().empty(''),
                search: Joi.string().trim().max(150).allow('').empty('').default(''),
                pagination: Joi.boolean().default(true),
                current_page: Joi.number().integer().min(1).default(1),
                per_page_records: Joi.number().integer().min(1).max(100).default(10),
            }).validate(req.query);
            if (error) return next(error);

            const where = [];
            if (value.vendor_id) where.push(`vendor_id = ${Number(value.vendor_id)}`);
            if (value.search) {
                const like = likeStr(clean(value.search));
                where.push(`(vendor_custom_id LIKE ${like} OR vendor_name LIKE ${like} OR contact_person LIKE ${like})`);
            }
            const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';

            const totalRows = await getData(`SELECT COUNT(*) AS total FROM vendors ${cond}`, next);
            const total = Number(totalRows?.[0]?.total || 0);
            const perPage = value.per_page_records;
            const page = value.current_page;
            const limit = value.pagination ? ` LIMIT ${(page - 1) * perPage}, ${perPage}` : '';

            const rows = await getData(`SELECT ${FIELDS} FROM vendors ${cond} ORDER BY vendor_id ASC${limit}`, next);
            return res.json({
                message: 'success',
                total_records: total,
                number_of_pages: value.pagination ? Math.ceil(total / perPage) : 1,
                currentPage: value.pagination ? page : 1,
                data: rows || [],
            });
        } catch (err) { next(err); }
    },

    /* POST /vendor  (ADMIN)  add (no vendor_id) or edit (with vendor_id); only name and contact person are saved */
    async addUpdateVendor(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;

            const body = { ...(req.body || {}) };
            ['vendor_name', 'contact_person'].forEach((k) => { if (k in body) body[k] = clean(body[k]); });

            // unknown keys (for example vendor_custom_id) are refused: the Vendor ID is made by the database only
            const { error, value } = Joi.object({
                vendor_id: Joi.number().integer().positive().optional(),
                vendor_name: nameRule('Vendor Name'),
                contact_person: nameRule('Contact Person'),
            }).validate(body);
            if (error) return next(error);

            const isUpdate = !!value.vendor_id;
            if (isUpdate) {
                const cur = await getData(`SELECT vendor_id FROM vendors WHERE vendor_id = ${Number(value.vendor_id)}`, next);
                if (!cur?.length) return next(CustomErrorHandler.notFound('Vendor not found'));
            }

            // case-insensitive duplicate check (collation) for a clear message; UNIQUE(vendor_name) is the real guard
            const dup = await getData(
                `SELECT vendor_id FROM vendors WHERE vendor_name = ${sqlStr(value.vendor_name)}
                 ${isUpdate ? `AND vendor_id <> ${Number(value.vendor_id)}` : ''} LIMIT 1`, next);
            if (dup?.length) return next(CustomErrorHandler.alreadyExist(DUP_MESSAGE));

            let id = value.vendor_id;
            try {
                if (isUpdate) {
                    await insertData(
                        `UPDATE vendors SET ? WHERE vendor_id = ${Number(id)}`,
                        { vendor_name: value.vendor_name, contact_person: value.contact_person, updated_by: actor.user_id }, next);
                } else {
                    const r = await insertData(
                        `INSERT INTO vendors SET ?`,
                        { vendor_name: value.vendor_name, contact_person: value.contact_person, created_by: actor.user_id }, next);
                    id = r.insertId;
                }
            } catch (e) {
                if (isDup(e)) return next(CustomErrorHandler.alreadyExist(DUP_MESSAGE));
                throw e;
            }

            const saved = await getData(`SELECT ${FIELDS} FROM vendors WHERE vendor_id = ${Number(id)}`, next);
            return res.json({
                success: true,
                message: isUpdate ? 'Vendor updated successfully' : 'Vendor added successfully',
                data: saved?.[0] ?? null,
            });
        } catch (err) { next(err); }
    },
};

export default vendorController;
