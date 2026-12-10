/**
 * Phase 7: CMR Locking Helper
 * Determines if a CMR can be edited or deleted based on active orders
 */

import { getData } from '../config/index.js';

const cmrLockingHelper = {
    /**
     * Check if there are active orders using this user_id + broker_id combination
     * Active = not fully COMPLETED, not REJECTED, not CANCEL, not cancellation_status=COMPLETED
     */
    async hasActiveOrders(user_id, broker_id, next) {
        try {
            const query = `
                SELECT COUNT(*) as active_count
                FROM order_transactions
                WHERE user_id = ${user_id}
                  AND broker_id = ${broker_id}
                  AND rm_status NOT IN ('REJECTED', 'CANCEL')
                  AND am_status NOT IN ('REJECTED', 'CANCEL')
                  AND st_status NOT IN ('REJECTED', 'CANCEL')
                  AND NOT (rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED')
                  AND COALESCE(cancellation_status, 'NONE') <> 'COMPLETED'
            `;

            const result = await getData(query, next);
            return result?.[0]?.active_count > 0;
        } catch (err) {
            console.error('Error checking active orders:', err);
            return false;
        }
    },

    /**
     * Does the customer have ANY running BUY or SELL order (any broker)? Same definition as
     * hasActiveOrders (not completed, rejected, cancelled or fully refunded), used by the Bank Account and
     * CMR edit / delete rules (helper/kycRecordRules.js). Unlike hasActiveOrders it does NOT swallow
     * database errors: a failed check must refuse the change, not allow it.
     */
    async hasRunningOrders(user_id, next) {
        const uid = Number(user_id);
        if (!Number.isInteger(uid) || uid <= 0) throw new Error('Invalid user id');
        const result = await getData(
            `SELECT COUNT(*) as running_count
                FROM order_transactions
                WHERE user_id = ${uid}
                  AND rm_status NOT IN ('REJECTED', 'CANCEL')
                  AND am_status NOT IN ('REJECTED', 'CANCEL')
                  AND st_status NOT IN ('REJECTED', 'CANCEL')
                  AND NOT (rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED')
                  AND COALESCE(cancellation_status, 'NONE') <> 'COMPLETED'`,
            next
        );
        if (!Array.isArray(result)) throw new Error('Running order check failed');
        return Number(result[0]?.running_count) > 0;
    },

    /**
     * Get active orders for user_id + broker_id (for detailed error messages)
     */
    async getActiveOrders(user_id, broker_id, next) {
        try {
            const query = `
                SELECT
                    order_id,
                    order_custom_id,
                    transaction_type,
                    rm_status,
                    am_status,
                    st_status
                FROM order_transactions
                WHERE user_id = ${user_id}
                  AND broker_id = ${broker_id}
                  AND rm_status NOT IN ('REJECTED', 'CANCEL')
                  AND am_status NOT IN ('REJECTED', 'CANCEL')
                  AND st_status NOT IN ('REJECTED', 'CANCEL')
                  AND NOT (rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED')
                  AND COALESCE(cancellation_status, 'NONE') <> 'COMPLETED'
            `;

            return await getData(query, next);
        } catch (err) {
            console.error('Error fetching active orders:', err);
            return [];
        }
    },

    /**
     * Check if CMR can be edited
     * Allowed if:
     * 1. No active orders exist, OR
     * 2. CMR status is REJECTED AND user is RM or customer (correction allowed)
     */
    async canEditCMR(cmr_id, user_id, broker_id, cmr_verification_status, actor_role, next) {
        try {
            const hasActive = await this.hasActiveOrders(user_id, broker_id, next);

            if (!hasActive) {
                return { allowed: true };
            }

            // Active orders exist - check if correction is allowed (REJECTED + RM/user role)
            if (cmr_verification_status === 'REJECTED' && ['RM', 'user'].includes(actor_role)) {
                return { allowed: true, isCorrectionEdit: true };
            }

            // Active orders exist and correction is not allowed
            return {
                allowed: false,
                blocked: true,
                reason: 'Active orders exist for this broker. CMR cannot be modified while orders are active.'
            };
        } catch (err) {
            console.error('Error checking CMR edit permission:', err);
            return { allowed: false, blocked: true, reason: 'Error checking order status' };
        }
    },

    /**
     * Check if CMR can be deleted
     * Deletion is blocked if any active orders exist (no exceptions, even for REJECTED)
     */
    async canDeleteCMR(cmr_id, user_id, broker_id, next) {
        try {
            const hasActive = await this.hasActiveOrders(user_id, broker_id, next);

            if (hasActive) {
                return {
                    allowed: false,
                    blocked: true,
                    reason: 'Active orders exist for this broker. CMR cannot be deleted while orders are active.'
                };
            }

            return { allowed: true };
        } catch (err) {
            console.error('Error checking CMR delete permission:', err);
            return { allowed: false, blocked: true, reason: 'Error checking order status' };
        }
    },

    /**
     * Get human-readable description of active orders
     */
    formatActiveOrdersError(activeOrders) {
        if (!activeOrders || activeOrders.length === 0) {
            return 'Active orders exist. CMR cannot be modified.';
        }

        const summary = activeOrders
            .map(o => `${o.transaction_type} order ${o.order_custom_id} (${o.rm_status}/${o.am_status}/${o.st_status})`)
            .join(', ');

        return `Active orders found: ${summary}. CMR cannot be modified while orders are active.`;
    }
};

export default cmrLockingHelper;
