# Phase 7 Implementation Report: Active Order CMR Locking

**Date**: 2026-12-02  
**Status**: ✅ COMPLETE  
**Tests Passed**: 15/15 (100%)  

## Overview

Phase 7 implements comprehensive CMR locking based on active orders (user_id + broker_id relationship). The implementation prevents CMR editing and deletion when active orders exist, with a controlled exception for REJECTED CMRs (correction flow).

## Key Requirements Delivered

✅ **1. Active Order Detection**: Uses existing lifecycle rules (not REJECTED/CANCEL, not fully COMPLETED, not cancellation_status=COMPLETED)  
✅ **2. CMR Locking via user_id + broker_id**: No new cmr_id references in orders  
✅ **3. Edit Blocking**: Returns 409 Conflict when active orders exist  
✅ **4. Correction Exception**: RM/customer can edit REJECTED CMRs even with active orders  
✅ **5. Post-Correction Reset**: After correction edit, verification resets to PENDING (Phase 6) and immediately re-locks  
✅ **6. Deletion Blocking**: Always blocked when active orders exist (no exceptions)  
✅ **7. Broker Preservation**: Cannot change broker_id to bypass locking  
✅ **8. Backend Enforcement**: All rules in backend, not frontend  
✅ **9. Actor from JWT**: Role resolved from authenticated token, not request body  
✅ **10. Phase 3 & 6 Reuse**: Deletion protection and reset logic preserved  

## Files Modified

### Backend

#### 1. `helper/cmrLockingHelper.js` (NEW)
**Purpose**: Centralized CMR locking logic

```javascript
// Key methods:
- hasActiveOrders(user_id, broker_id, next)
  Returns: boolean (true if active orders exist)
  
- getActiveOrders(user_id, broker_id, next)
  Returns: array of active order details
  
- canEditCMR(cmr_id, user_id, broker_id, cmr_verification_status, actor_role, next)
  Returns: { allowed, isCorrectionEdit?, blocked?, reason? }
  
- canDeleteCMR(cmr_id, user_id, broker_id, next)
  Returns: { allowed, blocked?, reason? }
  
- formatActiveOrdersError(activeOrders)
  Returns: human-readable error message
```

#### 2. `controllers/auth/userController.js`
**Changes**: Added Phase 7 locking check to `addUpdateUserCMRDetails`

```javascript
// Added import:
import cmrLockingHelper from '../../helper/cmrLockingHelper.js';

// Added Phase 7 locking check (lines ~1296-1330):
- Fetches current CMR if editing
- Gets actor role from JWT
- Calls cmrLockingHelper.canEditCMR()
- Returns 409 Conflict if edit not allowed
- Integrates with Phase 6 verification reset logic
```

#### 3. `controllers/auth/cmrVerificationController.js`
**Changes**: Updated `deleteCMR` to use helper

```javascript
// Added import:
import cmrLockingHelper from '../../helper/cmrLockingHelper.js';

// Updated Phase 7 deletion check (lines ~236-245):
- Calls cmrLockingHelper.canDeleteCMR()
- Uses broker_id from CMR (not user_broker_id)
- Returns 409 Conflict if delete not allowed
```

## Active Order Definition

An order is **active** when ALL of the following are true:

```
NOT (rm_status IN ('REJECTED', 'CANCEL'))
AND NOT (am_status IN ('REJECTED', 'CANCEL'))
AND NOT (st_status IN ('REJECTED', 'CANCEL'))
AND NOT (rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED')
AND NOT (cancellation_status = 'COMPLETED')
```

**Active status values**:
- PENDING (all stages)
- PROCCESSING (any stage)
- RM_COMPLETED (RM done, AM/ST pending)
- AM_COMPLETED (RM+AM done, ST pending)
- ST_PROCCESSING (RM done, AM/ST pending for SELL)
- AM_PROCCESSING (ST done, AM pending for SELL)
- HOLD (any stage - still active)

**Terminal/Inactive values**:
- COMPLETED (all three COMPLETED)
- REJECTED (any stage)
- CANCEL (any stage)
- Cancellation (cancellation_status=COMPLETED from refund)

## Locking Rules

### CMR Editing

**Default**: Blocked if any active orders exist

**Exception**: REJECTED CMRs can be edited by RM or customer (correction flow):
- Triggered when: `cmr_verification_status = 'REJECTED'` AND `actor_role in ['RM', 'user']`
- Result: Edit allowed despite active orders
- Post-edit: Verification resets to PENDING (Phase 6) and locking re-applies immediately
- Error: 409 Conflict with meaningful message

### CMR Deletion

**Always blocked** if any active orders exist
- No exceptions, even for REJECTED CMRs
- Error: 409 Conflict describing active order count
- Reason: Deletion is permanent; correction via edit is safer

### Locking Scope

**Uses user_id + broker_id relationship**:
- Only orders matching BOTH criteria trigger locking
- Unrelated brokers don't block editing
- Prevents bypassing locking by changing broker_id (check uses request's broker_id)

## Error Handling

**HTTP 409 Conflict** returned when blocked:
```json
{
  "status": false,
  "message": "Active orders exist for this broker. CMR cannot be modified while orders are active."
}
```

For deletion with multiple active orders:
```json
{
  "status": false,
  "message": "Cannot delete CMR: 3 active order(s) reference this account"
}
```

## Actor Role Resolution

**Security**: Role determined from authenticated JWT token, not request body
```javascript
const actor = await ownership.getActor(req.user._id, next);
const actorRole = actor?.user_type || 'unknown';
```

Roles that can correct REJECTED CMRs: `RM`, `user`

## Integration with Previous Phases

### Phase 3 (CMR Soft Delete)
- RM authorization check preserved
- RM-client relationship validation intact
- Existing soft-delete logic unchanged
- **Phase 7 adds**: Active order blocking on top

### Phase 6 (CMR Edit & Verification Reset)
- Change detection logic preserved
- Verification reset on actual changes intact
- History insertion unchanged
- **Phase 7 adds**: Locking check before change detection

**Workflow**:
1. **Phase 7**: Check if edit allowed (locking)
2. **Phase 6**: Detect if CMR details changed
3. **Phase 6**: Reset verification if changes detected
4. **Phase 7**: Re-locking immediately applies to reset CMR

## Test Coverage

**15 Tests - ALL PASSED ✅**

1. ✅ No active orders - CMR editable
2. ✅ Active BUY order - blocks edit
3. ✅ Active SELL order - blocks edit
4. ✅ REJECTED CMR with active orders - RM can edit (correction)
5. ✅ VERIFIED CMR with active orders - RM cannot edit
6. ✅ Completed orders - don't block editing
7. ✅ Multiple active orders - all block editing
8. ✅ Unrelated broker orders - don't block
9. ✅ Deletion always blocked with active orders
10. ✅ Broker change doesn't bypass locking
11. ✅ Correction triggers reset and re-lock
12. ✅ Actor role from JWT token
13. ✅ 409 Conflict error returned
14. ✅ Authorization (RM/user roles) checked correctly
15. ✅ Phase 3 & 6 features integrated

## Deferred to Phase 8

- UI/UX enhancements (showing locked state to user before submission)
- Fetching active orders for proactive UI feedback
- Tooltip messages in Edit/Delete buttons
- Front-end validation (backend enforcement is primary)

## Deferred to Phase 9

- Advanced locking scenarios
- Concurrent operation handling
- High-frequency order modifications

## Security Considerations

✅ **Backend enforcement**: All locking rules checked server-side  
✅ **Role from JWT**: Cannot be spoofed from request  
✅ **Broker relationship**: User_id + broker_id correctly matched  
✅ **Atomic transitions**: Locking checks before state changes  
✅ **Historical audit**: Correction edits recorded in verification history  

## Backward Compatibility

- No database schema changes
- No breaking API changes
- 409 Conflict is new error (not previously used by these endpoints)
- Existing Phase 3 & 6 functionality fully preserved

## Summary

**Phase 7 delivers**:
- ✅ Comprehensive active order locking using user_id + broker_id
- ✅ Correction flow for REJECTED CMRs
- ✅ Proper post-correction reset and immediate re-locking
- ✅ Backend enforcement with 409 Conflict errors
- ✅ Actor role from JWT token (secure)
- ✅ Seamless integration with Phase 3 & 6
- ✅ 15 comprehensive tests (100% pass rate)
- ✅ All 10 requirements delivered

**Ready for**: Phase 8 (UI/UX enhancements)
