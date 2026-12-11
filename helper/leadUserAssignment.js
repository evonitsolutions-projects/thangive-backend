// helper/leadUserAssignment.js
//
// Immediate Partner assignment for a NEW user that an RM creates from a Partner Lead
// (partner_stock_orders row). Used only by userController.rmCreateUpdateUser.
//
// Rules (all enforced here, never by the browser):
//   - The Partner id is derived from the lead (partner_stock_orders.user_id). It is the same for a
//     lead the partner created and for a lead an RM created on the partner's behalf.
//   - Eligible lead: exists, status Pending or Approved, not yet linked to an order, prospect not deleted,
//     partner is an active verified PARTNER.
//   - Ownership (RM caller): COALESCE(pso.owner_rm_id, partner.partner_rm_id, partner.assign_to) must be the RM
//     (the same rule the "View Partner Orders" list uses). ADMIN / SM are not restricted.
//   - Identity: when the prospect has a phone or an email, the new user's phone / WhatsApp (last 10 digits) or
//     email must match one of them.
//   - One user per lead: partner_stock_orders.matched_user_id is set in the same transaction (the lead row is
//     locked FOR UPDATE, so two concurrent requests cannot both succeed). A lead whose matched user still exists
//     (not soft-deleted) answers 409; a lead whose matched user was deleted may be used again.
//   - The user row (with assign_partner) and the user_partner_association_history row are written in ONE
//     transaction (reason LEAD_USER_CREATION, order_id NULL). The completion hook
//     (completionHook.js) is not changed: when the order completes it finds the same partner and writes nothing.
//   - Needs migration 032 (history enum value LEAD_USER_CREATION) and migration 013 (matched_user_id); checked once
//     through information_schema, the user is NOT created when either is missing (fail closed).
//   - matched_user_id is not read by any other code (order conversion, lists and reports ignore it).

import { getData } from '../config/index.js';
import { CustomErrorHandler } from '../service/index.js';
import withTransaction from './withTransaction.js';

const ELIGIBLE_STATUSES = ['Pending', 'Approved'];
let reasonSupportedCache = false;

const last10 = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);
const lowerEmail = (v) => String(v ?? '').trim().toLowerCase();

const LEAD_SQL = (id, lock) => `
    SELECT pso.partener_order_id, pso.user_id AS partner_id, pso.status, pso.order_id,
           COALESCE(pso.owner_rm_id, pu.partner_rm_id, pu.assign_to) AS owner_rm_id,
           pu.user_type AS partner_type, pu.is_deleted AS partner_deleted, pu.is_verified AS partner_verified,
           pso.matched_user_id, mu.user_id AS matched_exists, mu.is_deleted AS matched_deleted,
           pp.phone AS prospect_phone, pp.email AS prospect_email, pp.is_deleted AS prospect_deleted
      FROM partner_stock_orders pso
      LEFT JOIN users pu ON pu.user_id = pso.user_id
      LEFT JOIN users mu ON mu.user_id = pso.matched_user_id
      LEFT JOIN partner_prospects pp ON pp.partner_prospect_id = pso.partner_prospect_id
     WHERE pso.partener_order_id = ${Number(id)}
     LIMIT 1${lock ? ' FOR UPDATE' : ''}`;

/** Throws CustomErrorHandler when the lead cannot be used; returns the lead row otherwise. */
export function checkLead(lead, actor, userFields) {
    if (!lead) throw CustomErrorHandler.notFound('Partner lead not found');
    if (actor.user_type === 'RM' && Number(lead.owner_rm_id) !== Number(actor.user_id)) {
        throw new CustomErrorHandler(403, 'This partner lead does not belong to you');
    }
    if (!ELIGIBLE_STATUSES.includes(lead.status) || (lead.order_id != null && Number(lead.order_id) > 0)) {
        throw CustomErrorHandler.badRequest('This partner lead is not eligible for user creation (rejected or already converted)');
    }
    if (lead.matched_user_id != null && lead.matched_exists != null && Number(lead.matched_deleted) === 0) {
        throw CustomErrorHandler.alreadyExist('A user has already been created from this partner lead');
    }
    if (lead.prospect_deleted != null && Number(lead.prospect_deleted) !== 0) {
        throw CustomErrorHandler.badRequest('The prospect of this lead has been deleted');
    }
    if (lead.partner_type !== 'PARTNER' || Number(lead.partner_deleted) !== 0 || Number(lead.partner_verified) !== 1) {
        throw CustomErrorHandler.badRequest('The partner of this lead is not active');
    }
    const pPhone = last10(lead.prospect_phone);
    const pEmail = lowerEmail(lead.prospect_email);
    if (pPhone || pEmail) {
        const phoneOk = !!pPhone && [userFields.phone_number, userFields.whatsapp_number].some((p) => last10(p) === pPhone);
        const emailOk = !!pEmail && lowerEmail(userFields.email) === pEmail;
        if (!phoneOk && !emailOk) {
            throw CustomErrorHandler.badRequest('The user details do not match the partner lead (phone or email)');
        }
    }
    return lead;
}

export async function loadLead(leadId, next) {
    const rows = await getData(LEAD_SQL(leadId, false), next);
    return rows && rows.length ? rows[0] : null;
}

/** True when migration 032 (history enum value) and migration 013 (matched_user_id) are applied. */
export async function historyReasonSupported(next) {
    if (reasonSupportedCache) return true;
    const enumRows = await getData(
        `SELECT COLUMN_TYPE AS t FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'user_partner_association_history' AND column_name = 'reason'`,
        next
    );
    const colRows = await getData(
        `SELECT COLUMN_NAME AS c FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'partner_stock_orders' AND column_name = 'matched_user_id'`,
        next
    );
    reasonSupportedCache =
        !!(enumRows && enumRows.length && String(enumRows[0].t || enumRows[0].COLUMN_TYPE || '').includes('LEAD_USER_CREATION')) &&
        !!(colRows && colRows.length);
    return reasonSupportedCache;
}

/**
 * Insert the new user with assign_partner and its history row in one transaction.
 * The lead is locked and re-checked inside the transaction. Returns { userId, partnerId }.
 */
export async function createUserFromLead({ leadId, actor, userRow }) {
    return withTransaction(async (tx) => {
        const rows = await tx.getData(LEAD_SQL(leadId, true));
        const lead = checkLead(rows && rows.length ? rows[0] : null, actor, userRow);
        const partnerId = Number(lead.partner_id);
        const ins = await tx.insertData('INSERT INTO users SET ?', { ...userRow, assign_partner: partnerId });
        // Link the lead to the new user. The lead row is locked above; the guard also protects a stale read.
        const upd = await tx.insertData(
            'UPDATE partner_stock_orders SET matched_user_id = ? WHERE partener_order_id = ? AND matched_user_id <=> ?',
            [ins.insertId, Number(leadId), lead.matched_user_id ?? null]
        );
        if (!upd || upd.affectedRows !== 1) {
            throw CustomErrorHandler.alreadyExist('A user has already been created from this partner lead');
        }
        await tx.insertData(
            `INSERT INTO user_partner_association_history
                (user_id, previous_partner_id, new_partner_id, changed_by, reason, order_id)
             VALUES (?, NULL, ?, ?, 'LEAD_USER_CREATION', NULL)`,
            [ins.insertId, partnerId, Number(actor.user_id)]
        );
        return { userId: ins.insertId, partnerId };
    });
}

export default { checkLead, loadLead, historyReasonSupported, createUserFromLead };
