import { getData, insertData } from '../config/index.js';
import { holderChanged } from './bankHolderHelper.js';
import { sameText } from './textCase.js';

const verificationResetHelper = {
    // Check if PAN details changed (document_number or document_path)
    async hasPANChanged(doc_id, newData, next) {
        const query = `
            SELECT document_number, document_path
            FROM user_documents
            WHERE doc_id = ${doc_id}
        `;
        const old = await getData(query, next);
        if (!old.length) return false;

        return old[0].document_number !== newData.document_number ||
               old[0].document_path !== newData.document_path;
    },

    // Check if bank details changed (name, account_no, account_type, ifsc_code, branch, statement,
    // account_holder_name). The holder name (migration 030) only counts when the request sends it and
    // its normalised, case-insensitive value differs (holderChanged); an omitted field never counts.
    async hasBankChanged(bank_id, newData, next) {
        const query = `
            SELECT bank_name, account_no, account_type, ifsc_code, branch, statement, account_holder_name
            FROM user_bank_details
            WHERE bank_id = ${bank_id}
        `;
        const old = await getData(query, next);
        if (!old.length) return false;

        // Capitalisation-only or spacing-only edits (text case standardization) never count as a change.
        return !sameText(old[0].bank_name, newData.bank_name) ||
               old[0].account_no !== newData.account_no ||
               !sameText(old[0].account_type, newData.account_type) ||
               old[0].ifsc_code !== newData.ifsc_code ||
               !sameText(old[0].branch, newData.branch) ||
               old[0].statement !== newData.statement ||
               holderChanged(old[0].account_holder_name, newData);
    },

    // Reset PAN verification (called within transaction)
    // Phase 8: Only resets if changes detected; records actor in history
    async resetPANVerification(doc_id, user_id, actor_id, reason, next) {
        try {
            const currentQuery = `
                SELECT doc_id, document_number, pan_verification_status
                FROM user_documents
                WHERE doc_id = ${doc_id} AND user_id = ${user_id}
                  AND document_name = 'PAN'
            `;
            const current = await getData(currentQuery, next);
            if (!current.length || current[0].pan_verification_status === 'PENDING') {
                return false;
            }

            const oldStatus = current[0].pan_verification_status;

            const resetQuery = `
                UPDATE user_documents
                SET pan_verification_status = 'PENDING',
                    pan_verified_by = NULL,
                    pan_verified_at = NULL,
                    pan_rejection_reason = NULL
                WHERE doc_id = ${doc_id}
            `;
            await insertData(resetQuery, {}, next);

            const historyQuery = `
                INSERT INTO user_document_verification_history
                (doc_id, user_id, document_name, document_number, old_status, new_status,
                 verified_by, verified_at, rejection_reason, created_at)
                VALUES (
                    ${doc_id}, ${user_id}, 'PAN',
                    '${current[0].document_number.replace(/'/g, "''")}', '${oldStatus}', 'PENDING',
                    ${actor_id}, NOW(),
                    '${reason.replace(/'/g, "''")}', NOW()
                )
            `;
            await insertData(historyQuery, {}, next);
            return true;
        } catch (err) {
            console.error('Error resetting PAN verification:', err);
            return false;
        }
    },

    // Reset bank account verification (called within transaction)
    // Phase 8: Only resets if changes detected; records actor in history
    async resetBankVerification(bank_id, user_id, actor_id, reason, next) {
        try {
            const currentQuery = `
                SELECT bank_id, bank_name, account_no, bank_verification_status
                FROM user_bank_details
                WHERE bank_id = ${bank_id} AND user_id = ${user_id}
            `;
            const current = await getData(currentQuery, next);
            if (!current.length || current[0].bank_verification_status === 'PENDING') {
                return false;
            }

            const oldStatus = current[0].bank_verification_status;

            const resetQuery = `
                UPDATE user_bank_details
                SET bank_verification_status = 'PENDING',
                    bank_verified_by = NULL,
                    bank_verified_at = NULL,
                    bank_rejection_reason = NULL
                WHERE bank_id = ${bank_id}
            `;
            await insertData(resetQuery, {}, next);

            const historyQuery = `
                INSERT INTO user_bank_verification_history
                (bank_id, user_id, bank_name, account_no, old_status, new_status,
                 verified_by, verified_at, rejection_reason, created_at)
                VALUES (
                    ${bank_id}, ${user_id}, '${current[0].bank_name.replace(/'/g, "''")}',
                    '${current[0].account_no.replace(/'/g, "''")}', '${oldStatus}', 'PENDING',
                    ${actor_id}, NOW(),
                    '${reason.replace(/'/g, "''")}', NOW()
                )
            `;
            await insertData(historyQuery, {}, next);
            return true;
        } catch (err) {
            console.error('Error resetting bank verification:', err);
            return false;
        }
    },

    // Phase 6: Check if CMR details changed (broker_id, client_id, client_name, cmr_document, cmr_password)
    async hasCMRChanged(cmr_id, newData, next) {
        const query = `
            SELECT broker_id, client_id, client_name, cmr_document, cmr_password
            FROM user_cmr_details
            WHERE cmr_id = ${cmr_id}
        `;
        const old = await getData(query, next);
        if (!old.length) return false;

        // Capitalisation-only or spacing-only edits never count as a change.
        return old[0].broker_id != newData.broker_id ||
               !sameText(old[0].client_id, newData.client_id) ||
               !sameText(old[0].client_name, newData.client_name) ||
               old[0].cmr_document !== newData.cmr_document ||
               old[0].cmr_password !== newData.cmr_password;
    },

    // Phase 6: Reset CMR verification (called within transaction)
    // Only resets if changes detected; records actor in history
    async resetCMRVerification(cmr_id, user_id, actor_id, actor_role, reason, next) {
        try {
            const currentQuery = `
                SELECT cmr_id, broker_id, broker_id as broker_name, client_id, cmr_verification_status
                FROM user_cmr_details
                WHERE cmr_id = ${cmr_id} AND user_id = ${user_id}
            `;
            const current = await getData(currentQuery, next);
            if (!current.length || current[0].cmr_verification_status === 'PENDING') {
                return false;
            }

            const oldStatus = current[0].cmr_verification_status;

            // Get broker name for history
            const brokerQuery = `
                SELECT broker_name FROM broker WHERE broker_id = ${current[0].broker_id}
            `;
            const brokerData = await getData(brokerQuery, next);
            const brokerName = brokerData?.length ? brokerData[0].broker_name : '';

            const resetQuery = `
                UPDATE user_cmr_details
                SET cmr_verification_status = 'PENDING',
                    cmr_verified_by = NULL,
                    cmr_verified_at = NULL,
                    cmr_rejection_reason = NULL
                WHERE cmr_id = ${cmr_id}
            `;
            await insertData(resetQuery, {}, next);

            const historyQuery = `
                INSERT INTO user_cmr_verification_history
                (cmr_id, user_id, broker_id, broker_name, client_id, old_status, new_status,
                 actor_id, actor_role, action_type, rejection_reason, action_note, created_at)
                VALUES (
                    ${cmr_id}, ${user_id}, ${current[0].broker_id}, '${brokerName.replace(/'/g, "''")}',
                    '${current[0].client_id.replace(/'/g, "''")}', '${oldStatus}', 'PENDING',
                    ${actor_id}, '${actor_role}', 'edit',
                    NULL,
                    '${reason.replace(/'/g, "''")}', NOW()
                )
            `;
            await insertData(historyQuery, {}, next);
            return true;
        } catch (err) {
            console.error('Error resetting CMR verification:', err);
            return false;
        }
    }
};

export default verificationResetHelper;
