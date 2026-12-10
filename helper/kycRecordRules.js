/*
 * Bank Account and CMR edit / delete rules (2026-12-10). One rule for both record types, applied to each
 * record on its own verification status. The statuses are only ever set by the AM (bank) and ST (CMR)
 * verification workflows, so a REJECTED record is always a recorded rejection.
 *
 *   customer has a running BUY or SELL order:
 *     PENDING   edit allowed   delete refused
 *     VERIFIED  edit refused   delete refused
 *     REJECTED  edit allowed   delete allowed
 *   no running order: edit and delete allowed (existing data-integrity rules still apply to delete).
 *
 * "Running" = cmrLockingHelper.hasRunningOrders (completed, rejected, cancelled and fully refunded orders
 * are not running). The frontend has an UX copy of this table (src/utils/kycRecordRules.js).
 */
import cmrLockingHelper from './cmrLockingHelper.js';

export const normalizeStatus = (status) => {
    const s = String(status || 'PENDING').toUpperCase();
    return ['PENDING', 'VERIFIED', 'REJECTED'].includes(s) ? s : 'PENDING';
};

export function recordPermissions(status, hasRunningOrder) {
    if (!hasRunningOrder) return { canEdit: true, canDelete: true };
    const s = normalizeStatus(status);
    return { canEdit: s !== 'VERIFIED', canDelete: s === 'REJECTED' };
}

export const refusalMessage = (action, label, status) =>
    `Cannot ${action} a ${normalizeStatus(status)} ${label} while the customer has a running order.` +
    (action === 'edit' ? ' Only PENDING or REJECTED records can be edited.' : ' Only a REJECTED record can be deleted.');

/** Reads the running-order flag and returns the permissions of one record. Throws on database errors. */
export async function permissionsFor(user_id, status, next) {
    const running = await cmrLockingHelper.hasRunningOrders(user_id, next);
    return { running, ...recordPermissions(status, running) };
}

export default { normalizeStatus, recordPermissions, refusalMessage, permissionsFor };
