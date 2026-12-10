import { normalizeBroker } from '../../helper/textCase.js';
import Joi from 'joi';
import path from 'path';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';

/*
 * Thangiv Brokers master (Thangiv's own NSDL / CDSL demat accounts).
 * Entirely separate from the `broker` master and from user_cmr_details.
 * Admin manages it (role read from users.user_type, never from the request); ST, RM and AM
 * may read the account types that are configured (no document, no ids) to drive the ST modal.
 * At most one NSDL and one CDSL account: UNIQUE(broker_type) in the database plus a check here.
 */

const FIELDS = `thangiv_broker_id, broker_type, broker_name, broker_custom_id, client_id, client_name,
                cmr_document, created_by, updated_by, created_at, updated_on`;
const ALLOWED_DOC_EXT = ['.jpg', '.jpeg', '.png', '.pdf']; // same as the CMR upload form
const forbidden = (m) => new CustomErrorHandler(403, m);

async function requireAdmin(req, next) {
    const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
    if (!actor || actor.user_type !== 'ADMIN') {
        next(forbidden('Only an Admin can manage Thangiv Brokers'));
        return null;
    }
    return actor;
}

const thangivBrokerController = {
    /* GET /thangivBrokers  (ADMIN) full records */
    async getThangivBrokers(req, res, next) {
        try {
            if (!(await requireAdmin(req, next))) return;
            const rows = await getData(`SELECT ${FIELDS} FROM thangiv_brokers ORDER BY broker_type`, next);
            return res.json({ message: 'success', data: rows || [] });
        } catch (err) { next(err); }
    },

    /* GET /thangivBrokers/available  (ST, RM, AM, ADMIN) only the configured types and names */
    async getAvailableThangivBrokers(req, res, next) {
        try {
            const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
            if (!actor || !['ST', 'RM', 'AM', 'ADMIN'].includes(actor.user_type)) {
                return next(forbidden('You are not allowed to view Thangiv Brokers'));
            }
            const rows = await getData(
                `SELECT thangiv_broker_id, broker_type, broker_name FROM thangiv_brokers ORDER BY broker_type`, next);
            return res.json({ message: 'success', data: rows || [] });
        } catch (err) { next(err); }
    },

    /* POST /thangivBroker  (ADMIN) add (no thangiv_broker_id) or edit (with it); multipart, file field cmr_document */
    async addUpdateThangivBroker(req, res, next) {
        try {
            const actor = await requireAdmin(req, next);
            if (!actor) return;

            const schema = Joi.object({
                thangiv_broker_id: Joi.number().integer().positive().optional(),
                broker_type: Joi.string().valid('NSDL', 'CDSL').required(),
                broker_name: Joi.string().trim().min(1).max(200).required(),
                broker_custom_id: Joi.string().trim().pattern(/^[A-Za-z0-9]{8}$/).required()
                    .messages({ 'string.pattern.base': 'Broker ID must be exactly 8 characters' }),
                client_id: Joi.string().trim().pattern(/^[A-Za-z0-9]{8}$/).required()
                    .messages({ 'string.pattern.base': 'Client ID must be exactly 8 characters' }),
                client_name: Joi.string().trim().min(1).max(100).required(),
            });
            const { error, value } = schema.validate({ ...req.body });
            if (error) return next(error);

            const file = req.files?.cmr_document?.[0];
            if (file && !ALLOWED_DOC_EXT.includes(path.extname(file.originalname || file.path || '').toLowerCase())) {
                return next(CustomErrorHandler.badRequest('CMR document must be a JPG, JPEG, PNG or PDF file'));
            }

            const isUpdate = !!value.thangiv_broker_id;
            if (!isUpdate && !file) {
                return next(CustomErrorHandler.badRequest('Please upload the CMR document'));
            }
            if (isUpdate) {
                const cur = await getData(`SELECT thangiv_broker_id FROM thangiv_brokers WHERE thangiv_broker_id = ${Number(value.thangiv_broker_id)}`, next);
                if (!cur?.length) return next(CustomErrorHandler.notFound('Thangiv broker not found'));
            }

            // One account per type (also enforced by UNIQUE(broker_type))
            const dup = await getData(
                `SELECT thangiv_broker_id FROM thangiv_brokers WHERE broker_type = '${value.broker_type}'
                 ${isUpdate ? `AND thangiv_broker_id <> ${Number(value.thangiv_broker_id)}` : ''}`, next);
            if (dup?.length) {
                return next(CustomErrorHandler.alreadyExist(`A Thangiv ${value.broker_type} broker account already exists`));
            }

            // Text case (2026-12-10): every text field upper case
            normalizeBroker(value);
            const data = {
                broker_type: value.broker_type,
                broker_name: value.broker_name,
                broker_custom_id: value.broker_custom_id,
                client_id: value.client_id,
                client_name: value.client_name,
            };
            if (file) data.cmr_document = file.path;

            let id = value.thangiv_broker_id;
            try {
                if (isUpdate) {
                    data.updated_by = actor.user_id;
                    await insertData(`UPDATE thangiv_brokers SET ? WHERE thangiv_broker_id = ${Number(id)}`, data, next);
                } else {
                    data.created_by = actor.user_id;
                    const r = await insertData(`INSERT INTO thangiv_brokers SET ?`, data, next);
                    id = r.insertId;
                }
            } catch (e) {
                if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062)) {
                    return next(CustomErrorHandler.alreadyExist(`A Thangiv ${value.broker_type} broker account already exists`));
                }
                throw e;
            }

            const saved = await getData(`SELECT ${FIELDS} FROM thangiv_brokers WHERE thangiv_broker_id = ${Number(id)}`, next);
            return res.json({
                success: true,
                message: isUpdate ? 'Thangiv broker updated successfully' : 'Thangiv broker added successfully',
                data: saved?.[0] ?? null,
            });
        } catch (err) { next(err); }
    },
};

export default thangivBrokerController;
