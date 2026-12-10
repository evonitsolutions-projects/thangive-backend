import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import kycRecordRules from '../../helper/kycRecordRules.js';
import cmrLockingHelper from '../../helper/cmrLockingHelper.js';

const forbidden = (message) => new CustomErrorHandler(403, message);

const bankVerificationController = {
    // AM verifies or rejects a customer's bank account
    async verifyBank(req, res, next) {
        try {
            // Parse FormData fields (multer converts form fields to req.body)
            const body = req.body ? { ...req.body } : {};
            if (body.bank_id) body.bank_id = Number(body.bank_id);
            if (body.user_id) body.user_id = Number(body.user_id);

            const schema = Joi.object({
                bank_id: Joi.number().integer().required(),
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

            // Authorization: Only AM can verify bank accounts
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || actor.user_type !== 'AM') {
                return next(CustomErrorHandler.forbidden('Only AM can verify bank accounts'));
            }

            // Fetch the bank account
            const bankQuery = `
                SELECT bank_id, user_id, bank_name, account_no,
                       bank_verification_status, bank_rejection_reason
                FROM user_bank_details
                WHERE bank_id = ${value.bank_id}
                  AND user_id = ${value.user_id}
                  AND account_status = 'Active'
                  AND is_deleted = 0
            `;
            const bankData = await getData(bankQuery, next);

            if (!bankData.length) {
                return next(CustomErrorHandler.notFound('Bank account not found'));
            }

            const bank = bankData[0];
            const oldStatus = bank.bank_verification_status;
            const newStatus = value.status;

            // Update bank verification status
            const updateQuery = `
                UPDATE user_bank_details
                SET bank_verification_status = '${newStatus}',
                    bank_verified_by = ${req.user._id},
                    bank_verified_at = NOW(),
                    bank_rejection_reason = ${newStatus === 'REJECTED' ? `'${value.rejection_reason.replace(/'/g, "''")}'` : 'NULL'}
                WHERE bank_id = ${value.bank_id}
            `;
            await insertData(updateQuery, {}, next);

            // Log to verification history
            const historyQuery = `
                INSERT INTO user_bank_verification_history
                (bank_id, user_id, bank_name, account_no, old_status, new_status,
                 verified_by, verified_at, rejection_reason)
                VALUES (
                    ${bank.bank_id}, ${bank.user_id}, '${bank.bank_name.replace(/'/g, "''")}',
                    '${bank.account_no.replace(/'/g, "''")}', '${oldStatus}', '${newStatus}',
                    ${req.user._id}, NOW(),
                    ${newStatus === 'REJECTED' ? `'${value.rejection_reason.replace(/'/g, "''")}'` : 'NULL'}
                )
            `;
            await insertData(historyQuery, {}, next);

            res.json({
                status: true,
                message: `Bank account ${newStatus.toLowerCase()} successfully`,
                data: {
                    bank_id: bank.bank_id,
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

    // Get bank account verification history for audit
    async getBankVerificationHistory(req, res, next) {
        try {
            const schema = Joi.object({
                bank_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            // Authorization: User can view their own bank verification history, or staff can view any
            const actor = await ownership.getActor(req.user?._id, next);
            const isOwnHistory = actor && Number(actor.user_id) === Number(req.query.user_id);
            const isStaff = actor && ['AM', 'RM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type);

            if (!isOwnHistory && !isStaff) {
                return next(CustomErrorHandler.forbidden('Cannot view bank verification history'));
            }

            const historyQuery = `
                SELECT history_id, bank_id, user_id, bank_name, account_no,
                       old_status, new_status, verified_by, verified_at, rejection_reason,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = verified_by) AS verified_by_name,
                       created_at
                FROM user_bank_verification_history
                WHERE bank_id = ${req.query.bank_id} AND user_id = ${req.query.user_id}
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

    // Get current bank account verification status
    async getBankVerificationStatus(req, res, next) {
        try {
            const schema = Joi.object({
                bank_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.query);
            if (error) return next(error);

            const statusQuery = `
                SELECT bank_id, user_id, bank_name, account_no, account_holder_name,
                       bank_verification_status AS status,
                       bank_verified_by, bank_verified_at,
                       bank_rejection_reason AS rejection_reason,
                       (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = bank_verified_by) AS verified_by_name
                FROM user_bank_details
                WHERE bank_id = ${req.query.bank_id}
                  AND user_id = ${req.query.user_id}
                  AND status = 'Active'
            `;

            const result = await getData(statusQuery, next);

            if (!result.length) {
                return next(CustomErrorHandler.notFound('Bank account not found'));
            }

            res.json({
                message: 'success',
                data: result[0]
            });

        } catch (err) {
            next(err);
        }
    },

    // Soft-delete a bank account (RM can delete their client's banks)
    // Phase 7: Prevents deletion if bank is referenced by active orders
    // Does the customer have a running order? Used by the RM and customer screens to show which Bank /
    // CMR Edit and Delete buttons are available (the rule itself: helper/kycRecordRules.js, enforced again
    // on every edit and delete). Customer: own id only. RM: assigned clients only.
    async getRecordPermissions(req, res, next) {
        try {
            const { error, value } = Joi.object({ user_id: Joi.number().integer().required() }).validate(req.query);
            if (error) return next(error);
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || !['RM', 'user'].includes(actor.user_type)) {
                return next(forbidden('Not allowed'));
            }
            if (actor.user_type === 'user') {
                if (Number(actor.user_id) !== value.user_id) return next(forbidden('Not allowed'));
            } else {
                const own = await getData(
                    `SELECT user_id FROM users WHERE user_id = ${value.user_id} AND assign_to = ${Number(actor.user_id)} AND is_deleted = 0`,
                    next
                );
                if (!own || !own.length) return next(forbidden('Not your assigned client'));
            }
            const running = await cmrLockingHelper.hasRunningOrders(value.user_id, next);
            return res.json({ status: true, data: { running_order: running } });
        } catch (err) {
            next(err);
        }
    },

    async deleteBank(req, res, next) {
        try {
            const schema = Joi.object({
                bank_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required()
            });

            const { error } = schema.validate(req.body);
            if (error) return next(error);

            // Authorization: the assigned RM deletes their client's banks; a customer deletes their own.
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor || !['RM', 'user'].includes(actor.user_type)) {
                return next(forbidden('Only the assigned RM or the customer can delete bank accounts'));
            }
            if (actor.user_type === 'user') {
                if (Number(actor.user_id) !== Number(req.body.user_id)) {
                    return next(forbidden('You can delete only your own bank accounts'));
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
                    return next(forbidden('Bank owner is not your assigned client'));
                }
            }

            // Verify bank exists and belongs to user
            const bankQuery = `
                SELECT bank_id, user_id, is_deleted, bank_verification_status FROM user_bank_details
                WHERE bank_id = ${Number(req.body.bank_id)}
                  AND user_id = ${Number(req.body.user_id)}
            `;
            const bankData = await getData(bankQuery, next);
            if (!bankData.length) {
                return next(CustomErrorHandler.notFound('Bank account not found'));
            }

            // Check if already deleted
            if (bankData[0].is_deleted) {
                return next(CustomErrorHandler.alreadyExist('Bank account already deleted'));
            }

            // Delete rule (helper/kycRecordRules.js): with a running order only a REJECTED bank can go
            const perm = await kycRecordRules.permissionsFor(req.body.user_id, bankData[0].bank_verification_status, next);
            if (!perm.canDelete) {
                return next(CustomErrorHandler.alreadyExist(
                    kycRecordRules.refusalMessage('delete', 'bank account', bankData[0].bank_verification_status)
                ));
            }

            // Prevent deletion if bank is referenced by active orders
            // Active = not in final reject/cancel state
            const activeOrderQuery = `
                SELECT COUNT(*) as count FROM order_transactions
                WHERE bank_id = ${req.body.bank_id}
                  AND user_id = ${req.body.user_id}
                  AND NOT (rm_status IN ('REJECTED', 'CANCEL')
                           AND am_status IN ('REJECTED', 'CANCEL')
                           AND st_status IN ('REJECTED', 'CANCEL'))
                  AND NOT (cancellation_status = 'COMPLETED')
            `;
            const activeOrders = await getData(activeOrderQuery, next);
            if (activeOrders[0]?.count > 0) {
                return next(CustomErrorHandler.alreadyExist(
                    `Cannot delete bank: ${activeOrders[0].count} active order(s) reference this account`
                ));
            }

            // Soft delete
            const deleteQuery = `
                UPDATE user_bank_details
                SET is_deleted = 1
                WHERE bank_id = ${Number(req.body.bank_id)}
            `;
            await insertData(deleteQuery, {}, next);

            res.json({
                status: true,
                message: 'Bank account deleted successfully'
            });

        } catch (err) {
            next(err);
        }
    }
};

export default bankVerificationController;
