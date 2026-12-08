import { getData } from '../config/index.js';

const kycHelper = {
    // Get KYC verification summary for a user
    // Phase 9: Returns PAN status, bank verification counts, overall status
    async getKYCStatus(user_id, next) {
        try {
            // Get PAN status with verifier name
            const panQuery = `
                SELECT ud.pan_verification_status, ud.document_number, ud.pan_verified_at,
                       ud.pan_rejection_reason, ud.pan_verified_by,
                       CONCAT(u.first_name, ' ', u.last_name) AS pan_verified_by_name
                FROM user_documents ud
                LEFT JOIN users u ON u.user_id = ud.pan_verified_by
                WHERE ud.user_id = ${user_id} AND ud.document_name = 'PAN' AND ud.is_deleted = 0
                LIMIT 1
            `;
            const panData = await getData(panQuery, next);
            const panStatus = panData[0]?.pan_verification_status || 'PENDING';
            const panNumber = panData[0]?.document_number || null;
            const panVerifiedBy = panData[0]?.pan_verified_by_name;
            const panVerifiedAt = panData[0]?.pan_verified_at;
            const panRejectionReason = panData[0]?.pan_rejection_reason;

            // Get active bank statuses with verifier names
            const bankQuery = `
                SELECT ubd.bank_id, ubd.bank_name, ubd.account_no, ubd.account_holder_name, ubd.bank_verification_status,
                       ubd.bank_verified_by, ubd.bank_verified_at, ubd.bank_rejection_reason,
                       CONCAT(u.first_name, ' ', u.last_name) AS bank_verified_by_name
                FROM user_bank_details ubd
                LEFT JOIN users u ON u.user_id = ubd.bank_verified_by
                WHERE ubd.user_id = ${user_id} AND ubd.is_deleted = 0
                ORDER BY ubd.bank_id
            `;
            const banks = await getData(bankQuery, next);

            // Calculate counts
            const verifiedCount = banks.filter(b => b.bank_verification_status === 'VERIFIED').length;
            const rejectedCount = banks.filter(b => b.bank_verification_status === 'REJECTED').length;
            const pendingCount = banks.filter(b => b.bank_verification_status === 'PENDING').length;

            // Calculate overall status
            let overallStatus = 'PENDING';
            if (panStatus === 'REJECTED' || rejectedCount > 0) {
                overallStatus = 'REJECTED';
            } else if (panStatus === 'VERIFIED' && verifiedCount === banks.length && banks.length > 0) {
                overallStatus = 'VERIFIED';
            }

            return {
                panStatus,
                panNumber,
                panVerifiedBy,
                panVerifiedAt,
                panRejectionReason,
                banks,
                verifiedCount,
                rejectedCount,
                pendingCount,
                totalBanks: banks.length,
                overallStatus
            };
        } catch (err) {
            console.error('Error getting KYC status:', err);
            return null;
        }
    },

    // Check if PAN/bank is locked due to active order
    // Phase 9: Returns true if locked (active order exists)
    async isKYCLocked(user_id, next) {
        try {
            const query = `
                SELECT COUNT(*) as count
                FROM order_transactions
                WHERE user_id = ${user_id}
                  AND NOT (rm_status IN ('REJECTED', 'CANCEL')
                           AND am_status IN ('REJECTED', 'CANCEL')
                           AND st_status IN ('REJECTED', 'CANCEL'))
                  AND NOT (cancellation_status = 'COMPLETED')
                LIMIT 1
            `;
            const result = await getData(query, next);
            return result[0]?.count > 0;
        } catch (err) {
            console.error('Error checking KYC lock:', err);
            return false;
        }
    }
};

export default kycHelper;
