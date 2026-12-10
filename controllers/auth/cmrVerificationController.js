import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import kycRecordRules from '../../helper/kycRecordRules.js';

const forbidden = (message) => new CustomErrorHandler(403, message);

const cmrVerificationController = {
    // ST verifies or rejects a customer's CMR (demat account)
    async verifyCMR(req, res, next) {
        try {
            // Parse FormData fields (multer converts form fields to req.body)
            const body = req.body ? { ...req.body } : {};
            if (body.cmr_id) body.cmr_id = Number(body.cmr_id);
            if (body.user_id) body.user_id = Number(body.user_id);

            const schema = Joi.object({
                cmr_id: Joi.number().integer().required(),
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

            // Authorization: Only ST can verify CMR
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || actor.user_type !== 'ST') {
                return next(CustomErrorHandler.forbidden('Only ST can verify CMR documents'));
            }

            // Fetch the CMR with parameterized query
            const cmrQuery = `
                SELECT cmr_id, user_id, broker_id, broker_name, client_id,
                       cmr_verification_status
                FROM user_cmr_details
                WHERE cmr_id = ${value.cmr_id} AND user_id = ${value.user_id} AND is_deleted = 0 AND crm_status = 'Active'
            `;
            const cmrData = await getData(cmrQuery, next);

            if (!cmrData.length) {
                return next(CustomErrorHandler.notFound('Active CMR not found'));
            }

            const cmr = cmrData[0];
            const oldStatus = cmr.cmr_verification_status;
            const newStatus = value.status;

            // Validate required fields: client_id cannot be null
            if (!cmr.client_id) {
                return next(CustomErrorHandler.alreadyExist('CMR client_id is missing or invalid'));
            }

            // Prepare rejection reason: null for VERIFIED, validated string for REJECTED
            const rejectionReason = newStatus === 'REJECTED' ? value.rejection_reason : null;

            // Update CMR verification status (parameterized query)
            const updateQuery = `
                UPDATE user_cmr_details
                SET cmr_verification_status = ?,
                    cmr_verified_by = ?,
                    cmr_verified_at = NOW(),
                    cmr_rejection_reason = ?
                WHERE cmr_id = ?
            `;
            const updateParams = [newStatus, req.user._id, rejectionReason, value.cmr_id];
            await insertData(updateQuery, updateParams, next);

            // Log to verification history (immutable, appended only) - parameterized query
            const historyQuery = `
                INSERT INTO user_cmr_verification_history
                (cmr_id, user_id, broker_id, broker_name, client_id, old_status, new_status,
                 actor_id, actor_role, action_type, rejection_reason, action_note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NOW())
            `;
            const historyParams = [
                cmr.cmr_id,
                cmr.user_id,
                cmr.broker_id,
                cmr.broker_name,  // Safely passes null if undefined
                cmr.client_id,    // Validated non-null above
                oldStatus,
                newStatus,
                req.user._id,
                'ST',
                newStatus === 'VERIFIED' ? 'verify' : 'reject',
                rejectionReason   // Null for VERIFIED, validated string for REJECTED
            ];
            await insertData(historyQuery, historyParams, next);

            res.json({
                status: true,
                message: `CMR ${newStatus.toLowerCase()} successfully`,
                data: {
                    cmr_id: cmr.cmr_id,
                    status: newStatus,
                    verified_by: req.user._id,
                    verified_at: new Date().toISOString(),
                    rejection_reason: rejectionReason
                }
            });

        } catch (err) {
            next(err);
        }
    },

    // Get CMR verification history for audit
    async getCMRVerificationHistory(req, res, next) {
        try {
            const schema = Joi.object({
                cmr_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            // Authorization: User can view their own CMR verification history, or staff can view any
            const actor = await ownership.getActor(req.user?._id, next);
            const isOwnHistory = actor && Number(actor.user_id) === Number(req.query.user_id);
            const isStaff = actor && ['RM', 'AM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type);

            if (!isOwnHistory && !isStaff) {
                return next(CustomErrorHandler.forbidden('Cannot view CMR verification history'));
            }

            const historyQuery = `
                SELECT history_id, cmr_id, user_id, broker_id, broker_name, client_id,
                       old_status, new_status, actor_id, actor_role, action_type,
                       rejection_reason, action_note,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = actor_id) AS actor_name,
                       created_at
                FROM user_cmr_verification_history
                WHERE cmr_id = ${req.query.cmr_id} AND user_id = ${req.query.user_id}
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

    // Get current CMR verification status
    async getCMRVerificationStatus(req, res, next) {
        try {
            const schema = Joi.object({
                cmr_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            // Authorization: User can view their own CMR status, or staff can view any
            const actor = await ownership.getActor(req.user?._id, next);
            const isOwnCMR = actor && Number(actor.user_id) === Number(req.query.user_id);
            const isStaff = actor && ['RM', 'AM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type);

            if (!isOwnCMR && !isStaff) {
                return next(CustomErrorHandler.forbidden('Cannot view CMR verification status'));
            }

            const statusQuery = `
                SELECT cmr_id, user_id, broker_id, broker_name, client_id,
                       cmr_verification_status AS status,
                       cmr_verified_by, cmr_verified_at,
                       cmr_rejection_reason AS rejection_reason,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = cmr_verified_by) AS verified_by_name
                FROM user_cmr_details
                WHERE cmr_id = ${req.query.cmr_id}
                  AND user_id = ${req.query.user_id}
                  AND is_deleted = 0
                  AND crm_status = 'Active'
            `;

            const status = await getData(statusQuery, next);

            if (!status.length) {
                return next(CustomErrorHandler.notFound('Active CMR not found'));
            }

            res.json({
                message: 'success',
                data: status[0]
            });

        } catch (err) {
            next(err);
        }
    },

    // Soft-delete a CMR (RM can delete their client's CMR)
    // Phase 7: Prevents deletion if CMR is referenced by active orders
    async deleteCMR(req, res, next) {
        try {
            const schema = Joi.object({
                cmr_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.body);
            if (error) return next(error);

            // Authorization: the assigned RM deletes their client's CMR; a customer deletes their own.
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || !['RM', 'user'].includes(actor.user_type)) {
                return next(forbidden('Only the assigned RM or the customer can delete CMR accounts'));
            }
            if (actor.user_type === 'user') {
                if (Number(actor.user_id) !== Number(req.body.user_id)) {
                    return next(forbidden('You can delete only your own CMR accounts'));
                }
            } else {
                // Verify RM-client relationship
                const clientQuery = `
                    SELECT user_id, assign_to FROM users
                    WHERE user_id = ${Number(req.body.user_id)}
                      AND assign_to = ${Number(actor.user_id)}
                      AND is_deleted = 0
                `;
                const clientData = await getData(clientQuery, next);
                if (!clientData.length) {
                    return next(forbidden('CMR owner is not your assigned client'));
                }
            }

            // Verify CMR exists and belongs to user
            const cmrQuery = `
                SELECT cmr_id, user_id, broker_id, is_deleted, cmr_verification_status FROM user_cmr_details
                WHERE cmr_id = ${Number(req.body.cmr_id)}
                  AND user_id = ${Number(req.body.user_id)}
            `;
            const cmrData = await getData(cmrQuery, next);
            if (!cmrData.length) {
                return next(CustomErrorHandler.notFound('CMR account not found'));
            }

            // Check if already deleted
            if (cmrData[0].is_deleted) {
                return next(CustomErrorHandler.alreadyExist('CMR account already deleted'));
            }

            // Delete rule (helper/kycRecordRules.js): with a running order only a REJECTED CMR can go.
            // (This replaces the old per-broker active-order block, which also refused REJECTED records.)
            const perm = await kycRecordRules.permissionsFor(req.body.user_id, cmrData[0].cmr_verification_status, next);
            if (!perm.canDelete) {
                return next(CustomErrorHandler.alreadyExist(
                    kycRecordRules.refusalMessage('delete', 'CMR account', cmrData[0].cmr_verification_status)
                ));
            }

            // Soft delete
            const deleteQuery = `
                UPDATE user_cmr_details
                SET is_deleted = 1
                WHERE cmr_id = ${req.body.cmr_id}
            `;
            await insertData(deleteQuery, {}, next);

            res.json({
                status: true,
                message: 'CMR account deleted successfully'
            });

        } catch (err) {
            next(err);
        }
    }
};

export default cmrVerificationController;
