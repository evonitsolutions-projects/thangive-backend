import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';

const panVerificationController = {
    // AM verifies or rejects a customer's PAN document
    async verifyPAN(req, res, next) {
        try {
            // Parse FormData fields (multer converts form fields to req.body)
            const body = req.body ? { ...req.body } : {};
            if (body.doc_id) body.doc_id = Number(body.doc_id);
            if (body.user_id) body.user_id = Number(body.user_id);

            const schema = Joi.object({
                doc_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required(),
                status: Joi.string().valid('VERIFIED', 'REJECTED').required(),
                rejection_reason: Joi.when('status', {
                    is: 'REJECTED',
                    then: Joi.string().trim().min(1).max(500).required(),
                    otherwise: Joi.string().allow(null, '').optional()
                })
            });

            const { error, value } = schema.validate(body);
            if (error) return next(error);

            // Authorization: Only AM can verify PAN
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || actor.user_type !== 'AM') {
                return next(CustomErrorHandler.forbidden('Only AM can verify PAN documents'));
            }

            // Fetch the PAN document
            const panQuery = `
                SELECT ud.doc_id, ud.user_id, ud.document_name, ud.document_number,
                       ud.pan_verification_status, ud.pan_rejection_reason
                FROM user_documents ud
                WHERE ud.doc_id = ${value.doc_id}
                  AND ud.user_id = ${value.user_id}
                  AND ud.document_name = 'PAN'
                  AND IFNULL(ud.is_deleted, 0) = 0
            `;
            const panData = await getData(panQuery, next);

            if (!panData.length) {
                return next(CustomErrorHandler.notFound('PAN document not found'));
            }

            const pan = panData[0];
            const oldStatus = pan.pan_verification_status;
            const newStatus = value.status;

            // Update PAN verification status
            const updateQuery = `
                UPDATE user_documents
                SET pan_verification_status = '${newStatus}',
                    pan_verified_by = ${req.user._id},
                    pan_verified_at = NOW(),
                    pan_rejection_reason = ${newStatus === 'REJECTED' ? `'${value.rejection_reason}'` : 'NULL'}
                WHERE doc_id = ${value.doc_id}
            `;
            await insertData(updateQuery, {}, next);

            // Log to verification history
            const historyQuery = `
                INSERT INTO user_document_verification_history
                (doc_id, user_id, document_name, document_number, old_status, new_status,
                 verified_by, verified_at, rejection_reason)
                VALUES (
                    ${pan.doc_id}, ${pan.user_id}, '${pan.document_name}',
                    '${pan.document_number}', '${oldStatus}', '${newStatus}',
                    ${req.user._id}, NOW(),
                    ${newStatus === 'REJECTED' ? `'${value.rejection_reason}'` : 'NULL'}
                )
            `;
            await insertData(historyQuery, {}, next);

            res.json({
                status: true,
                message: `PAN ${newStatus.toLowerCase()} successfully`,
                data: {
                    doc_id: pan.doc_id,
                    status: newStatus,
                    verified_by: req.user._id,
                    verified_at: new Date().toISOString(),
                    rejection_reason: value.rejection_reason || null
                }
            });

        } catch (err) {
            next(err);
        }
    },

    // Get PAN verification history for audit
    async getPANVerificationHistory(req, res, next) {
        try {
            const schema = Joi.object({
                doc_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            // Authorization: User can view their own PAN verification history, or AM/ADMIN/SM/ST can view any
            const actor = await ownership.getActor(req.user?._id, next);
            const isOwnHistory = actor && Number(actor.user_id) === Number(req.query.user_id);
            const isStaff = actor && ['AM', 'RM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type);

            if (!isOwnHistory && !isStaff) {
                return next(CustomErrorHandler.forbidden('Cannot view PAN verification history'));
            }

            const historyQuery = `
                SELECT history_id, doc_id, user_id, document_name, document_number,
                       old_status, new_status, verified_by, verified_at, rejection_reason,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = verified_by) AS verified_by_name,
                       created_at
                FROM user_document_verification_history
                WHERE doc_id = ${req.query.doc_id} AND user_id = ${req.query.user_id}
                ORDER BY created_at DESC
            `;

            const history = await getData(historyQuery, next);

            res.json({
                message: 'success',
                data: history || []
            });

        } catch (err) {
            next(err);
        }
    },

    // Get current PAN verification status
    async getPANVerificationStatus(req, res, next) {
        try {
            const schema = Joi.object({
                doc_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            const statusQuery = `
                SELECT doc_id, user_id, document_number,
                       pan_verification_status AS status,
                       pan_verified_by, pan_verified_at,
                       pan_rejection_reason AS rejection_reason,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = pan_verified_by) AS verified_by_name
                FROM user_documents
                WHERE doc_id = ${req.query.doc_id}
                  AND user_id = ${req.query.user_id}
                  AND document_name = 'PAN'
                  AND IFNULL(is_deleted, 0) = 0
            `;

            const status = await getData(statusQuery, next);

            if (!status.length) {
                return next(CustomErrorHandler.notFound('PAN document not found'));
            }

            res.json({
                message: 'success',
                data: status[0]
            });

        } catch (err) {
            next(err);
        }
    }
};

export default panVerificationController;
