import { getData } from './config/index.js';

const investigate = async () => {
    try {
        // 1. Find order TCPL_18
        const orderQuery = `SELECT order_id, user_id, order_custom_id FROM order_transactions WHERE order_custom_id = 'TCPL_18' LIMIT 1`;
        const order = await getData(orderQuery);
        console.log('\n=== ORDER ===');
        console.log(JSON.stringify(order, null, 2));
        
        if (!order || !order[0]) {
            console.log('Order TCPL_18 not found');
            process.exit(0);
        }
        
        const user_id = order[0].user_id;
        const order_id = order[0].order_id;
        
        // 2. Get all PAN records
        const panQuery = `SELECT doc_id, user_id, document_name, is_deleted, pan_verification_status, pan_verified_at FROM user_documents WHERE user_id = ${user_id} AND document_name = 'PAN' ORDER BY doc_id`;
        const pans = await getData(panQuery);
        console.log('\n=== ALL PAN RECORDS FOR USER ' + user_id + ' ===');
        console.log(JSON.stringify(pans, null, 2));
        
        // 3. Get all bank records
        const bankQuery = `SELECT bank_id, user_id, bank_name, is_deleted, bank_verification_status FROM user_bank_details WHERE user_id = ${user_id} ORDER BY bank_id`;
        const banks = await getData(bankQuery);
        console.log('\n=== ALL BANK RECORDS ===');
        console.log(JSON.stringify(banks, null, 2));
        
        process.exit(0);
    } catch (err) {
        console.error('Investigation error:', err);
        process.exit(1);
    }
};

investigate();
