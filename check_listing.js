import { getData } from './config/index.js';

const check = async () => {
    try {
        const user_id = 87;
        const order_id = 18;
        
        // Check what the actual listing query returns
        const listingSql = `
            SELECT ot.order_custom_id, ot.user_id, ot.order_id,
            ot.rm_status, ot.am_status, ot.st_status,
            CASE
                WHEN COALESCE(pan_status.pan_verification_status, 'PENDING') = 'REJECTED' THEN 'REJECTED'
                WHEN COALESCE(bank_counts.has_rejected_bank, 0) = 1 THEN 'REJECTED'
                WHEN COALESCE(pan_status.pan_verification_status, 'PENDING') = 'VERIFIED'
                     AND COALESCE(bank_counts.total_banks, 0) > 0
                     AND COALESCE(bank_counts.verified_banks, 0) = COALESCE(bank_counts.total_banks, 0)
                THEN 'VERIFIED'
                ELSE 'PENDING'
            END AS kyc_status_overall
            FROM order_transactions ot
            LEFT JOIN (
                SELECT user_id, pan_verification_status
                FROM user_documents ud1
                WHERE document_name = 'PAN' AND is_deleted = 0
                AND doc_id = (
                    SELECT MAX(doc_id) FROM user_documents ud2
                    WHERE ud2.user_id = ud1.user_id
                    AND ud2.document_name = 'PAN'
                    AND ud2.is_deleted = 0
                )
            ) pan_status ON pan_status.user_id = ot.user_id
            LEFT JOIN (
                SELECT
                    user_id,
                    COUNT(DISTINCT bank_id) AS total_banks,
                    COUNT(DISTINCT CASE WHEN bank_verification_status = 'VERIFIED' THEN bank_id END) AS verified_banks,
                    CASE WHEN COUNT(DISTINCT CASE WHEN bank_verification_status = 'REJECTED' THEN bank_id END) > 0 THEN 1 ELSE 0 END AS has_rejected_bank
                FROM user_bank_details
                WHERE is_deleted = 0
                GROUP BY user_id
            ) bank_counts ON bank_counts.user_id = ot.user_id
            WHERE ot.order_id = ${order_id}
        `;
        
        const result = await getData(listingSql);
        console.log('\n=== LISTING SQL ACTUAL RESULT ===');
        console.log(JSON.stringify(result, null, 2));
        
        // Also check what getStockOrderList actually returns (more complete)
        const fullListingSql = `
            SELECT ot.order_custom_id, 
            CASE
                WHEN COALESCE(pan_status.pan_verification_status, 'PENDING') = 'REJECTED' THEN 'REJECTED'
                WHEN COALESCE(bank_counts.has_rejected_bank, 0) = 1 THEN 'REJECTED'
                WHEN COALESCE(pan_status.pan_verification_status, 'PENDING') = 'VERIFIED'
                     AND COALESCE(bank_counts.total_banks, 0) > 0
                     AND COALESCE(bank_counts.verified_banks, 0) = COALESCE(bank_counts.total_banks, 0)
                THEN 'VERIFIED'
                ELSE 'PENDING'
            END AS kyc_status_overall,
            COALESCE(pan_status.pan_verification_status, 'PENDING') as pan_in_query,
            COALESCE(bank_counts.total_banks, 0) as banks_total,
            COALESCE(bank_counts.verified_banks, 0) as banks_verified,
            COALESCE(bank_counts.has_rejected_bank, 0) as banks_rejected
            FROM order_transactions ot
            LEFT JOIN stock_details st ON ot.stock_details_id = st.stock_details_id
            LEFT JOIN advisor ad ON ad.advisor_id = ot.advisor_id
            LEFT JOIN broker bro ON bro.broker_id = ot.broker_id
            LEFT JOIN users users ON users.user_id = ot.user_id
            LEFT JOIN stock_price sp ON sp.stock_details_id = st.stock_details_id
            LEFT JOIN (
                SELECT stock_details_id, MAX(stock_price_id) AS latest_id
                FROM stock_price
                GROUP BY stock_details_id
            ) latest ON latest.latest_id = sp.stock_price_id
            LEFT JOIN (
                SELECT user_id, pan_verification_status
                FROM user_documents ud1
                WHERE document_name = 'PAN' AND is_deleted = 0
                AND doc_id = (
                    SELECT MAX(doc_id) FROM user_documents ud2
                    WHERE ud2.user_id = ud1.user_id
                    AND ud2.document_name = 'PAN'
                    AND ud2.is_deleted = 0
                )
            ) pan_status ON pan_status.user_id = ot.user_id
            LEFT JOIN (
                SELECT
                    user_id,
                    COUNT(DISTINCT bank_id) AS total_banks,
                    COUNT(DISTINCT CASE WHEN bank_verification_status = 'VERIFIED' THEN bank_id END) AS verified_banks,
                    CASE WHEN COUNT(DISTINCT CASE WHEN bank_verification_status = 'REJECTED' THEN bank_id END) > 0 THEN 1 ELSE 0 END AS has_rejected_bank
                FROM user_bank_details
                WHERE is_deleted = 0
                GROUP BY user_id
            ) bank_counts ON bank_counts.user_id = ot.user_id
            WHERE ot.order_id = ${order_id}
        `;
        
        const fullResult = await getData(fullListingSql);
        console.log('\n=== FULL LISTING SQL WITH DEBUG FIELDS ===');
        console.log(JSON.stringify(fullResult, null, 2));
        
        process.exit(0);
    } catch (err) {
        console.error('Error:', err);
        process.exit(1);
    }
};

check();
