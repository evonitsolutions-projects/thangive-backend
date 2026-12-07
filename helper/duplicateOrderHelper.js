import { getData } from '../config/index.js';

const duplicateOrderHelper = {
  /**
   * Check if an active order exists for the given user, stock, transaction type and advisor.
   * All four must match: the same customer may run one active order per advisor.
   * Active = order can still receive actions (not fully closed)
   * Terminal = order is fully closed (COMPLETED, REJECTED, CANCEL, REFUNDED, etc.)
   *
   * Returns true if an ACTIVE order exists that blocks a new order of the same type.
   * Returns false if no active orders exist, or only terminal orders exist.
   *
   * @param {number} userId - user_id from order
   * @param {number} stockDetailsId - stock_details_id from order
   * @param {string} transactionType - 'BUY' or 'SELL' (must be pre-validated)
   * @param {number} advisorId - advisor_id from order (a different advisor never blocks)
   * @param {number|null} [exemptRmId] - RM ownership exception. Pass ONLY the authenticated RM
   *   actor's user_id (never a value from the request). Matching active orders whose effective
   *   owner COALESCE(ot.owner_rm_id, c.assign_to) equals this RM are ignored, so the RM is allowed
   *   only when every matching active order is theirs. Orders owned by another RM or with no
   *   effective owner (NULL) still block. Omit / null = no exception (customer, ADMIN, PARTNER ...).
   * @param {function} next - Express next() for error handling
   * @returns {Promise<{exists: boolean, order: object|null}>}
   */
  async checkActiveOrderExists(userId, stockDetailsId, transactionType, advisorId, next, exemptRmId = null) {
    try {
      // ==================== INPUT VALIDATION ====================
      // Validate all inputs to prevent SQL injection
      // The backend's getData() helper doesn't support true parameterized queries,
      // so we validate inputs strictly before using them in the SQL query.

      const userIdNum = Number(userId);
      const stockIdNum = Number(stockDetailsId);
      const advisorIdNum = Number(advisorId);

      if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
        throw new Error('Invalid user_id: must be a positive integer');
      }
      if (!Number.isInteger(stockIdNum) || stockIdNum <= 0) {
        throw new Error('Invalid stock_details_id: must be a positive integer');
      }
      if (!['BUY', 'SELL'].includes(transactionType)) {
        throw new Error('Invalid transaction_type: must be BUY or SELL');
      }
      if (!Number.isInteger(advisorIdNum) || advisorIdNum <= 0) {
        throw new Error('Invalid advisor_id: must be a positive integer');
      }
      const hasExemptRm = exemptRmId !== null && exemptRmId !== undefined;
      const exemptRmNum = Number(exemptRmId);
      if (hasExemptRm && (!Number.isInteger(exemptRmNum) || exemptRmNum <= 0)) {
        throw new Error('Invalid exemptRmId: must be a positive integer');
      }
      // RM ownership exception: ignore matching active orders the acting RM effectively owns
      // (same COALESCE(ot.owner_rm_id, client.assign_to) rule as every other RM ownership gate).
      // NULL effective owner keeps blocking (IS NULL branch), as does any other RM.
      const ownerJoin = hasExemptRm ? 'LEFT JOIN users c ON c.user_id = ot.user_id' : '';
      const ownerCond = hasExemptRm
        ? `AND (COALESCE(ot.owner_rm_id, c.assign_to) IS NULL OR COALESCE(ot.owner_rm_id, c.assign_to) <> ${exemptRmNum})`
        : '';

      // Terminal conditions: order is FULLY CLOSED
      // ==========================================
      // An order is terminal (does NOT block new orders) if ANY of these are true:
      //
      // 1. All three stages COMPLETED with no active refund/cancellation workflow
      //    (refund_status = 'NONE' AND cancellation_status = 'NONE')
      //    → Genuinely completed, no ongoing workflows
      //
      // 2. All three stages REJECTED (fully rejected at all stages)
      //    → Fully rejected, cannot proceed
      //
      // 3. All three stages CANCEL (fully cancelled at all stages)
      //    → Fully cancelled, cannot proceed
      //
      // 4. RM stage is REJECTED or CANCEL (rejected/cancelled before advancing)
      //    → Stopped at first stage, never advanced
      //
      // 5. Full refund completed (refund_status = 'REFUNDED' AND cancellation_status = 'COMPLETED')
      //    → Full refund workflow done, order settled
      //
      // States that DO block new orders (active/non-terminal):
      // ======================================================
      // - PENDING, HOLD, or PROCCESSING at any stage
      // - Active refund: refund_status = 'REQUESTED', 'ACCEPTED', or 'PARTIALLY_REFUNDED'
      // - Cancellation in progress: cancellation_status = 'IN_PROGRESS'
      // - Any combination above allows duplicate blocking
      //
      // Advisor 2 special case:
      // =======================
      // Advisor 2 BUY and SELL mark-as-sold are auto-inserted as COMPLETED.
      // Orders with advisor_id=2 AND all three COMPLETED are excluded (genuinely terminal).

      const query = `
        SELECT
          ot.order_id,
          ot.order_custom_id,
          ot.rm_status,
          ot.am_status,
          ot.st_status,
          ot.refund_status,
          ot.cancellation_status,
          ot.markAsSoldStatus,
          ot.advisor_id,
          a.advisor_name
        FROM order_transactions ot
        LEFT JOIN advisor a ON a.advisor_id = ot.advisor_id
        ${ownerJoin}
        WHERE ot.user_id = ${userIdNum}
          AND ot.stock_details_id = ${stockIdNum}
          AND ot.transaction_type = '${transactionType}'
          AND ot.advisor_id = ${advisorIdNum}
          ${ownerCond}
          -- Exclude terminal orders (those that don't block new orders)
          -- Terminal condition 1: all three stages COMPLETED with no active refund/cancellation
          AND NOT (
            ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
            AND ot.refund_status = 'NONE' AND ot.cancellation_status = 'NONE'
          )
          -- Terminal condition 2: all three stages REJECTED with workflows settled
          AND NOT (
            ot.rm_status = 'REJECTED' AND ot.am_status = 'REJECTED' AND ot.st_status = 'REJECTED'
            AND ot.refund_status IN ('NONE', 'REFUNDED')
            AND ot.cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 3: all three stages CANCEL with workflows settled
          AND NOT (
            ot.rm_status = 'CANCEL' AND ot.am_status = 'CANCEL' AND ot.st_status = 'CANCEL'
            AND ot.refund_status IN ('NONE', 'REFUNDED')
            AND ot.cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 4: RM stage rejected/cancelled with workflows settled (never advanced)
          AND NOT (
            ot.rm_status IN ('REJECTED', 'CANCEL')
            AND ot.refund_status IN ('NONE', 'REFUNDED')
            AND ot.cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 5: full refund completed with cancellation completed
          AND NOT (
            ot.refund_status = 'REFUNDED' AND ot.cancellation_status = 'COMPLETED'
          )
          -- Terminal condition 6: advisor 2 auto-completed with workflows settled
          AND NOT (
            ot.advisor_id = 2 AND ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
            AND ot.refund_status IN ('NONE', 'REFUNDED')
            AND ot.cancellation_status IN ('NONE', 'COMPLETED')
          )
        LIMIT 1
      `;

      const result = await getData(query, next);

      return {
        exists: result.length > 0,
        order: result[0] || null
      };
    } catch (error) {
      console.error('[duplicateOrderHelper] Error checking active orders:', error);
      throw error;
    }
  }
};

export default duplicateOrderHelper;
