import { getData } from '../config/index.js';

const duplicateOrderHelper = {
  /**
   * Check if an active order exists for the given user, stock, and transaction type.
   * Active = order can still receive actions (not fully closed)
   * Terminal = order is fully closed (COMPLETED, REJECTED, CANCEL, REFUNDED, etc.)
   *
   * Returns true if an ACTIVE order exists that blocks a new order of the same type.
   * Returns false if no active orders exist, or only terminal orders exist.
   *
   * @param {number} userId - user_id from order
   * @param {number} stockDetailsId - stock_details_id from order
   * @param {string} transactionType - 'BUY' or 'SELL' (must be pre-validated)
   * @param {function} next - Express next() for error handling
   * @returns {Promise<{exists: boolean, order: object|null}>}
   */
  async checkActiveOrderExists(userId, stockDetailsId, transactionType, next) {
    try {
      // ==================== INPUT VALIDATION ====================
      // Validate all inputs to prevent SQL injection
      // The backend's getData() helper doesn't support true parameterized queries,
      // so we validate inputs strictly before using them in the SQL query.

      const userIdNum = Number(userId);
      const stockIdNum = Number(stockDetailsId);

      if (!Number.isInteger(userIdNum) || userIdNum <= 0) {
        throw new Error('Invalid user_id: must be a positive integer');
      }
      if (!Number.isInteger(stockIdNum) || stockIdNum <= 0) {
        throw new Error('Invalid stock_details_id: must be a positive integer');
      }
      if (!['BUY', 'SELL'].includes(transactionType)) {
        throw new Error('Invalid transaction_type: must be BUY or SELL');
      }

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
          order_id,
          order_custom_id,
          rm_status,
          am_status,
          st_status,
          refund_status,
          cancellation_status,
          markAsSoldStatus,
          advisor_id
        FROM order_transactions
        WHERE user_id = ${userIdNum}
          AND stock_details_id = ${stockIdNum}
          AND transaction_type = '${transactionType}'
          -- Exclude terminal orders (those that don't block new orders)
          -- Terminal condition 1: all three stages COMPLETED with no active refund/cancellation
          AND NOT (
            rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED'
            AND refund_status = 'NONE' AND cancellation_status = 'NONE'
          )
          -- Terminal condition 2: all three stages REJECTED with workflows settled
          AND NOT (
            rm_status = 'REJECTED' AND am_status = 'REJECTED' AND st_status = 'REJECTED'
            AND refund_status IN ('NONE', 'REFUNDED')
            AND cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 3: all three stages CANCEL with workflows settled
          AND NOT (
            rm_status = 'CANCEL' AND am_status = 'CANCEL' AND st_status = 'CANCEL'
            AND refund_status IN ('NONE', 'REFUNDED')
            AND cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 4: RM stage rejected/cancelled with workflows settled (never advanced)
          AND NOT (
            rm_status IN ('REJECTED', 'CANCEL')
            AND refund_status IN ('NONE', 'REFUNDED')
            AND cancellation_status IN ('NONE', 'COMPLETED')
          )
          -- Terminal condition 5: full refund completed with cancellation completed
          AND NOT (
            refund_status = 'REFUNDED' AND cancellation_status = 'COMPLETED'
          )
          -- Terminal condition 6: advisor 2 auto-completed with workflows settled
          AND NOT (
            advisor_id = 2 AND rm_status = 'COMPLETED' AND am_status = 'COMPLETED' AND st_status = 'COMPLETED'
            AND refund_status IN ('NONE', 'REFUNDED')
            AND cancellation_status IN ('NONE', 'COMPLETED')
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
