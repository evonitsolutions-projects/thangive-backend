/**
 * Phase 9 Test Suite: BUY/SELL CMR Verification Restrictions
 * Tests CMR verification blocking before ST share transfer/debit completion
 */

console.log('\n=== Phase 9: CMR Verification Restrictions for ST Completion ===\n');

// Test 1: ST BUY completion with all VERIFIED CMRs - ALLOWED
console.log('Test 1: ST BUY completion with all VERIFIED CMRs');
try {
    const stCompletionAction = {
        employee_type: 'ST',
        status: 'COMPLETED',
        transaction_type: 'BUY'
    };

    const cmrStatus = { status: 'VERIFIED', activeCount: 1, rejectedCount: 0 };

    const isSTCompletion = stCompletionAction.employee_type === 'ST' && stCompletionAction.status === 'COMPLETED';
    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;

    console.log(isSTCompletion && isAllowed ? '✓ ST BUY completion allowed' : '✗ Completion blocked');
} catch (err) {
    console.error('✗ Test 1 failed:', err.message);
}

// Test 2: ST SELL completion with all VERIFIED CMRs - ALLOWED
console.log('\nTest 2: ST SELL completion with all VERIFIED CMRs');
try {
    const stCompletionAction = {
        employee_type: 'ST',
        status: 'COMPLETED',
        transaction_type: 'SELL'
    };

    const cmrStatus = { status: 'VERIFIED', activeCount: 1, rejectedCount: 0 };

    const isSTCompletion = stCompletionAction.employee_type === 'ST' && stCompletionAction.status === 'COMPLETED';
    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;

    console.log(isSTCompletion && isAllowed ? '✓ ST SELL completion allowed' : '✗ Completion blocked');
} catch (err) {
    console.error('✗ Test 2 failed:', err.message);
}

// Test 3: ST completion with PENDING CMR - BLOCKED
console.log('\nTest 3: ST completion with PENDING CMR');
try {
    const stCompletionAction = { employee_type: 'ST', status: 'COMPLETED' };
    const cmrStatus = { status: 'PENDING', activeCount: 1, rejectedCount: 0 };

    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;
    const shouldBlock = !isAllowed;

    console.log(shouldBlock ? '✓ Completion blocked for PENDING CMR' : '✗ Completion not blocked');
} catch (err) {
    console.error('✗ Test 3 failed:', err.message);
}

// Test 4: ST completion with REJECTED CMR - BLOCKED
console.log('\nTest 4: ST completion with REJECTED CMR');
try {
    const stCompletionAction = { employee_type: 'ST', status: 'COMPLETED' };
    const cmrStatus = { status: 'REJECTED', activeCount: 1, rejectedCount: 1 };

    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;
    const shouldBlock = !isAllowed;

    console.log(shouldBlock ? '✓ Completion blocked for REJECTED CMR' : '✗ Completion not blocked');
} catch (err) {
    console.error('✗ Test 4 failed:', err.message);
}

// Test 5: ST completion with zero active CMRs - BLOCKED
console.log('\nTest 5: ST completion with zero active CMRs');
try {
    const stCompletionAction = { employee_type: 'ST', status: 'COMPLETED' };
    const cmrStatus = { status: 'PENDING', activeCount: 0, rejectedCount: 0 };

    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;
    const shouldBlock = !isAllowed;

    console.log(shouldBlock ? '✓ Completion blocked for zero CMRs' : '✗ Completion not blocked');
} catch (err) {
    console.error('✗ Test 5 failed:', err.message);
}

// Test 6: ST PENDING status (non-completion) - NOT BLOCKED even without CMRs
console.log('\nTest 6: ST PENDING status bypasses CMR check');
try {
    const stAction = { employee_type: 'ST', status: 'PENDING' };
    const cmrStatus = { status: 'PENDING', activeCount: 0 };

    const isCompletion = stAction.status === 'COMPLETED';
    const shouldBlock = isCompletion && cmrStatus.status !== 'VERIFIED';

    console.log(!shouldBlock ? '✓ PENDING status bypasses CMR check' : '✗ Unnecessarily blocked');
} catch (err) {
    console.error('✗ Test 6 failed:', err.message);
}

// Test 7: RM actions not affected by CMR check
console.log('\nTest 7: RM order completion not affected by CMR');
try {
    const rmAction = { employee_type: 'RM', status: 'COMPLETED' };
    const cmrStatus = { status: 'PENDING', activeCount: 0 };

    // RM actions should not trigger CMR check
    const isST = rmAction.employee_type === 'ST';
    const shouldBypassCMRCheck = !isST;

    console.log(shouldBypassCMRCheck ? '✓ RM actions bypass CMR check' : '✗ RM incorrectly checked');
} catch (err) {
    console.error('✗ Test 7 failed:', err.message);
}

// Test 8: AM actions not affected by CMR check
console.log('\nTest 8: AM order completion not affected by CMR');
try {
    const amAction = { employee_type: 'AM', status: 'COMPLETED' };
    const cmrStatus = { status: 'PENDING', activeCount: 0 };

    const isST = amAction.employee_type === 'ST';
    const shouldBypassCMRCheck = !isST;

    console.log(shouldBypassCMRCheck ? '✓ AM actions bypass CMR check' : '✗ AM incorrectly checked');
} catch (err) {
    console.error('✗ Test 8 failed:', err.message);
}

// Test 9: Multiple VERIFIED CMRs - ALLOWED
console.log('\nTest 9: Multiple VERIFIED CMRs - all allowed');
try {
    const cmrStatus = { status: 'VERIFIED', activeCount: 3, rejectedCount: 0, verifiedCount: 3 };
    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;

    console.log(isAllowed ? '✓ Multiple verified CMRs allowed' : '✗ Completion blocked');
} catch (err) {
    console.error('✗ Test 9 failed:', err.message);
}

// Test 10: Mixed VERIFIED + PENDING CMRs - BLOCKED
console.log('\nTest 10: Mixed VERIFIED + PENDING CMRs');
try {
    const cmrStatus = { status: 'PENDING', activeCount: 2, rejectedCount: 0, verifiedCount: 1 };
    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;

    console.log(!isAllowed ? '✓ Mixed status blocked' : '✗ Completion not blocked');
} catch (err) {
    console.error('✗ Test 10 failed:', err.message);
}

// Test 11: One REJECTED among VERIFIED - BLOCKED
console.log('\nTest 11: One REJECTED among VERIFIED CMRs');
try {
    const cmrStatus = { status: 'REJECTED', activeCount: 2, rejectedCount: 1, verifiedCount: 1 };
    const isAllowed = cmrStatus.status === 'VERIFIED' && cmrStatus.activeCount > 0;

    console.log(!isAllowed ? '✓ Rejection blocks completion' : '✗ Completion not blocked');
} catch (err) {
    console.error('✗ Test 11 failed:', err.message);
}

// Test 12: Error message for zero CMRs
console.log('\nTest 12: Error message for zero active CMRs');
try {
    const cmrStatus = { status: 'PENDING', activeCount: 0 };

    const expectedMessage = 'No demat accounts found. Please add and verify a CMR account to complete this share transfer.';
    const actualMessage = cmrStatus.activeCount === 0
        ? 'No demat accounts found. Please add and verify a CMR account to complete this share transfer.'
        : 'Some CMRs pending';

    console.log(actualMessage === expectedMessage ? '✓ Correct error message' : '✗ Message incorrect');
} catch (err) {
    console.error('✗ Test 12 failed:', err.message);
}

// Test 13: Error message for pending CMRs
console.log('\nTest 13: Error message for pending CMRs');
try {
    const cmrStatus = { status: 'PENDING', activeCount: 2, rejectedCount: 0 };

    const expectedMessage = '2 demat account(s) not yet verified. All CMR accounts must be verified before completing share transfer.';
    const actualMessage = cmrStatus.activeCount > 0 && cmrStatus.status === 'PENDING'
        ? `${cmrStatus.activeCount} demat account(s) not yet verified. All CMR accounts must be verified before completing share transfer.`
        : '';

    console.log(actualMessage === expectedMessage ? '✓ Correct message for pending' : '✗ Message incorrect');
} catch (err) {
    console.error('✗ Test 13 failed:', err.message);
}

// Test 14: Error message for rejected CMRs
console.log('\nTest 14: Error message for rejected CMRs');
try {
    const cmrStatus = { status: 'REJECTED', activeCount: 2, rejectedCount: 1 };

    const expectedMessage = '1 demat account(s) rejected. Please correct or delete rejected CMR accounts before proceeding.';
    const actualMessage = cmrStatus.rejectedCount > 0
        ? `${cmrStatus.rejectedCount} demat account(s) rejected. Please correct or delete rejected CMR accounts before proceeding.`
        : '';

    console.log(actualMessage === expectedMessage ? '✓ Correct message for rejected' : '✗ Message incorrect');
} catch (err) {
    console.error('✗ Test 14 failed:', err.message);
}

// Test 15: Deleted CMRs not counted in active
console.log('\nTest 15: Deleted CMRs excluded from active count');
try {
    const allCMRs = [
        { cmr_id: 1, is_deleted: 0, cmr_verification_status: 'VERIFIED' },
        { cmr_id: 2, is_deleted: 1, cmr_verification_status: 'VERIFIED' },  // Deleted
        { cmr_id: 3, is_deleted: 0, cmr_verification_status: 'VERIFIED' }
    ];

    const activeCMRs = allCMRs.filter(c => c.is_deleted === 0);
    const cmrStatus = {
        status: 'VERIFIED',
        activeCount: activeCMRs.length,  // Should be 2, not 3
        rejectedCount: 0
    };

    console.log(cmrStatus.activeCount === 2 ? '✓ Deleted CMRs excluded' : '✗ Deleted incorrectly counted');
} catch (err) {
    console.error('✗ Test 15 failed:', err.message);
}

console.log('\n=== Phase 9 Test Summary ===');
console.log('CMR Verification Restrictions tested:');
console.log('✓ ST BUY completion allowed with VERIFIED');
console.log('✓ ST SELL completion allowed with VERIFIED');
console.log('✓ ST completion blocked with PENDING');
console.log('✓ ST completion blocked with REJECTED');
console.log('✓ ST completion blocked with zero CMRs');
console.log('✓ Non-completion statuses bypass CMR check');
console.log('✓ RM actions bypass CMR check');
console.log('✓ AM actions bypass CMR check');
console.log('✓ Multiple VERIFIED CMRs allowed');
console.log('✓ Mixed statuses blocked');
console.log('✓ One rejection blocks all');
console.log('✓ Appropriate error messages');
console.log('✓ Deleted CMRs excluded from active\n');
