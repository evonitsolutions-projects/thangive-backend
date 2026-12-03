/**
 * Phase 8: CMR Status Calculator
 * Calculates overall CMR status for a customer based on active CMR records
 */

import { getData } from '../config/index.js';

const cmrStatusCalculator = {
    /**
     * Get all active CMR records for a user (not deleted, crm_status = 'Active')
     * Joins with broker master to get broker name if null in CMR table
     */
    async getActiveCMRs(user_id, next) {
        try {
            const query = `
                SELECT
                    ucd.cmr_id,
                    ucd.user_id,
                    ucd.broker_id,
                    COALESCE(ucd.broker_name, b.broker_name) AS broker_name,
                    ucd.client_id,
                    ucd.client_name,
                    ucd.cmr_verification_status,
                    ucd.cmr_verified_by,
                    ucd.cmr_verified_at,
                    ucd.cmr_rejection_reason,
                    ucd.crm_status,
                    ucd.is_deleted,
                    ucd.created_at
                FROM user_cmr_details ucd
                LEFT JOIN broker b ON ucd.broker_id = b.broker_id
                WHERE ucd.user_id = ${user_id}
                  AND ucd.is_deleted = 0
                  AND ucd.crm_status = 'Active'
                ORDER BY ucd.created_at ASC
            `;

            const cmrs = await getData(query, next);
            return cmrs || [];
        } catch (err) {
            console.error('Error fetching active CMRs:', err);
            return [];
        }
    },

    /**
     * Calculate overall CMR status based on active CMR records
     * - REJECTED if any active CMR is rejected
     * - VERIFIED only when at least one active CMR exists and ALL are verified
     * - PENDING otherwise (including zero active CMRs)
     */
    async calculateOverallStatus(user_id, next) {
        try {
            const activeCMRs = await this.getActiveCMRs(user_id, next);

            // No active CMRs -> PENDING
            if (activeCMRs.length === 0) {
                return {
                    status: 'PENDING',
                    activeCount: 0,
                    rejectedCount: 0,
                    verifiedCount: 0
                };
            }

            // Check for rejected CMRs
            const rejectedCMRs = activeCMRs.filter(c => c.cmr_verification_status === 'REJECTED');
            if (rejectedCMRs.length > 0) {
                return {
                    status: 'REJECTED',
                    activeCount: activeCMRs.length,
                    rejectedCount: rejectedCMRs.length,
                    verifiedCount: activeCMRs.filter(c => c.cmr_verification_status === 'VERIFIED').length,
                    rejectionReason: rejectedCMRs[0].cmr_rejection_reason // First rejection reason
                };
            }

            // Check if all are verified
            const verifiedCount = activeCMRs.filter(c => c.cmr_verification_status === 'VERIFIED').length;
            if (verifiedCount === activeCMRs.length) {
                return {
                    status: 'VERIFIED',
                    activeCount: activeCMRs.length,
                    rejectedCount: 0,
                    verifiedCount: verifiedCount
                };
            }

            // Some are PENDING or mixed -> PENDING
            return {
                status: 'PENDING',
                activeCount: activeCMRs.length,
                rejectedCount: 0,
                verifiedCount: verifiedCount
            };
        } catch (err) {
            console.error('Error calculating CMR status:', err);
            return { status: 'PENDING', activeCount: 0, rejectedCount: 0, verifiedCount: 0 };
        }
    },

    /**
     * Get CMR Details for modal (all active CMRs + overall status)
     * Used for the eye icon modal on ST share transfer pages
     */
    async getCMRDetails(user_id, next) {
        try {
            const activeCMRs = await this.getActiveCMRs(user_id, next);
            const overallStatus = await this.calculateOverallStatus(user_id, next);

            // Enhance CMR records with verified_by_name
            const enrichedCMRs = await Promise.all(
                activeCMRs.map(async (cmr) => {
                    if (cmr.cmr_verified_by) {
                        try {
                            const nameQuery = `
                                SELECT CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, '')) as name
                                FROM users
                                WHERE user_id = ${cmr.cmr_verified_by}
                                LIMIT 1
                            `;
                            const nameResult = await getData(nameQuery, next);
                            cmr.verified_by_name = nameResult?.[0]?.name || 'Unknown';
                        } catch (err) {
                            cmr.verified_by_name = 'Unknown';
                        }
                    }
                    return cmr;
                })
            );

            return {
                overall_status: overallStatus.status,
                active_count: overallStatus.activeCount,
                rejected_count: overallStatus.rejectedCount,
                verified_count: overallStatus.verifiedCount,
                cmrs: enrichedCMRs
            };
        } catch (err) {
            console.error('Error getting CMR details:', err);
            return {
                overall_status: 'PENDING',
                active_count: 0,
                rejected_count: 0,
                verified_count: 0,
                cmrs: []
            };
        }
    },

    /**
     * Format CMR status for order list responses
     * Adds cmr_verification_status and cmr_status_details to each order row
     */
    async formatOrderListWithCMRStatus(orders, next) {
        try {
            const enrichedOrders = await Promise.all(
                orders.map(async (order) => {
                    const statusData = await this.calculateOverallStatus(order.user_id, next);
                    return {
                        ...order,
                        cmr_verification_status: statusData.status,
                        cmr_status_summary: {
                            status: statusData.status,
                            active_count: statusData.activeCount,
                            rejected_count: statusData.rejectedCount,
                            verified_count: statusData.verifiedCount
                        }
                    };
                })
            );

            return enrichedOrders;
        } catch (err) {
            console.error('Error formatting orders with CMR status:', err);
            return orders;
        }
    }
};

export default cmrStatusCalculator;
