/**
 * Phase 9: CMR Verification Validator
 * Validates CMR verification status before ST share transfer/debit completion
 */

import cmrStatusCalculator from './cmrStatusCalculator.js';
import { CustomErrorHandler } from '../service/index.js';

const cmrVerificationValidator = {
    /**
     * Validate CMR status before ST completion
     * Returns { allowed, status, counts, reason } or throws error
     */
    async validateCMRForSTCompletion(user_id, next) {
        try {
            const cmrStatus = await cmrStatusCalculator.calculateOverallStatus(user_id, next);

            // Allow only if at least 1 active CMR AND all VERIFIED
            if (cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0) {
                return {
                    allowed: true,
                    status: 'VERIFIED',
                    activeCount: cmrStatus.activeCount
                };
            }

            // Block if PENDING
            if (cmrStatus.status === 'PENDING') {
                return {
                    allowed: false,
                    status: 'PENDING',
                    activeCount: cmrStatus.activeCount,
                    reason: cmrStatus.activeCount === 0
                        ? 'No demat accounts found. Please add and verify a CMR account to complete this share transfer.'
                        : `${cmrStatus.activeCount} demat account(s) not yet verified. All CMR accounts must be verified before completing share transfer.`
                };
            }

            // Block if REJECTED
            if (cmrStatus.status === 'REJECTED') {
                return {
                    allowed: false,
                    status: 'REJECTED',
                    activeCount: cmrStatus.activeCount,
                    rejectedCount: cmrStatus.rejectedCount,
                    reason: `${cmrStatus.rejectedCount} demat account(s) rejected. Please correct or delete rejected CMR accounts before proceeding.`
                };
            }

            // Fallback
            return {
                allowed: false,
                status: cmrStatus.status,
                activeCount: cmrStatus.activeCount,
                reason: 'CMR verification incomplete'
            };
        } catch (err) {
            console.error('Error validating CMR for ST completion:', err);
            return {
                allowed: false,
                status: 'ERROR',
                reason: 'Error checking CMR verification status'
            };
        }
    },

    /**
     * Create CMR error response for API
     */
    createCMRError(validationResult) {
        return CustomErrorHandler.alreadyExist(validationResult.reason);
    },

    /**
     * Check if order status change is ST completion
     */
    isSTCompletion(employee_type, currentStatus, newStatus) {
        return (
            employee_type === 'ST' &&
            newStatus === 'COMPLETED' &&
            currentStatus !== 'COMPLETED'
        );
    }
};

export default cmrVerificationValidator;
