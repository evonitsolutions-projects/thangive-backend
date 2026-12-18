import Joi from 'joi';
import { getData, insertData, DB_NAME } from '../../config/index.js';
import { CustomErrorHandler } from "../../service/index.js";
import paginationQuery from '../../helper/paginationQuery.js';
import commonFunction from '../../helper/commonFunction.js';
import refundHelper from '../../helper/refundHelper.js';
import ownership from '../../helper/ownership.js';
import completionHook from '../../helper/completionHook.js';
import kycHelper from '../../helper/kycHelper.js';
import cmrStatusCalculator from '../../helper/cmrStatusCalculator.js';
import cmrVerificationValidator from '../../helper/cmrVerificationValidator.js';
import duplicateOrderHelper from '../../helper/duplicateOrderHelper.js';
import withTransaction from '../../helper/withTransaction.js';
import thangivAllocation from '../../helper/thangivAllocationHelper.js';
import invoiceData from '../../helper/invoiceDataHelper.js';
import websitePriceHelper from '../../helper/websitePriceHelper.js';
import stInventory from '../../helper/stInventoryHelper.js';
import { stockClass, sectorName } from '../../helper/sectorSearch.js';

/* Once any payment entry exists, the order's RM price and quantity are locked. */
const PRICE_QTY_LOCKED = 'A payment entry exists for this order. RM Price and RM Quantity cannot be changed.';
async function paymentPriceLock(orderId, price, quantity) {
    let failure = null;
    const rows = await getData(
        `SELECT ot.price_per_share, ot.quantity FROM order_transactions ot
          WHERE ot.order_id = ${Number(orderId)}
            AND EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.order_id = ot.order_id)`,
        (error) => { failure = error; }
    );
    if (failure) throw failure;
    if (!rows?.length) return { locked: false, changed: false };
    const differs = (sent, stored, step) => sent != null && !(Math.abs(Number(sent) - Number(stored)) < step);
    return {
        locked: true,
        changed: differs(price, rows[0].price_per_share, 0.005) || differs(quantity, rows[0].quantity, 0.00005),
    };
}

const transactionController = {
    async addUpdateOrder(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const orderSchema = Joi.object({
                order_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().required(),
                advisor_id: Joi.number().integer().required(),
                broker_id: Joi.number().integer().required(),
                user_broker_id: Joi.number().integer().required(),
                stock_details_id: Joi.number().integer().required(),
                quantity: Joi.number().positive().required(),
                current_share_price: Joi.number().required(),
                addedUserId: Joi.number().integer().optional(),
                addedPartnerID: Joi.number().integer().optional(),
                order_type: Joi.string()
                    .valid('MARKET', 'LIMIT')
                    .required(),

                price_per_share: Joi.when('order_type', {
                    is: 'LIMIT',
                    then: Joi.number().required(),
                    otherwise: Joi.optional()
                }),

                transaction_type: Joi.string()
                    .valid('BUY', 'SELL')
                    .required(),

                markAsSold: Joi.boolean()
                    .default(false)
                    .optional(),

                trasaction_date: Joi.string()
                    // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
                    .when('markAsSold', {
                        is: true,
                        then: Joi.required(),
                        otherwise: Joi.optional()
                    }),

                added_qty: Joi.number().optional(),
                added_price: Joi.number().optional(),
                partner_price: Joi.number().optional(),

                /* P3a — Order-wise ownership (write-side only). Reads of these
                 * columns are NOT changed in P3a; the fields are accepted,
                 * resolved, and written on INSERT only. */
                origin_type: Joi.string().valid('SELF', 'RM_DIRECT', 'PARTNER_RM_VERIFIED', 'PARTNER_ON_BEHALF', 'ADMIN').optional(),
                origin_lead_type: Joi.string().valid('partner_stock_order').optional(),
                origin_lead_id: Joi.number().integer().optional(),
                owner_rm_id: Joi.number().integer().optional() // only for ADMIN origin; ignored otherwise
            });

            const dataObj = { ...req.body };

            /* ------------------ Validate ------------------ */
            const { error } = orderSchema.validate(dataObj);
            if (error) return next(error);

            /* ------------------ Duplicate Active Order Check (INSERT only) ------------------
             * Prevent multiple active orders for the same user, stock, transaction type and advisor
             * BUY and SELL are checked independently (each blocks its own type);
             * a different advisor_id never blocks
             *
             * Active order = order that can still receive actions (not fully terminal)
             * Blocked if: not all stages COMPLETED with refund/cancellation done, or
             *             not fully REJECTED, not fully CANCEL, not fully refunded
             *
             * Does NOT block if: all three stages COMPLETED + refund NONE + cancellation NONE,
             *                      or fully REJECTED, or fully CANCEL, or fully refunded+cancelled
             */
            // Actor from the authenticated user (users.user_type in the DB), resolved once on
            // INSERT and reused by the ownership resolution below. Never taken from the body.
            const insertActor = !dataObj.order_id ? await ownership.getActor(req.user?._id, next) : null;
            if (!dataObj.order_id) {
                // RM ownership exception: an RM may add another matching order only when every
                // matching active order is effectively owned by that RM. Customer, ADMIN, SM,
                // PARTNER and others get no exception (unchanged).
                // Partner Order conversion never gets the exception: the order carries a partner
                // (addedPartnerID), a PARTNER_* origin or a partner_stock_order lead link. Any one
                // of these marks it, so omitting a single field cannot bypass the check.
                const isPartnerConversion =
                    Number(dataObj.addedPartnerID || 0) > 0 ||
                    ['PARTNER_RM_VERIFIED', 'PARTNER_ON_BEHALF'].includes(dataObj.origin_type) ||
                    dataObj.origin_lead_type === 'partner_stock_order';
                const exemptRmId = insertActor?.user_type === 'RM' && !isPartnerConversion
                    ? Number(insertActor.user_id) : null;
                const activeOrder = await duplicateOrderHelper.checkActiveOrderExists(
                    dataObj.user_id,
                    dataObj.stock_details_id,
                    dataObj.transaction_type,
                    dataObj.advisor_id,
                    next,
                    exemptRmId
                );

                if (activeOrder.exists) {
                    // Same customer + stock + type + advisor only; a different advisor never reaches here.
                    const type = dataObj.transaction_type;
                    const advisorName = activeOrder.order?.advisor_name;
                    const advisorText = advisorName ? `the selected advisor (${advisorName})` : 'the selected advisor';
                    const message = `An active ${type} order is already running for this stock with ${advisorText}. Please complete or close the existing order before placing a new ${type} order.`;
                    // CustomErrorHandler.alreadyExist returns HTTP 409 (Conflict)
                    return next(CustomErrorHandler.alreadyExist(message));
                }
            }

            /* ------------------ Ownership resolution (INSERT only) ------------------
             * For a new order, resolve owner_rm_id + origin_type + origin_lead_* here.
             * On UPDATE path (dataObj.order_id present) owner fields are immutable and
             * stripped, so a later PATCH does not accidentally overwrite them.
             */
            const isOwnershipInsert = !dataObj.order_id;
            let resolvedOwnership = null;
            if (isOwnershipInsert) {
                const actor = insertActor;
                const clientUser = actor ? await ownership.getClientAssignTo(dataObj.user_id, next) : null;
                const leadErr = ownership.validateLead(dataObj, CustomErrorHandler);
                if (leadErr) return next(leadErr);
                resolvedOwnership = await ownership.pickOwnerRm({ actor, body: dataObj, clientUser }, CustomErrorHandler);
                if (resolvedOwnership?.error) return next(resolvedOwnership.error);
            } else {
                // UPDATE path: do not let callers rewrite ownership columns.
                delete dataObj.owner_rm_id;
                delete dataObj.origin_type;
                delete dataObj.origin_lead_type;
                delete dataObj.origin_lead_id;
            }
            const buyPrice = Number(dataObj.added_price ?? dataObj.price_per_share);
            const posQuery = `
                SELECT 
                    COALESCE(MAX(position_group), 1) AS last_group,
                    COALESCE(SUM(
                        CASE 
                            WHEN transaction_type = 'BUY'  THEN quantity
                            WHEN transaction_type = 'SELL' THEN -quantity
                        END
                    ), 0) AS remaining_quantity
                FROM order_transactions
                WHERE user_id = ${dataObj.user_id}
                AND stock_details_id = ${dataObj.stock_details_id}
                AND broker_id = ${dataObj.broker_id}
                AND advisor_id = ${dataObj.advisor_id}
                AND rm_status = 'COMPLETED'
                AND am_status = 'COMPLETED'
                AND st_status = 'COMPLETED'
            `;

            const posResult = await getData(posQuery, next);
            let remainingQty = posResult[0]?.remaining_quantity || 0;
            let lastGroup = posResult[0]?.last_group || 1;

            if (
                dataObj.transaction_type === 'SELL' &&
                Number(dataObj.advisor_id) === 2 &&
                Number(dataObj.added_qty) > 0
            ) {
                const buyGroup = remainingQty === 0 ? lastGroup + 1 : lastGroup;
                const buyBeforeSellObj = {
                    user_id: dataObj.user_id,
                    advisor_id: dataObj.advisor_id,
                    broker_id: dataObj.broker_id,
                    stock_details_id: dataObj.stock_details_id,
                    quantity: Number(dataObj.added_qty),
                    user_quantity: Number(dataObj.added_qty),
                    order_type: 'LIMIT',
                    transaction_type: 'BUY',
                    price_per_share: buyPrice,
                    user_share_price: buyPrice,
                    current_share_price: Number(dataObj.current_share_price),
                    rm_status: 'COMPLETED',
                    am_status: 'COMPLETED',
                    st_status: 'COMPLETED',
                    position_group: buyGroup,
                    created_at: new Date(),
                    addedUserId: dataObj.addedUserId || null,
                    // addedPartnerID: dataObj.addedPartnerID || null,
                    partner_price: dataObj.partner_price || null,
                    /* P3a: synthetic BUY carries owner_rm_id only. No origin fields,
                     * no addedPartnerID change. Rationale in plan §6.2.1. */
                    owner_rm_id: resolvedOwnership?.owner_rm_id ?? null
                };

                const syntheticResult = await insertData(`INSERT INTO order_transactions SET ?`, buyBeforeSellObj, next);
                if (syntheticResult?.insertId) {
                    // P3b: covers B-04 paths #1/#2 (advisor-2 SELL synthetic BUY). Always
                    // no-ops here (is_excluded), kept for completeness per the "call from
                    // every path" requirement. Awaited (not fire-and-forget) so a failure
                    // is visible; logged, not fatal — the order row itself already exists.
                    try {
                        await completionHook.onOrderFullyCompleted(syntheticResult.insertId, req.user?._id);
                    } catch (hookErr) {
                        console.error('[completionHook] synthetic BUY call failed:', hookErr.message);
                    }
                }
                console.log(buyGroup)
                lastGroup = buyGroup;
                remainingQty += Number(dataObj.added_qty);
                delete dataObj.added_qty;
                delete dataObj.added_price;
            }
            /* ------------------ MARKET price handling ------------------ */
            if (dataObj.order_type === 'MARKET') {
                dataObj.price_per_share = dataObj.current_share_price;
                dataObj.user_share_price = dataObj.current_share_price;
            } else {
                dataObj.user_share_price = dataObj.price_per_share;
            }
            /* ------------------ SELL Validation ------------------ */
            if (dataObj.transaction_type === 'SELL') {

                // let check = dataObj.markAsSold ? true : dataObj.advisor_id != 2 ? true : false;
                // if ((remainingQty < dataObj.quantity) && check) {
                //     return next(
                //         CustomErrorHandler.badRequest(
                //             `Insufficient quantity. Available: ${remainingQty}`
                //         )
                //     );
                // }

                if (remainingQty < dataObj.quantity) {
                    return next(
                        CustomErrorHandler.badRequest(
                            `Insufficient quantity. Available: ${remainingQty}`
                        )
                    );
                }
                dataObj.position_group = lastGroup;
            } else {
                if (remainingQty === 0) {
                    dataObj.position_group = lastGroup + 1;
                } else {
                    dataObj.position_group = lastGroup;
                }
            }

            /* ------------------ Mark As Sold Handling ------------------ */

            dataObj.markAsSold = dataObj.markAsSold ? 1 : 0;
            if (dataObj.transaction_type === 'SELL' && dataObj.markAsSold === 1) {
                if (Number(dataObj.advisor_id) === 2) {
                    dataObj.markAsSoldStatus = 'APPROVED';
                    dataObj.rm_status = 'COMPLETED';
                    dataObj.am_status = 'COMPLETED';
                    dataObj.st_status = 'COMPLETED';
                } else {
                    dataObj.markAsSoldStatus = 'PENDING';

                    dataObj.rm_status = 'PENDING';
                    dataObj.am_status = 'PENDING';
                    dataObj.st_status = 'PENDING';
                }
            }

            /* ------------------ Normal BUY Handling ------------------ */
            if (dataObj.transaction_type === 'BUY' && dataObj.advisor_id == 2) {
                dataObj.rm_status = 'COMPLETED';
                dataObj.am_status = 'COMPLETED';
                dataObj.st_status = 'COMPLETED';
            }

            // if ((dataObj.transaction_type === 'BUY' && dataObj.advisor_id == 2) || (dataObj.transaction_type === 'SELL' && dataObj.markAsSold)) {
            //     dataObj.rm_status = 'COMPLETED';
            //     dataObj.am_status = 'COMPLETED';
            //     dataObj.st_status = 'COMPLETED';
            // }

            /* ------------------ Normal Order Defaults ------------------ */

            /* ------------------ Insert / Update ------------------ */
            let query = '';
            if (dataObj.order_id) {
                // an order with posted inventory movements must not change (quantity, price, dates, stages)
                const postedCount = await withTransaction((tx) => stInventory.postedMovementCount(tx.getData, dataObj.order_id));
                stInventory.assertChangeAllowed(postedCount, null);
                const lock = await paymentPriceLock(dataObj.order_id, dataObj.price_per_share, dataObj.quantity);
                if (lock.changed) return next(new CustomErrorHandler(409, PRICE_QTY_LOCKED));
                query = `UPDATE order_transactions SET ? WHERE order_id = ${dataObj.order_id}`;
                dataObj.updated_on = new Date();
            } else {
                // dataObj.order_custom_id = await commonFunction.generateOrderId("Ord_B_");
                dataObj.user_quantity = dataObj.quantity;

                /* P3a: ownership columns on the main INSERT.
                 * `resolvedOwnership` is set when isOwnershipInsert is true.
                 * - owner_rm_id may be NULL (SELF by an unassigned client, D-06).
                 * - origin_type comes from body or the derived fallback.
                 * - origin_lead_type / origin_lead_id are copied through (optional pair). */
                dataObj.owner_rm_id = resolvedOwnership?.owner_rm_id ?? null;
                dataObj.origin_type = resolvedOwnership?.origin_type ?? null;
                dataObj.origin_lead_type = dataObj.origin_lead_type || null;
                dataObj.origin_lead_id = dataObj.origin_lead_id || null;

                query = `INSERT INTO order_transactions SET ?`;
                dataObj.created_at = new Date();
            }

            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.order_id = result.insertId;
            }

            // P3b: covers B-04 path #3 (advisor-2 BUY / mark-as-sold advisor-2 SELL
            // inserted already COMPLETED) and any other case that happens to be
            // created/edited already fully COMPLETED. No-ops otherwise.
            try {
                await completionHook.onOrderFullyCompleted(dataObj.order_id, req.user?._id);
            } catch (hookErr) {
                console.error('[completionHook] main insert/update call failed:', hookErr.message);
            }

            return res.json({
                success: true,
                message: dataObj.order_id
                    ? 'Order updated successfully'
                    : 'Order placed successfully',
                data: dataObj
            });

        } catch (error) {
            next(error);
        }
    },

    async updateOrderStatus(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */

            const optionalNumber = Joi.number().empty(['', 'null', null]).optional();
            const orderSchema = Joi.object({
                order_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required(),
                employee_id: Joi.number().integer().required(),
                employee_type: Joi.string()
                    .valid('RM', 'AM', 'ST')
                    .required(),

                bank_id: Joi.when('employee_type', {
                    is: 'RM',
                    then: optionalNumber,
                    otherwise: Joi.forbidden()
                }),

                broker_id: Joi.when('employee_type', {
                    is: 'RM',
                    then: optionalNumber,
                    otherwise: Joi.forbidden()
                }),

                rm_qty: Joi.when('employee_type', {
                    is: 'RM',
                    then: optionalNumber,
                    otherwise: Joi.forbidden()
                }),

                rm_price: Joi.when('employee_type', {
                    is: 'RM',
                    then: optionalNumber,
                    otherwise: Joi.forbidden()
                }),

                rm_Datetime: Joi.when('employee_type', {
                    is: 'RM',
                    then: Joi.string()
                        // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
                        .optional(),
                    otherwise: Joi.forbidden()
                }),

                st_datetime: Joi.when('employee_type', {
                    is: 'ST',
                    then: Joi.string()
                        // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
                        .required(),
                    otherwise: Joi.forbidden()
                }),

                remark: Joi.when('employee_type', {
                    is: Joi.valid('RM', 'ST'),
                    then: Joi.string().allow('').optional(),
                    otherwise: Joi.forbidden()
                }),
                share_Debit_Path: Joi.when('employee_type', {
                    is: Joi.valid('ST', 'RM'),
                    then: Joi.string()
                        .allow('')
                        .optional()
                        .messages({
                            'any.required': 'Share Debit (share_Debit) is required',
                        }),
                    otherwise: Joi.forbidden()
                }),
                share_Debit_Datetime: Joi.when('employee_type', {
                    is: 'RM',
                    then: Joi.string()
                        .optional(),
                    otherwise: Joi.forbidden()
                }),
                user_Datetime: Joi.when('employee_type', {
                    is: 'RM',
                    then: Joi.string().optional(),
                    otherwise: Joi.forbidden()
                }),
                am_datetime: Joi.when('employee_type', {
                    is: 'AM',
                    then: Joi.string().optional(),
                    otherwise: Joi.forbidden()
                }),
                stock_details_id: Joi.number().integer().required(),
                status: Joi.string()
                    .valid('COMPLETED', 'PROCCESSING', 'HOLD', 'REJECTED', 'CANCEL', 'PENDING')
                    .required(),
                markAsSold: Joi.string().valid('APPROVED', 'CANCELLED').optional(),
                // Thangiv broker account used for the share transfer / receipt (ST only)
                thangiv_broker_type: Joi.when('employee_type', {
                    is: 'ST',
                    then: Joi.string().trim().allow('').optional(),
                    otherwise: Joi.forbidden()
                }),
                nsdl_quantity: Joi.when('employee_type', {
                    is: 'ST',
                    then: Joi.alternatives(Joi.string().trim().allow(''), Joi.number()).optional(),
                    otherwise: Joi.forbidden()
                }),
                cdsl_quantity: Joi.when('employee_type', {
                    is: 'ST',
                    then: Joi.alternatives(Joi.string().trim().allow(''), Joi.number()).optional(),
                    otherwise: Joi.forbidden()
                }),
            });

            const dataObj = { ...req.body };

            if (['ST', 'RM'].includes(dataObj.employee_type)) {
                if (req.files?.share_Debit?.length > 0) {
                    const file = req.files.share_Debit[0];
                    dataObj.share_Debit_Path = `uploads/upload/${file.filename}`;
                }
            }

            /* ------------------ Validate Request ------------------ */
            const { error, value } = orderSchema.validate(dataObj ?? {});
            if (error) return next(error);
            Object.assign(dataObj, value);

            /* ------------------ ORDER OWNER ↔ EMPLOYEE AUTHORIZATION CHECK ------------------ */
            // P4: authorize by the ORDER's owner_rm_id (set at creation, immutable except
            // via explicit admin action — see helper/completionHook.js / assignToRM), not
            // just the client's current assign_to. Falls back to assign_to for legacy rows
            // where owner_rm_id is still NULL (orders created before this rollout). This is
            // what lets the RM who actually owns a partner-origin order approve it even when
            // the client's current assign_to still points at a different RM.
            const assignCheckQuery = `
                SELECT ot.order_id
                  FROM order_transactions ot
                  JOIN users u ON u.user_id = ot.user_id
                 WHERE ot.order_id = '${dataObj.order_id}'
                   AND ot.user_id = '${dataObj.user_id}'
                   AND u.is_deleted = 0
                   AND COALESCE(ot.owner_rm_id, u.assign_to) = '${dataObj.employee_id}'
                 LIMIT 1
            `;
            if (dataObj.employee_type == "RM") {
                const assignCheck = await getData(
                    assignCheckQuery,
                    next
                );

                if (!assignCheck || assignCheck.length === 0) {
                    // Final pass: CustomErrorHandler.unAuthorise() is hard-coded to 401,
                    // which makes the frontend clear localStorage and redirect to /login —
                    // logging the blocked RM out instead of just refusing the action. Use a
                    // plain 403 instead (CustomErrorHandler has no 403 static of its own;
                    // see the same fix already applied to addUpdatePayment's ownership
                    // guard, and the forbidden() helper in userController.js).
                    return next(
                        new CustomErrorHandler(403,
                            "This order is not owned by the given employee"
                        )
                    );
                }
            }

            /* ------------------ POSTED INVENTORY GUARD ------------------ */
            // Once ST completion has posted client movements to the stock ledger, nothing that would
            // invalidate them (any RM change, an ST re-submission, an AM / ST status other than COMPLETED) is allowed.
            let postedStEdit = false; // ST edit of remark / document on an order whose movements are already posted
            try {
                const { posted, postedDate } = await withTransaction(async (tx) => {
                    const n = await stInventory.postedMovementCount(tx.getData, dataObj.order_id);
                    return { posted: n, postedDate: n ? await stInventory.postedMovementDate(tx.getData, dataObj.order_id) : null };
                });
                stInventory.assertChangeAllowed(posted, {
                    employee_type: dataObj.employee_type, status: dataObj.status,
                    st_date: dataObj.st_datetime, posted_date: postedDate,
                });
                postedStEdit = posted > 0 && dataObj.employee_type === 'ST';
                // a posted order never takes a new Thangiv account or quantity
                if (postedStEdit && (
                    (dataObj.thangiv_broker_type != null && String(dataObj.thangiv_broker_type).trim() !== '') ||
                    (dataObj.nsdl_quantity != null && String(dataObj.nsdl_quantity).trim() !== '') ||
                    (dataObj.cdsl_quantity != null && String(dataObj.cdsl_quantity).trim() !== ''))) {
                    throw new CustomErrorHandler(409, 'Inventory has already been posted for this order. The Thangiv account and quantities can no longer be changed.');
                }
            } catch (guardErr) {
                return next(guardErr);
            }

            /* ------------------ REFUND GUARD ------------------ */
            // refund_status is independent of rm/am/st status. While a refund is active (or finished)
            // no stage can be changed, and an RM cannot cancel/reject a BUY order that already has an
            // AM-confirmed payment (RM, AM or ST: a refund request must be used). No-payment cancel works as before.
            const refundCtx = await refundHelper.getContext(dataObj.order_id, next);
            if (refundCtx) {
                if (refundCtx.order.refund_status !== 'NONE') {
                    return next(CustomErrorHandler.badRequest(
                        "Refund process is active or completed for this order. Order status cannot be changed."
                    ));
                }
                // RM, AM and ST alike: once payment is received a BUY order cannot be cancelled / rejected
                // directly. The RM raises a refund request and the AM processes it.
                if (
                    !dataObj.markAsSold &&
                    ['REJECTED', 'CANCEL'].includes(dataObj.status) &&
                    !refundHelper.isDirectCancelAllowed(refundCtx)
                ) {
                    return next(CustomErrorHandler.badRequest(
                        "Payment is already received for this order. It cannot be cancelled or rejected directly. The RM must raise a refund request to AM."
                    ));
                }

                /* ------------------ BUY SHARE TRANSFER: screenshot + Pending guard ------------------ */
                // ST, BUY orders only: a Share Debit screenshot can only be submitted once the Share
                // Transfer Status is Completed, never while it is still Pending. Mirrors the frontend
                // check in shareTransperModal.jsx, enforced here too so a direct API call cannot bypass it.
                if (
                    dataObj.employee_type === 'ST' &&
                    refundCtx.order.transaction_type === 'BUY' &&
                    dataObj.status === 'PENDING' &&
                    req.files?.share_Debit?.length > 0
                ) {
                    return next(CustomErrorHandler.badRequest(
                        "Please change the Share Transfer Status to Completed before submitting the screenshot."
                    ));
                }
            }

            /* ------------------ UPDATE ORDER ------------------ */
            let updatedObject = {};
            // store status against employee type
            if (dataObj.employee_type === 'RM') {

                if (dataObj.markAsSold) {

                    updatedObject.markAsSoldStatus = dataObj.markAsSold;
                    if (dataObj.markAsSold === 'APPROVED') {
                        updatedObject.markAsSold = 1;
                        updatedObject.rm_status = 'COMPLETED';
                        updatedObject.am_status = 'COMPLETED';
                        updatedObject.st_status = 'COMPLETED';
                    }
                    else if (dataObj.markAsSold === 'CANCELLED') {
                        updatedObject.markAsSold = 1;
                        updatedObject.rm_status = 'CANCEL';
                        updatedObject.am_status = 'CANCEL';
                        updatedObject.st_status = 'CANCEL';
                    }

                    if (dataObj.rm_Datetime != null) {
                        updatedObject.rm_Datetime = dataObj.rm_Datetime;
                    }
                } else {


                    const skipRequiredFields = ["REJECTED", "HOLD", "CANCEL", "PENDING"].includes(dataObj.status);

                    if (!skipRequiredFields) {
                        if (dataObj.bank_id != null) {
                            updatedObject.bank_id = dataObj.bank_id;
                        }

                        if (dataObj.broker_id != null) {
                            updatedObject.broker_id = dataObj.broker_id;
                        }

                        if (dataObj.rm_qty != null) {
                            updatedObject.quantity = dataObj.rm_qty;
                        }

                        if (dataObj.rm_price != null) {
                            updatedObject.price_per_share = dataObj.rm_price;
                        }

                        const lock = await paymentPriceLock(dataObj.order_id, dataObj.rm_price, dataObj.rm_qty);
                        if (lock.changed) return next(new CustomErrorHandler(409, PRICE_QTY_LOCKED));
                        if (lock.locked) {
                            delete updatedObject.quantity;
                            delete updatedObject.price_per_share;
                        }
                    }

                    if (dataObj.rm_Datetime != null) {
                        updatedObject.rm_Datetime = dataObj.rm_Datetime;
                    }

                    if (dataObj.remark != null) {
                        updatedObject.remark = dataObj.remark;
                    }
                    if (req.files?.share_Debit?.length > 0) {
                        updatedObject.share_Debit_Path = dataObj.share_Debit_Path;
                    }
                    if (dataObj.share_Debit_Datetime != null) {
                        updatedObject.share_Debit_Datetime = dataObj.share_Debit_Datetime;
                    }
                    if (dataObj.user_Datetime != null) {
                        updatedObject.user_Datetime = dataObj.user_Datetime;
                    }
                    updatedObject.rm_status = dataObj.status;
                    // if (["REJECTED", "CANCEL"].includes(dataObj.status)) {
                    //     updatedObject.am_status = dataObj.status;
                    //     updatedObject.st_status = dataObj.status;
                    // }
                    if (["REJECTED", "CANCEL"].includes(dataObj.status)) {
                        updatedObject.am_status = dataObj.status;
                        updatedObject.st_status = dataObj.status;
                    } else if (["COMPLETED", "PROCCESSING", "HOLD", "PENDING"].includes(dataObj.status)) {
                        updatedObject.am_status = "PENDING";
                        updatedObject.st_status = "PENDING";
                    }
                }
            } else if (dataObj.employee_type === 'AM') {
                updatedObject.am_status = dataObj.status;
                if (dataObj.am_datetime != null) {
                    updatedObject.am_datetime = dataObj.am_datetime;
                }
            } else if (dataObj.employee_type === 'ST' && postedStEdit) {
                // posted order: only the remark and the share-debit document may change. Status, date,
                // quantity, account, stock are untouched, and no CMR / KYC re-check or completion hook runs.
                if (req.files?.share_Debit?.length > 0) updatedObject.share_Debit_Path = dataObj.share_Debit_Path;
                if (dataObj.remark != null) updatedObject.remark = dataObj.remark;
                if (Object.keys(updatedObject).length === 0) {
                    return res.json({ success: true, message: 'Nothing to update', data: {} });
                }
            } else if (dataObj.employee_type === 'ST') {
                if (req.files?.share_Debit?.length > 0) {
                    updatedObject.share_Debit_Path = dataObj.share_Debit_Path;
                }
                if (dataObj.st_datetime != null) {
                    updatedObject.st_datetime = dataObj.st_datetime;
                }
                if (dataObj.remark != null) {
                    updatedObject.remark = dataObj.remark;
                }
                updatedObject.st_status = dataObj.status;

                // Phase 9: CMR verification check for ST completion (BUY and SELL orders)
                if (dataObj.status === 'COMPLETED') {
                    const cmrValidation = await cmrVerificationValidator.validateCMRForSTCompletion(dataObj.user_id, next);
                    if (!cmrValidation.allowed) {
                        return next(cmrVerificationValidator.createCMRError(cmrValidation));
                    }
                }

                // Phase 10: KYC check for ST completion (BUY orders)
                if (dataObj.status === 'COMPLETED') {
                    const orderCheckQuery = `SELECT transaction_type FROM order_transactions WHERE order_id = ${dataObj.order_id} LIMIT 1`;
                    const orderCheck = await getData(orderCheckQuery, next);
                    if (orderCheck?.[0]?.transaction_type === 'BUY') {
                        const kycData = await kycHelper.getKYCStatus(dataObj.user_id, next);
                        if (kycData && kycData.overallStatus !== 'VERIFIED') {
                            return next(CustomErrorHandler.badRequest(
                                'Customer KYC must be VERIFIED before completing share transfer.'
                            ));
                        }
                    }
                }
            }

            const query = `
                UPDATE order_transactions 
                SET ? 
                WHERE order_id = ${dataObj.order_id}
                  AND user_id = ${dataObj.user_id}
                  AND stock_details_id =  ${dataObj.stock_details_id}
            `;

            // Thangiv account allocation (ST completion only; see helper/thangivAllocationHelper.js).
            // Applies only when this call is the one that completes the share transfer / receipt.
            // A repeated submission of an already COMPLETED stage, or a historical completed order,
            // never creates (or fabricates) an allocation.
            let allocationRows = null;
            if (dataObj.employee_type === 'ST' && dataObj.status === 'COMPLETED') {
                const ordRows = await getData(
                    `SELECT order_id, transaction_type, advisor_id, quantity, markAsSold, st_status
                       FROM order_transactions
                      WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`, next);
                const ord = ordRows?.[0];
                if (ord && ord.st_status !== 'COMPLETED' && thangivAllocation.requiresAllocation(ord)) {
                    const accounts = await getData(
                        `SELECT thangiv_broker_id, broker_type, broker_name, broker_custom_id, client_id, client_name
                           FROM thangiv_brokers`, next);
                    const built = thangivAllocation.buildAllocations(ord, {
                        thangiv_broker_type: dataObj.thangiv_broker_type,
                        nsdl_quantity: dataObj.nsdl_quantity,
                        cdsl_quantity: dataObj.cdsl_quantity,
                    }, accounts);
                    if (built.error) return next(CustomErrorHandler.badRequest(built.error));
                    allocationRows = built.rows;
                }
            }

            // Approval-time Website Price (migration 031). Only an RM price approval of an eligible Partner BUY
            // order (BUY, placed through a partner, not advisor 2, not mark-as-sold). The price is read here from
            // stock_price, never from the request, and saved in the same transaction as the RM price.
            // SELL orders never get one. Without the column (migration not applied) nothing changes.
            let snapshotPlan = false;
            if (
                dataObj.employee_type === 'RM' &&
                !dataObj.markAsSold &&
                dataObj.status === 'COMPLETED' &&
                dataObj.rm_price != null &&
                !allocationRows &&
                (await websitePriceHelper.hasColumn(next))
            ) {
                const candidate = await getData(
                    `SELECT transaction_type, addedPartnerID, advisor_id, markAsSold, verify
                       FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`, next);
                snapshotPlan = websitePriceHelper.isEligibleOrder(candidate?.[0]);
            }

            let priceInfo = null;
            if (snapshotPlan) {
                const outcome = await withTransaction(async (tx) => {
                    const locked = await tx.getData(
                        `SELECT transaction_type, addedPartnerID, advisor_id, markAsSold, verify, stock_details_id
                           FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} FOR UPDATE`);
                    const order = locked?.[0];
                    if (!order) return { error: 'Order not found' };
                    const toWrite = { ...updatedObject };
                    if (websitePriceHelper.isEligibleOrder(order)) {
                        const commissionRows = await tx.getData(
                            `SELECT COUNT(*) AS c FROM partner_commission WHERE order_id = ${Number(dataObj.order_id)}`);
                        // frozen once the partner verified or a commission row exists: those records must not change
                        if (!websitePriceHelper.isFrozen(order, commissionRows?.[0]?.c)) {
                            const found = await websitePriceHelper.latestPrice(tx.getData, order.stock_details_id);
                            if (found) {
                                toWrite.rm_approval_website_price = found.price;
                                priceInfo = { source: found.source, price_date: found.price_date };
                            } else {
                                // no valid website price on or before today: keep the stored snapshot, invent nothing
                                priceInfo = { source: 'NOT_AVAILABLE', price_date: null };
                            }
                        }
                    }
                    await tx.insertData(
                        `UPDATE order_transactions SET ?
                          WHERE order_id = ${Number(dataObj.order_id)}
                            AND user_id = ${Number(dataObj.user_id)}
                            AND stock_details_id = ${Number(dataObj.stock_details_id)}`, toWrite);
                    return { ok: true, written: toWrite };
                });
                if (outcome.error) return next(CustomErrorHandler.badRequest(outcome.error));
                Object.assign(updatedObject, outcome.written);
            } else if (allocationRows) {
                // Atomic: order row locked, ST stage + allocation saved together or not at all.
                const outcome = await withTransaction(async (tx) => {
                    // the LOCKED order row is the source of truth for quantity, price and type
                    const locked = await tx.getData(
                        `SELECT order_id, order_custom_id, user_id, stock_details_id, transaction_type, advisor_id,
                                quantity, price_per_share, markAsSold, st_status
                           FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} FOR UPDATE`);
                    if (!locked?.length) return { error: 'Order not found' };
                    const lockedOrder = locked[0];
                    if (lockedOrder.st_status === 'COMPLETED') return { error: 'Share transfer is already completed for this order.' };
                    if (!thangivAllocation.requiresAllocation(lockedOrder)) return { error: 'This order does not need a Thangiv account allocation. Reload and try again.' };
                    const accounts = await tx.getData(
                        `SELECT thangiv_broker_id, broker_type, broker_name, broker_custom_id, client_id, client_name
                           FROM thangiv_brokers`);
                    const rebuilt = thangivAllocation.buildAllocations(lockedOrder, {
                        thangiv_broker_type: dataObj.thangiv_broker_type,
                        nsdl_quantity: dataObj.nsdl_quantity,
                        cdsl_quantity: dataObj.cdsl_quantity,
                    }, accounts);
                    if (rebuilt.error) return { error: rebuilt.error };
                    await tx.insertData(
                        `UPDATE order_transactions SET ?
                          WHERE order_id = ${Number(dataObj.order_id)}
                            AND user_id = ${Number(dataObj.user_id)}
                            AND stock_details_id = ${Number(dataObj.stock_details_id)}`, updatedObject);
                    const inserted = [];
                    for (const r of rebuilt.rows) {
                        const res2 = await tx.insertData(`INSERT INTO order_thangiv_allocations SET ?`, {
                            order_id: Number(dataObj.order_id),
                            ...r,
                            recorded_by: dataObj.employee_id,
                        });
                        inserted.push({ ...r, allocation_id: res2.insertId });
                    }
                    // inventory ledger (only when the cutover switch is set; the switch is NULL today)
                    await stInventory.postOrderMovements(tx, {
                        order: lockedOrder,
                        allocations: inserted,
                        stDatetime: dataObj.st_datetime,
                        actorId: req.user?._id,
                    });
                    return { ok: true };
                });
                if (outcome.error) return next(CustomErrorHandler.badRequest(outcome.error));
            } else {
                await insertData(query, updatedObject, next);
            }

            // P3b: covers B-04 paths #4/#5/#6 — RM markAsSold-approve, and whichever of
            // RM/AM/ST stage progression above is the one that completes the order.
            // REPLACES the old inline "fetch order, check all-COMPLETED, write
            // assign_partner" block that used to live here (see completionHook.js
            // header for the exact behavior difference: advisor-2 / mark-as-sold
            // orders no longer get assign_partner written, by design — D-05).
            // actorId uses employee_id (the body-supplied acting staff id), matching
            // this handler's existing trust model (the RM-assignment check above
            // already trusts employee_id the same way).
            if (!postedStEdit) try {
                await completionHook.onOrderFullyCompleted(dataObj.order_id, dataObj.employee_id);
            } catch (hookErr) {
                console.error('[completionHook] updateOrderStatus call failed:', hookErr.message);
            }

            return res.json({
                success: true,
                message: "Order status updated successfully",
                data: updatedObject,
                // set only for an eligible Partner BUY price approval: where the Website Price came from
                // (TODAY, PREVIOUS date, or NOT_AVAILABLE when no valid price exists on or before today)
                ...(priceInfo ? { website_price: priceInfo } : {})
            });

        } catch (error) {
            next(error);
        }
    },

    async verifyOrder(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const verifySchema = Joi.object({
                order_id: Joi.number().integer().required(),
                verify: Joi.number().valid(0, 1).required()
            });

            const { error, value } = verifySchema.validate(req.body);

            if (error) {
                return next(error);
            }

            /* ------------------ ROLE CHECK (partner confirmation; RM is view-only) ------------------ */
            const verifyActor = await refundHelper.getActor(req.user?._id, next);
            if (!verifyActor || !['PARTNER', 'AM', 'ADMIN'].includes(verifyActor.user_type)) {
                return next(new CustomErrorHandler(403, "You are not allowed to verify orders"));
            }

            /* ------------------ Check Order Exists ------------------ */
            const checkQuery = `
            SELECT order_id, verify, partner_verified_at
            FROM order_transactions
            WHERE order_id = ${value.order_id}
            LIMIT 1
        `;

            const orderData = await getData(checkQuery, next);

            if (!orderData || orderData.length === 0) {
                return next(
                    CustomErrorHandler.notFound("Order not found")
                );
            }

            /* ------------------ Update Verify Status ------------------ */
            const updateQuery = `
            UPDATE order_transactions
            SET ?
            WHERE order_id = ${value.order_id}
        `;

            // Partner verification date: saved once, at the moment the partner verifies (IST, like the
            // other app-entered dates). Un-verifying clears it only while the order is still at verify = 1.
            const verifyUpdate = { verify: value.verify };
            if (value.verify === 1 && !orderData[0].partner_verified_at) {
                const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
                verifyUpdate.partner_verified_at = ist.toISOString().slice(0, 19).replace('T', ' ');
            } else if (value.verify === 0 && Number(orderData[0].verify) === 1) {
                verifyUpdate.partner_verified_at = null;
            }

            await insertData(
                updateQuery,
                verifyUpdate,
                next
            );

            return res.json({
                success: true,
                message:
                    value.verify === 1
                        ? "Order verified successfully"
                        : "Order verification removed successfully",
                data: {
                    order_id: value.order_id,
                    verify: value.verify
                }
            });

        } catch (error) {
            next(error);
        }
    },

    async getUserHoldings(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().required(),
                stock_details_id: Joi.number().integer().optional(),
                broker_id: Joi.number().integer().optional(),
                company_name: Joi.string().optional(),
                advisor_id: Joi.number().integer().optional(),
                pagination: Joi.boolean().default(false),
                current_page: Joi.number().integer().min(1).default(1),
                per_page_records: Joi.number().integer().min(1).default(10),
            });

            const { error, value } = holdingSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Base Query (The "View" Logic) ------------------ */
            let selectClause = `
                SELECT 
                    ot.stock_details_id,
                    ot.user_id,
                    ot.position_group,  /* ADDED POSITION GROUP HERE */
                    ad.advisor_name,
                    bro.broker_name,
                    st.company_name,
                    MAX(${sectorName('st')}) AS sector_name,
                    MAX(${stockClass('st')}) AS stock_class,
                    sp.prev_price,
                    sp.today_prices AS latest_price,

                    /* AVG PRICE */
                    (
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0)
                    ) AS avg_price,

                    /* NET QUANTITY */
                    SUM(CASE 
                        WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                        WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity
                        ELSE 0
                    END) AS total_quantity,

                    /* INVESTED AMOUNT */
                    (
                        (SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0)) 
                        *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)
                    ) AS investment_amount,

                    /* MARKET VALUE */
                    SUM(sp.today_prices * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) AS market_value,

                    /* OVERALL P/L */
                    (
                        SUM(sp.today_prices * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) -
                        ((SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0)) *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END))
                    ) AS overall_PL,

                    /* OVERALL P/L % */
                    CAST(
                        ((SUM(sp.today_prices * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) -
                        ((SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0)) *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)))
                        / 
                        NULLIF(((SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0)) *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)), 0) * 100)
                    AS DECIMAL(10,2)) AS overall_PL_percentage,

                    /* DAILY P/L */
                    SUM((sp.today_prices - sp.prev_price) * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) AS daily_PL,

                    /* DAILY P/L % */
                    CAST(
                        (SUM((sp.today_prices - sp.prev_price) * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) /
                        NULLIF(SUM(sp.prev_price * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END), 0) * 100)
                    AS DECIMAL(10,2)) AS daily_PL_percentage,

                        ot.rm_status,
                        ot.am_status,
                        ot.st_status,
                        ot.payments_count
                    FROM ${DB_NAME}.order_transactions ot
                    JOIN ${DB_NAME}.stock_details st ON ot.stock_details_id = st.stock_details_id
                    JOIN ${DB_NAME}.advisor ad ON ad.advisor_id = ot.advisor_id
                    JOIN ${DB_NAME}.broker bro ON bro.broker_id = ot.broker_id
                    JOIN ${DB_NAME}.stock_price sp ON sp.stock_details_id = st.stock_details_id
                    JOIN (
                        SELECT stock_details_id, MAX(stock_price_id) AS latest_id 
                        FROM ${DB_NAME}.stock_price 
                        GROUP BY stock_details_id
                    ) latest ON latest.latest_id = sp.stock_price_id
                `;

            /* ------------------ Dynamic Filters (WHERE Clause) ------------------ */
            let whereClause = ` 
                WHERE ot.rm_status='COMPLETED' AND ot.am_status='COMPLETED' AND ot.st_status='COMPLETED'
                AND ot.user_id = ${value.user_id}
                /* THIS ENSURES WE ONLY SHOW THE ACTIVE HOLDING CYCLE */
                AND ot.position_group = (
                    SELECT MAX(position_group) 
                    FROM ${DB_NAME}.order_transactions 
                    WHERE user_id = ot.user_id 
                    AND stock_details_id = ot.stock_details_id 
                    AND broker_id = ot.broker_id
                )
            `;

            if (value.stock_details_id) {
                whereClause += ` AND ot.stock_details_id = ${value.stock_details_id}`;
            }
            if (value.company_name) {
                whereClause += ` AND (st.company_name LIKE '%${value.company_name}%' OR ${stockClass('st')} LIKE '%${value.company_name}%')`;
            }
            if (value.broker_id) {
                whereClause += ` AND ot.broker_id = ${value.broker_id}`;
            }
            if (value.advisor_id) {
                whereClause += ` AND ot.advisor_id = ${value.advisor_id}`;
            }

            /* ------------------ Group By Clause ------------------ */
            let groupByClause = `
                GROUP BY 
                    ot.stock_details_id, ot.user_id, ot.position_group, ad.advisor_name, 
                    bro.broker_name, st.company_name, sp.prev_price, sp.today_prices, 
                    ot.rm_status, ot.am_status, ot.st_status, ot.payments_count
            `;
            let havingClause = `
                HAVING 
                    SUM(CASE 
                        WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                        WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity
                        ELSE 0
                    END) > 0
            `;

            // Combine parts
            let fullQuery = selectClause + whereClause + groupByClause + havingClause;

            /* ------------------ Pagination ------------------ */
            let page = { pageQuery: '' };
            if (value.pagination) {
                page = await paginationQuery(
                    fullQuery,
                    next,
                    value.current_page,
                    value.per_page_records
                );
            }

            fullQuery += page.pageQuery;
            console.log("Executing Query:", fullQuery);

            /* ------------------ Fetch Data ------------------ */
            const data = await getData(fullQuery, next);

            return res.json({
                status: 200,
                message: 'success',
                total_records: page.total_rec || data.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: value.current_page,
                data: data
            });

        } catch (err) {
            next(err);
        }
    },

    async getStockOrderList(req, res, next) {
        try {
            // approval-time Website Price (migration 031); NULL while the column does not exist
            const hasWebsitePrice = await websitePriceHelper.hasColumn(next);
            /* ------------------ Base Query ------------------ */
            let query = `
                SELECT
                    ot.order_id AS order_transaction_id,
                    ot.order_id,
                    ot.order_custom_id AS order_custom_id,
                    ot.stock_details_id,
                    ot.user_id,
                    ot.transaction_type,
                    CONCAT(users.first_name, ' ', users.middle_name,' ', users.last_name) AS client_name,
                    CONCAT(
                        rm.first_name, ' ',
                        IFNULL(rm.middle_name, ''), 
                        IF(rm.middle_name IS NOT NULL AND rm.middle_name != '', ' ', ''),
                        rm.last_name
                    ) AS rmName,
                    users.phone_number AS client_phone,
                    users.user_custum_id,
                    CASE
                        WHEN users.residency_status = 1 THEN 'Resident'
                        ELSE 'Non Resident'
                    END AS residency_status,
                    CONCAT(
                        partner_user.first_name,
                        ' ',
                        partner_user.middle_name,
                        ' ',
                        partner_user.last_name
                    ) AS partner_name,
                    partner_user.phone_number AS partner_phone,
                    partner_user.user_id AS partner_id,
                    partner_user.user_custum_id AS partner_userID,
                    ad.advisor_name,
                    bro.broker_name,
                    st.company_name,
                    sp.prev_price,
                    sp.today_prices AS latest_price,
                    ot.price_per_share AS stock_price,
                    ot.current_share_price AS current_share_price,
                    ot.quantity AS quantity,
                    ot.user_quantity AS user_quantity,
                    (ot.price_per_share * ot.quantity) AS investment_amount,
                    (sp.today_prices * ot.quantity) AS market_value,
                    (sp.today_prices * ot.quantity) - (ot.price_per_share * ot.quantity) AS overall_PL,
                    ((sp.today_prices - sp.prev_price) * ot.quantity) AS daily_PL,
                    CASE
                        WHEN ot.addedUserId IS NULL THEN 'User'
                        ELSE 'RM'
                    END AS added_by,
                    ot.order_type,
                    ot.rm_status,
                    ot.am_status,
                    ot.st_status,
                    ot.payments_count,
                    ot.created_at,
                    ot.rm_datetime,
                    ot.st_datetime,
                    ot.am_datetime,
                    ot.partner_price AS partner_price,
                    ${websitePriceHelper.sql('ot', hasWebsitePrice)} AS rm_approval_website_price,
                    ot.verify,
                    ot.share_Debit_Invoice,
                    ot.commission_inv_number,
                    ot.share_Debit_Datetime,
                    ot.markAsSoldStatus,
                    ot.markAsSold,
                    ot.share_Debit_Invoice,
                    ot.refund_status,
                    ot.cancellation_status,
                    CASE
                        WHEN ot.transaction_type = 'SELL' THEN
                            CASE
                                WHEN ot.markAsSold = 1 THEN 'Mark As Sold'
                                ELSE 'Thangiv'
                            END
                        ELSE NULL
                    END AS selling_type,
                    CASE
                        WHEN latest_payment.payment_type = 'FULL' THEN 'FULL PAYMENT'
                        WHEN latest_payment.payment_type = 'PARTIAL' THEN 'PARTIAL PAYMENT'
                        ELSE latest_payment.payment_type
                    END AS payment_type,
                    latest_payment.remaining_amount AS Balance,
                    latest_payment.payment_custom_id,
                    /* AM payment status of a BUY order: blank until the AM has acted on a payment row */
                    CASE WHEN ot.transaction_type = 'BUY' THEN latest_am_payment.am_status ELSE NULL END AS am_payment_status,
                    /* Amount paid by AM (sum of AM-verified payments) */
                    COALESCE(am_payment_sum.total_paid_am, 0) AS amount_paid_am,
                    /* Outstanding balance (Deal Value - Amount Paid by AM) */
                    (ot.price_per_share * ot.quantity) - COALESCE(am_payment_sum.total_paid_am, 0) AS outstanding_balance,
                    /* Phase 9: Overall KYC status (VERIFIED if PAN+all banks verified, REJECTED if any rejected, PENDING otherwise) */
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
                JOIN stock_details st
                    ON ot.stock_details_id = st.stock_details_id
                JOIN advisor ad
                    ON ad.advisor_id = ot.advisor_id
                JOIN broker bro
                    ON bro.broker_id = ot.broker_id
                JOIN users users
                    ON users.user_id = ot.user_id
                JOIN stock_price sp
                    ON sp.stock_details_id = st.stock_details_id
                JOIN (
                    SELECT stock_details_id, MAX(stock_price_id) AS latest_id
                    FROM stock_price
                    GROUP BY stock_details_id
                ) latest
                    ON latest.latest_id = sp.stock_price_id
                LEFT JOIN users partner_user
                    ON partner_user.user_id = ot.addedPartnerID
                LEFT JOIN users rm
                    /* P4: prefer the order's owner_rm_id so the displayed "RM" name matches
                     * who is actually authorized to act on this order; falls back to
                     * assign_to for legacy owner-NULL rows. */
                    ON rm.user_id = COALESCE(ot.owner_rm_id, users.assign_to)
                LEFT JOIN (
                    SELECT pt1.order_id, pt1.payment_type,pt1.remaining_amount,pt1.payment_custom_id
                    FROM payment_transactions pt1
                    INNER JOIN (
                        SELECT order_id, MAX(payment_id) AS latest_payment_id
                        FROM payment_transactions
                        GROUP BY order_id
                    ) pt2
                        ON pt2.order_id = pt1.order_id
                        AND pt2.latest_payment_id = pt1.payment_id
                ) latest_payment
                    ON latest_payment.order_id = ot.order_id
                /* AM verification status of the LATEST payment row (highest payment_id), same row as latest_payment.
                 * No am_Datetime filter: a new RM payment has am_Datetime NULL and must show its own PENDING status. */
                LEFT JOIN (
                    SELECT pa1.order_id, pa1.am_status
                    FROM payment_transactions pa1
                    INNER JOIN (
                        SELECT order_id, MAX(payment_id) AS latest_am_payment_id
                        FROM payment_transactions
                        GROUP BY order_id
                    ) pa2
                        ON pa2.order_id = pa1.order_id
                        AND pa2.latest_am_payment_id = pa1.payment_id
                ) latest_am_payment
                    ON latest_am_payment.order_id = ot.order_id
                /* Sum of all AM-verified payments (am_status = 'RECEVIED') */
                LEFT JOIN (
                    SELECT order_id, SUM(amount) AS total_paid_am
                    FROM payment_transactions
                    WHERE am_status = 'RECEVIED'
                    GROUP BY order_id
                ) am_payment_sum
                    ON am_payment_sum.order_id = ot.order_id
                /* Phase 9: PAN verification status (per user, not global) */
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
                ) pan_status
                    ON pan_status.user_id = ot.user_id
                /* Phase 9: Bank verification counts per user (aggregated) */
                LEFT JOIN (
                    SELECT
                        user_id,
                        COUNT(DISTINCT bank_id) AS total_banks,
                        COUNT(DISTINCT CASE WHEN bank_verification_status = 'VERIFIED' THEN bank_id END) AS verified_banks,
                        CASE WHEN COUNT(DISTINCT CASE WHEN bank_verification_status = 'REJECTED' THEN bank_id END) > 0 THEN 1 ELSE 0 END AS has_rejected_bank
                    FROM user_bank_details
                    WHERE is_deleted = 0
                    GROUP BY user_id
                ) bank_counts
                    ON bank_counts.user_id = ot.user_id
                WHERE 1
            `;

            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().optional(),
                stock_details_id: Joi.number().integer(),
                broker_id: Joi.number().integer(),
                advisor_id: Joi.number().integer(),
                employee_type: Joi.string()
                    .valid('RM', 'AM', 'ST', 'PARTNER', 'ADMIN')
                    .optional(),

                employee_id: Joi.when('employee_type', {
                    is: Joi.string().valid('RM', 'PARTNER').required(),
                    then: Joi.number().integer().required(),
                    otherwise: Joi.number().integer().optional()
                }),
                transaction_type: Joi.string()
                    .valid('BUY', 'SELL')
                    .optional(),
                rm_id: Joi.number().integer().optional(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
                status: Joi.string().valid(
                    'PENDING',
                    'RM_COMPLETED',
                    'RM_PROCCESSING',
                    'AM_COMPLETED',
                    'ST_PROCCESSING',
                    'AM_PROCCESSING',
                    'REJECTED',
                    'CANCEL',
                    'COMPLETED',
                    'MarkAsSOLD'
                ).optional(),
                markAsSold: Joi.string().valid('PENDING', 'APPROVED', 'CANCELLED').optional(),
                selling_type: Joi.string().valid('THANGIV', 'MARK_AS_SOLD').optional(),
                from_date: Joi.string().optional(),
                to_date: Joi.string().optional(),
                company_name: Joi.string().optional(),
                searchUser: Joi.string().optional(),
                order_id: Joi.string().optional(),
                sort_field: Joi.string().optional(),
                sort_order: Joi.string().optional(),
                order: Joi.string().valid('Partner').optional(),
                verify: Joi.string().valid('verify', 'notverify').optional(),
                // partner confirmation on the Verify Invoices list: verified (verify = 1) or pending (verify = 0)
                partner_verify: Joi.string().valid('verified', 'pending').optional(),
                rm_status: Joi.string().optional(),
                am_status: Joi.string().optional(),
                st_status: Joi.string().optional(),
                partner_id: Joi.number().integer().optional(),
            });

            const { error, value } = holdingSchema.validate(req.query ?? {});
            if (error) return next(error);

            /* ------------------ Filters ------------------ */

            if (value.user_id) {
                cond += ` AND ot.user_id = ${value.user_id}`;
            }

            if (value.stock_details_id) {
                cond += ` AND ot.stock_details_id = ${value.stock_details_id}`;
            }

            if (value.order_id) {
                cond += ` AND ot.order_custom_id = '${value.order_id}'`;
            }

            if (value.employee_id && value.employee_type == "RM") {
                // P4: owner-based. COALESCE keeps legacy owner-NULL rows visible via assign_to
                // until the backfill; new rows are scoped by who actually owns them.
                cond += ` AND COALESCE(ot.owner_rm_id, users.assign_to) = ${value.employee_id}`;
            }

            if (value.rm_id) {
                cond += ` AND COALESCE(ot.owner_rm_id, users.assign_to) = ${value.rm_id}`;
            }

            if (value.employee_id && value.employee_type == "PARTNER") {
                cond += ` AND ot.addedPartnerID = ${value.employee_id}`;
            }

            if (value.order === "Partner") {
                if (value.partner_id) {
                    cond += ` AND ot.addedPartnerID = ${value.partner_id}`;
                } else {
                    cond += ` AND ot.addedPartnerID IS NOT NULL`;
                }
            }

            if (value.partner_id) {
                cond += ` AND ot.addedPartnerID = ${value.partner_id}`;
            }

            // Verify Invoices / Commission List: an RM only ever sees partner orders of their own clients,
            // whatever employee_id / rm_id the request carries.
            if (value.verify) {
                const listActor = await refundHelper.getActor(req.user?._id, next);
                if (listActor && listActor.user_type === 'RM') {
                    // P4: owner-based.
                    cond += ` AND COALESCE(ot.owner_rm_id, users.assign_to) = ${Number(listActor.user_id)} AND ot.addedPartnerID IS NOT NULL`;
                }
            }

            if (value.verify === "verify") {
                cond += ` AND ot.verify = 2 `;
            }

            if (value.verify === "notverify") {
                cond += ` AND ot.verify != 2 `;
            }

            if (value.partner_verify === "verified") {
                cond += ` AND ot.verify = 1 `;
            } else if (value.partner_verify === "pending") {
                cond += ` AND ot.verify = 0 `;
            }


            // if (value.status === "MarkAsSOLD" && (value.employee_type === "RM")) {
            if (value.status === "MarkAsSOLD") {
                if (value.markAsSold) {
                    cond += `  AND ot.markAsSold = 1 AND ot.markAsSoldStatus = '${value.markAsSold}'`;
                } else {
                    cond += `  AND ot.markAsSold = 1`;
                }
            }

            if (value.selling_type) {

                if (value.selling_type === "THANGIV") {
                    cond += ` AND ot.markAsSold <> 1`;
                }

                if (value.selling_type === "MARK_AS_SOLD") {
                    cond += ` AND ot.markAsSold = 1`;
                }
            }

            if (value.rm_status) {
                cond += ` AND ot.rm_status = '${value.rm_status}'`;
            }

            if (value.am_status) {
                cond += ` AND ot.am_status = '${value.am_status}'`;
            }

            if (value.st_status) {
                cond += ` AND ot.st_status = '${value.st_status}'`;
            }

            // ---- ALL PENDING (Only RM PENDING) ----
            if (value.status === "PENDING" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += `  AND (ot.rm_status = 'PENDING' OR ot.rm_status = 'HOLD') AND ot.am_status = 'PENDING' AND ot.st_status = 'PENDING' AND ot.markAsSold <> 1`;
            }

            // ---- SALE PROCCESSING (Only RM PROCCESSING) ----
            if (value.status === "RM_PROCCESSING" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += ` AND ot.rm_status = 'PROCCESSING' AND ot.am_status = 'PENDING' AND ot.st_status = 'PENDING' AND ot.markAsSold <> 1`;
            }

            // ---- COMPLETED (Only RM completed) ----
            if (value.status === "RM_COMPLETED" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += ` AND ot.rm_status = 'COMPLETED' AND ot.am_status = 'PENDING' AND ot.st_status = 'PENDING' AND ot.markAsSold <> 1`;
            }

            // ---- ONLY BUY RM AND AM COMPLETED () ----
            if (value.status === "AM_COMPLETED" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += ` AND ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND (ot.st_status = 'PENDING' OR ot.st_status = 'HOLD') AND ot.markAsSold <> 1`;
            }

            // ---- ONLY SELL RM AND ST PENDING () ----
            if (value.status === "ST_PROCCESSING" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += ` AND ot.rm_status = 'COMPLETED' AND ot.am_status != 'COMPLETED' AND (ot.st_status = 'PENDING' OR ot.st_status = 'HOLD') AND ot.markAsSold <> 1`;
            }

            // ---- ONLY SELL RM AND ST COMPLETED () ----
            if (value.status === "AM_PROCCESSING" && (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST")) {
                cond += ` AND ot.rm_status = 'COMPLETED' AND ot.st_status = 'COMPLETED' AND ot.am_status != 'COMPLETED' AND ot.markAsSold <> 1`;
            }

            if (
                value.status === "COMPLETED" &&
                (value.employee_type === "RM" || value.employee_type === "AM" || value.employee_type === "ST" || value.employee_type === "PARTNER")
            ) {
                cond += ` 
                    AND ot.rm_status = 'COMPLETED' 
                    AND ot.am_status = 'COMPLETED' 
                    AND ot.st_status = 'COMPLETED'
                    AND ot.markAsSold <> 1
                `;

                if (value.transaction_type === "BUY") {
                    cond += ` AND ot.advisor_id <> 2 `;
                }
            }

            if (value.transaction_type) {
                cond += ` AND ot.transaction_type = '${value.transaction_type}'`;
            }

            if (value.broker_id) {
                cond += ` AND ot.broker_id = ${value.broker_id}`;
            }

            if (value.advisor_id) {
                cond += ` AND ot.advisor_id = ${value.advisor_id}`;
            }

            if (value.company_name) {
                cond += ` AND (st.company_name LIKE '%${value.company_name}%' OR ${stockClass('st')} LIKE '%${value.company_name}%')`;
            }

            if (value.searchUser) {
                cond += ` 
                    AND CONCAT(users.first_name,' ',users.middle_name,' ',users.last_name) 
                    LIKE '%${value.searchUser}%'
                `;
            }

            if (value.from_date) {
                cond += ` AND DATE(ot.created_at) >= '${value.from_date}'`;
            }

            if (value.to_date) {
                cond += ` AND DATE(ot.created_at) <= '${value.to_date}'`;
            }

            // A BUY order with an active or finished refund (REQUESTED, ACCEPTED, PARTIALLY_REFUNDED,
            // REFUNDED) leaves the stage-wise lists; it is listed under Refund Summary instead. A rejected
            // request sets refund_status back to NONE (database trigger), so the order reappears in the stage
            // its untouched rm/am/st statuses match. SELL orders are never filtered by refund state.
            // Reports and lists without a status filter still show every order with its refund status.
            // Exception: Buy Orders Approved (RM_COMPLETED) keeps an order whose refund was requested; only the
            // completed-cancellation exclusion applies there (the stage conditions above still decide who is listed).
            if (value.status) {
                if (value.status !== 'RM_COMPLETED') {
                    cond += ` AND (ot.transaction_type <> 'BUY' OR ot.refund_status = 'NONE')`;
                }
                cond += ` AND ot.cancellation_status <> 'COMPLETED'`;
            }

            query += cond;
            // query += ` ORDER BY ot.updated_on DESC, ot.order_id DESC `;
            if (value.sort_field && value.sort_order) {
                query += ` ORDER BY ${value.sort_field} ${value.sort_order}`;
            } else {
                query += ` ORDER BY ot.updated_on DESC, ot.order_id DESC`;
            }

            /* ------------------ Pagination ------------------ */
            if (value.pagination) {
                page = await paginationQuery(
                    // query + cond,
                    query,
                    next,
                    value.current_page,
                    value.per_page_records
                );
            }
            query += page.pageQuery;
            // query += cond + page.pageQuery;

            /* ------------------ Fetch Data ------------------ */
            const data = await getData(query, next);

            /* Phase 8: Add CMR status to each order (for ST share transfer listing) */
            const enrichedData = await Promise.all(
                data.map(async (order) => {
                    try {
                        const cmrStatus = await cmrStatusCalculator.calculateOverallStatus(order.user_id, next);
                        return {
                            ...order,
                            cmr_verification_status: cmrStatus.status,
                            cmr_status_summary: {
                                status: cmrStatus.status,
                                active_count: cmrStatus.activeCount,
                                rejected_count: cmrStatus.rejectedCount,
                                verified_count: cmrStatus.verifiedCount
                            }
                        };
                    } catch (err) {
                        // Fallback: return order without CMR status
                        return { ...order, cmr_verification_status: 'PENDING' };
                    }
                })
            );

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? enrichedData.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: enrichedData.length,
                data: enrichedData
            });

        } catch (err) {
            next(err);
        }
    },

    async getHoldingStockQuantity(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().required(),
                stock_details_id: Joi.number().integer().required(),
                broker_id: Joi.number().integer().required(),
                advisor_id: Joi.number().integer().required(),
            });

            const { error, value } = holdingSchema.validate(req.query ?? {});
            if (error) return next(error);

            /* ------------------ Base Query ------------------ */
            let query = `
                 SELECT 
                    SUM(
                        CASE 
                            WHEN ot.transaction_type = 'BUY' THEN ot.quantity
                            WHEN ot.transaction_type = 'SELL' THEN -ot.quantity
                            ELSE 0
                        END
                    ) AS remaining_quantity
                FROM order_transactions ot
                WHERE ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
            `;

            /* ------------------ Filters ------------------ */
            query += ` AND ot.user_id = ${value.user_id}`;
            query += ` AND ot.stock_details_id = ${value.stock_details_id}`;
            query += ` AND ot.broker_id = ${value.broker_id}`;
            query += ` AND ot.advisor_id = ${value.advisor_id}`;

            console.log("Holding Quantity Query =>", query);

            /* ------------------ Fetch Data ------------------ */
            const result = await getData(query, next);

            const remainingQty = result?.[0]?.remaining_quantity ?? 0;

            return res.json({
                success: true,
                data: {
                    remaining_quantity: remainingQty
                }
            });

        } catch (err) {
            next(err);
        }
    },

    async getOrderDetails(req, res, next) {
        try {
            const hasWebsitePrice = await websitePriceHelper.hasColumn(next);
            /* ------------------ Validation Schema ------------------ */
            const orderSchema = Joi.object({
                order_id: Joi.number().integer().required()
            });

            const { error } = orderSchema.validate(req.query ?? {});
            if (error) return next(error);

            /* ------------------ Order Details Query ------------------ */
            const orderQuery = `
            SELECT 
                ot.order_id,
                ot.user_id,
                ot.advisor_id,
                ot.broker_id,
                ot.order_custom_id,
                ot.order_type,
                ot.stock_details_id,
                b.broker_name AS broker_name, 
                sd.isin_no, 
                sd.company_name, 
                sd.script_name, 
                ot.transaction_type, 
                sp.today_prices,
                ot.price_per_share AS buy_price,
                ot.current_share_price AS current_share_price,
                ot.user_share_price AS user_share_price,
                ot.partner_price AS partner_price,
                ${websitePriceHelper.sql('ot', hasWebsitePrice)} AS rm_approval_website_price,
                ot.quantity,
                ot.bank_id,
                ot.user_quantity,
                (ot.price_per_share * ot.quantity) AS deal_value, 
                ot.rm_status,
                ot.am_status,
                ot.st_status,
                ot.addedUserId,
                DATE_FORMAT(
                    CONVERT_TZ(ot.created_at, '+00:00', '+05:30'),
                    '%d-%m-%Y'
                ) AS order_date,
                DATE_FORMAT(
                    CONVERT_TZ(ot.created_at, '+00:00', '+05:30'),
                    '%h:%i:%s %p'
                ) AS order_time,
                ot.st_datetime,
                ot.rm_datetime,
                ot.created_at,
                ot.remark,
                ot.share_Debit_Invoice,
                ot.share_Debit_Path,
                ot.share_Debit_Datetime,
                ot.user_Datetime,
                ot.am_datetime,
                ot.refund_status,
                ot.cancellation_status,
                ot.addedPartnerID,
                CONCAT(
                    rm.first_name, ' ',
                    IFNULL(rm.middle_name, ''),
                    IF(rm.middle_name IS NOT NULL AND rm.middle_name != '', ' ', ''),
                    rm.last_name
                ) AS rmName,
                /* P4: owner-based. Falls back to assign_to for legacy owner-NULL rows. */
                COALESCE(ot.owner_rm_id, usr.assign_to) AS rm_id
            FROM order_transactions ot
            JOIN stock_details sd
                ON sd.stock_details_id = ot.stock_details_id
            JOIN broker b
                ON b.broker_id = ot.broker_id
            JOIN users usr
                ON usr.user_id = ot.user_id
            LEFT JOIN users rm
            ON rm.user_id = COALESCE(ot.owner_rm_id, usr.assign_to)
            JOIN stock_price sp
                ON sp.stock_details_id = ot.stock_details_id
            JOIN (
                SELECT stock_details_id, MAX(stock_price_id) AS latest_id
                FROM stock_price
                GROUP BY stock_details_id
            ) latest
                ON latest.latest_id = sp.stock_price_id
            WHERE ot.order_id = ${req.query.order_id}
        `;

            const orderData = await getData(orderQuery, next);

            if (!orderData.length) {
                return next(
                    CustomErrorHandler.notFound('Order not found')
                );
            }

            const userId = orderData[0].user_id;

            /* ------------------ KYC document access ------------------ */
            // File paths go only to staff, the order's partner or the customer. The open
            // /orderDetails route has no req.user, so it never receives them.
            const actor = req.user ? await ownership.getActor(req.user._id, next) : null;
            const canViewKycFiles = !!actor && (
                ['RM', 'AM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type) ||
                (actor.user_type === 'PARTNER' && Number(orderData[0].addedPartnerID) === Number(actor.user_id)) ||
                Number(actor.user_id) === Number(userId)
            );
            const documentPathSql = canViewKycFiles
                ? `IF(IFNULL(d.is_deleted, 0) = 0, d.document_path, NULL)`
                : 'NULL';

            /* ------------------ Client Details ------------------ */
            const clientQuery = `
                SELECT 
                u.user_id,
                u.username,
                CONCAT(
                    u.first_name, ' ',
                    IFNULL(u.middle_name, ''), 
                    IF(u.middle_name IS NOT NULL AND u.middle_name != '', ' ', ''),
                    u.last_name
                ) AS client_name,
                u.user_custum_id,
                u.email,
                u.phone_number,
                JSON_ARRAYAGG(
                    JSON_OBJECT(
                        'doc_id', d.doc_id,
                        'document_name', d.document_name,
                        'document_number', d.document_number,
                        'document_path', ${documentPathSql},
                        'pan_verification_status', d.pan_verification_status,
                        'pan_verified_by', d.pan_verified_by,
                        'pan_verified_at', d.pan_verified_at,
                        'pan_rejection_reason', d.pan_rejection_reason,
                        'pan_verified_by_name', (SELECT CONCAT(u2.first_name, ' ', u2.last_name) FROM users u2 WHERE u2.user_id = d.pan_verified_by)
                    )
                ) AS documents
            FROM users u
            LEFT JOIN user_documents d 
                ON u.user_id = d.user_id
            WHERE u.user_id = ${userId}
            GROUP BY u.user_id 
            `;
            const clientData = await getData(clientQuery, next);

            /* ------------------ Broker Details with CMR Verification Status (Phase 8) ------------------ */
            const brokerQuery = `
                SELECT
                    cmr.cmr_id,
                    cmr.broker_custom_id,
                    cmr.client_name,
                    br.broker_name,
                    br.broker_id,
                    cmr.client_id,
                    br.broker_email,
                    br.broker_contact,
                    cmr.cmr_document,
                    cmr.cmr_password,
                    cmr.cmr_verification_status,
                    cmr.cmr_verified_by,
                    cmr.cmr_verified_at,
                    cmr.cmr_rejection_reason,
                    (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = cmr.cmr_verified_by) AS cmr_verified_by_name
                FROM broker br
                JOIN user_cmr_details cmr
                    ON cmr.broker_id = br.broker_id
                WHERE br.is_deleted = 0
                  AND cmr.is_deleted = 0
                  AND cmr.user_id = ${userId}
            `;
            const brokerData = await getData(brokerQuery, next);

            /* ------------------ Bank Details with Verification Status (Phase 6) ------------------ */
            const bankQuery = `
                SELECT
                    bank_id,
                    bank_name,
                    account_type,
                    account_no,
                    account_holder_name,
                    ifsc_code,
                    branch,
                    statement,
                    doc_pass,
                    bank_verification_status,
                    bank_verified_by,
                    bank_verified_at,
                    bank_rejection_reason,
                    (SELECT CONCAT(u.first_name, ' ', u.last_name) FROM users u WHERE u.user_id = bank_verified_by) AS bank_verified_by_name
                FROM user_bank_details
                WHERE is_deleted = 0
                  AND user_id = ${userId}
            `;
            const bankData = await getData(bankQuery, next);

            /* ------------------ Payment Details ------------------ */
            const paymentQuery = `SELECT pt.payment_custom_id, DATE_FORMAT(pt.created_at, '%d-%m-%Y') AS date,b.bank_id,b.bank_name,b.account_holder_name,pt.payment_id,pt.amount,pt.remaining_amount,pt.transaction_ref,pt.transaction_doc,pt.remark,pt.rm_status,pt.am_status,pt.am_remark,pt.payment_type,pt.user_Datetime,pt.rm_Datetime,pt.am_Datetime FROM payment_transactions pt LEFT JOIN user_bank_details b ON b.bank_id = pt.bank_id WHERE pt.order_id =  '${req.query.order_id}'`;

            const paymentData = await getData(paymentQuery, next);
            const refundDetails = await refundHelper.getDetails(req.query.order_id, next);

            /* ------------------ Snapshot Data (Phase 4) ------------------- */
            // Fetch snapshot if it exists. Apply same authorization as KYC files:
            // only staff, order owner (customer or partner), and assigned RM can see it.
            const snapshotQuery = `
                SELECT
                    snapshot_id, order_id, captured_at,
                    client_name, client_email, client_phone, pan_number,
                    demat_client_name, dp_name, dp_id, demat_client_id,
                    security_name, isin_no,
                    bank_name, bank_account_no, bank_ifsc, bank_branch, bank_account_type,
                    source_pan_doc_id, source_cmr_id, source_broker_id, source_bank_id
                FROM order_document_snapshots
                WHERE order_id = ${req.query.order_id}
            `;
            const snapshotData = canViewKycFiles ? await getData(snapshotQuery, next) : null;

            // Thangiv allocation (internal): staff only, never customers or partners. Empty for
            // historical orders (no allocation was ever recorded for them).
            let thangivAllocations = null;
            if (actor && ['RM', 'AM', 'ST', 'ADMIN'].includes(actor.user_type)) {
                thangivAllocations = await getData(
                    `SELECT broker_type, broker_name, broker_custom_id, client_id, client_name, direction, quantity, created_at
                       FROM order_thangiv_allocations
                      WHERE order_id = ${Number(req.query.order_id)} ORDER BY broker_type`, next) || [];
            }

            return res.json({
                message: 'success',
                records: 1,
                data: {
                    clientDetails: clientData[0] ?? {},
                    brokerDetails: brokerData ?? [],
                    bankDetails: bankData ?? {},
                    paymentDetails: paymentData ?? [],
                    refundDetails: refundDetails ?? null,
                    orderDetails: orderData[0],
                    thangivAllocations,
                    snapshot: snapshotData?.[0] ?? null
                }
            });

        } catch (err) {
            next(err);
        }
    },

    // async addUpdatePayment(req, res, next) {
    //     try {
    //         /* ------------------ Validation Schema ------------------ */
    //         const paymentSchema = Joi.object({
    //             payment_id: Joi.number().integer().optional(),
    //             order_id: Joi.number().integer().required(),
    //             bank_id: Joi.number().integer().required(),
    //             transaction_ref: Joi.string().optional(),
    //             amount: Joi.number().positive().required(),
    //             transaction_type: Joi.string()
    //                 .valid('BUY', 'SELL')
    //                 .optional(),
    //             payment_mode: Joi.string()
    //                 .valid('CASH', 'UPI', 'NEFT', 'RTGS', 'IMPS', 'CHEQUE')
    //                 .optional(),
    //             payment_type: Joi.string()
    //                 .valid('PARTIAL', 'FULL')
    //                 .required(),
    //             employee_type: Joi.string()
    //                 .valid('RM', 'AM')
    //                 .required(),
    //             user_Datetime: Joi.when('employee_type', {
    //                 is: 'RM',
    //                 then: Joi.string()
    //                     // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    //                     .required(),
    //                 otherwise: Joi.forbidden()
    //             }),
    //             rm_Datetime: Joi.when('employee_type', {
    //                 is: 'RM',
    //                 then: Joi.string()
    //                     // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    //                     .required(),
    //                 otherwise: Joi.forbidden()
    //             }),
    //             transaction_doc: Joi.when('employee_type', {
    //                 is: Joi.valid('AM', 'RM'),
    //                 then: Joi.string()
    //                     .trim()
    //                     .optional()
    //                     .invalid(null, '')
    //                     .messages({
    //                         'string.empty': 'transaction_doc cannot be empty',
    //                         'any.invalid': 'transaction_doc cannot be null',
    //                         'string.base': 'transaction_doc must be a file'
    //                     }),
    //                 otherwise: Joi.forbidden()
    //             }),
    //             am_Datetime: Joi.when('employee_type', {
    //                 is: 'AM',
    //                 then: Joi.string()
    //                     // .pattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    //                     .required(),
    //                 otherwise: Joi.forbidden()
    //             }),
    //             status: Joi.string()
    //                 .valid('RECEVIED', 'PENDING')
    //                 .required(),
    //             remark: Joi.string().allow('', null).optional()
    //         });

    //         const dataObj = { ...req.body };

    //         if (["AM", "RM"].includes(dataObj.employee_type)) {
    //             if (req.files?.transaction_doc?.length > 0) {
    //                 const file = req.files.transaction_doc[0];
    //                 dataObj.transaction_doc = `uploads/upload/${file.filename}`;
    //             }
    //         }

    //         /* ------------------ Validate ------------------ */
    //         const { error } = paymentSchema.validate(dataObj);
    //         if (error) return next(error);

    //         /* ------------------ Fetch Order Total ------------------ */
    //         const orderAmountQuery = `
    //             SELECT 
    //                 COALESCE(SUM(price_per_share * quantity), 0) AS order_amount
    //             FROM order_transactions
    //             WHERE order_id = ${dataObj.order_id}
    //         `;

    //         const orderAmountResult = await getData(orderAmountQuery, next);
    //         const orderAmount = orderAmountResult?.[0]?.order_amount || 0;

    //         if (!orderAmount) {
    //             return next(
    //                 CustomErrorHandler.badRequest('Invalid order or order amount not found')
    //             );
    //         }

    //         /* ------------------ Already Paid Amount ------------------ */
    //         let paidAmountQuery = `
    //             SELECT 
    //                 COALESCE(SUM(amount), 0) AS paid_amount
    //             FROM payment_transactions
    //             WHERE order_id = ${dataObj.order_id}
    //               AND (rm_status = 'RECEVIED'
    //               OR am_status = 'RECEVIED')
    //         `;

    //         /* Exclude current payment while updating */
    //         if (dataObj.payment_id) {
    //             paidAmountQuery += ` AND payment_id <> ${dataObj.payment_id}`;
    //         }

    //         const paidAmountResult = await getData(paidAmountQuery, next);
    //         const paidAmount = paidAmountResult?.[0]?.paid_amount || 0;

    //         const remainingAmount = orderAmount - paidAmount;

    //         // /* ------------------ Amount Validation ------------------ */
    //         if (dataObj.amount > remainingAmount) {
    //             return next(
    //                 CustomErrorHandler.badRequest(
    //                     `Payment exceeds remaining amount. Remaining: ${remainingAmount}`
    //                 )
    //             );
    //         }
    //         /* ------------------ Prepare Data ------------------ */
    //         dataObj.remaining_amount = remainingAmount - dataObj.amount;
    //         if (dataObj.employee_type == 'RM') {
    //             dataObj.rm_status = dataObj.status;
    //             delete dataObj.employee_type;
    //             delete dataObj.status;
    //         }

    //         if (dataObj.employee_type == 'AM') {
    //             dataObj.am_status = dataObj.status;
    //             delete dataObj.employee_type;
    //             delete dataObj.status;
    //         }

    //         let query = '';

    //         console.log("=========>", JSON.stringify(dataObj, null, 12));

    //         if (dataObj.payment_id) {
    //             /* ------------------ Update Payment ------------------ */
    //             query = `
    //                 UPDATE payment_transactions
    //                 SET ?
    //                 WHERE payment_id = ${dataObj.payment_id}
    //             `;
    //             dataObj.updated_on = new Date();
    //         } else {
    //             /* ------------------ Insert Payment ------------------ */
    //             query = `INSERT INTO payment_transactions SET ?`;
    //             // dataObj.rm_status = 'PENDING';
    //             // dataObj.am_status = 'PENDING';
    //             dataObj.created_at = new Date();
    //         }

    //         const result = await insertData(query, dataObj, next);

    //         if (!dataObj.payment_id && result.insertId) {
    //             dataObj.payment_id = result.insertId;
    //         }

    //         return res.json({
    //             success: true,
    //             message: dataObj.payment_id
    //                 ? 'Payment updated successfully'
    //                 : 'Payment added successfully',
    //             data: dataObj
    //         });

    //     } catch (error) {
    //         next(error);
    //     }
    // },
    async addUpdatePayment(req, res, next) {
        try {
            /* ------------------ VALIDATION SCHEMA ------------------ */
            const paymentSchema = Joi.object({
                payment_id: Joi.number().integer().optional(),
                transaction_type: Joi.string()
                    .valid('BUY', 'SELL')
                    .required(),
                order_id: Joi.number().integer().required(),
                employee_type: Joi.string().valid('RM', 'AM').required(),

                /* BANK ID */
                bank_id: Joi.when('employee_type', {
                    is: 'RM',                             // BUY + RM
                    then: Joi.number().integer().required(),
                    otherwise: Joi.when('payment_id', {
                        is: Joi.exist(),                 // SELL + AM (update)
                        then: Joi.number().integer().optional(),
                        otherwise: Joi.number().integer().required() // SELL + AM (insert)
                    })
                }),

                /* AMOUNT */
                amount: Joi.when('employee_type', {
                    is: 'RM',                             // BUY + RM
                    then: Joi.number().positive().required(),
                    otherwise: Joi.when('payment_id', {
                        is: Joi.exist(),                 // SELL + AM (update)
                        then: Joi.number().positive().optional(),
                        otherwise: Joi.number().positive().required() // SELL + AM (insert)
                    })
                }),

                /* PAYMENT TYPE */
                payment_type: Joi.when('employee_type', {
                    is: 'RM',                             // BUY + RM
                    then: Joi.string().valid('PARTIAL', 'FULL').required(),
                    otherwise: Joi.when('payment_id', {
                        is: Joi.exist(),                 // SELL + AM update
                        then: Joi.string().optional(),
                        otherwise: Joi.string().valid('PARTIAL', 'FULL').required()
                    })
                }),

                /* DATE FIELDS */
                user_Datetime: Joi.when('employee_type', {
                    is: 'RM',
                    then: Joi.string().required(),
                    otherwise: Joi.forbidden()
                }),

                rm_Datetime: Joi.when('employee_type', {
                    is: 'RM',
                    then: Joi.string().required(),
                    otherwise: Joi.forbidden()
                }),

                am_Datetime: Joi.when('employee_type', {
                    is: 'AM',
                    then: Joi.string().required(),
                    otherwise: Joi.forbidden()
                }),

                /* STATUS */
                /* NOT_RECEIVED is an AM-only value (BUY, checked again below) */
                status: Joi.when('employee_type', {
                    is: 'AM',
                    then: Joi.string().valid('RECEVIED', 'PENDING', 'NOT_RECEIVED').required(),
                    otherwise: Joi.string().valid('RECEVIED', 'PENDING').required()
                }),

                /* AM reason, mandatory when status = NOT_RECEIVED */
                am_remark: Joi.when('employee_type', {
                    is: 'AM',
                    then: Joi.when('status', {
                        is: 'NOT_RECEIVED',
                        then: Joi.string().trim().min(1).max(500).required(),
                        otherwise: Joi.forbidden()
                    }),
                    otherwise: Joi.forbidden()
                }),

                /* DOCUMENT */
                transaction_doc: Joi.string().optional(),

                /* ONLY AM CAN SEND TRANSACTION REF */
                transaction_ref: Joi.when('employee_type', {
                    is: 'AM',
                    then: Joi.string().allow('').optional(),
                    otherwise: Joi.forbidden()
                }),

                remark: Joi.string().allow('', null).optional()
            });

            const dataObj = { ...req.body };
            /* ------------------ FILE UPLOAD ------------------ */
            if (req.files?.transaction_doc?.length > 0) {
                const file = req.files.transaction_doc[0];
                dataObj.transaction_doc = `uploads/upload/${file.filename}`;
            }

            /* ------------------ VALIDATE INPUT ------------------ */
            const { error } = paymentSchema.validate(dataObj);
            if (error) return next(error);

            /* ------------------ TRANSACTION ID VALIDATION (AM only) ------------------
               Only runs when a value was actually submitted -- an empty
               transaction_ref (the existing NOT_RECEIVED carve-out, Joi
               already allows '') is left completely untouched, exactly as
               before. Length check first (cheap), then a duplicate check
               against every OTHER row in payment_transactions (own row
               excluded on update). The same value may exist unrelated in
               partner_commission.payment_id -- that is a separate table and
               a separate, independent uniqueness rule (migration 018). */
            if (dataObj.transaction_ref) {
                const refValue = String(dataObj.transaction_ref).trim();
                if (refValue.length > 0 && refValue.length < 12) {
                    return next(CustomErrorHandler.badRequest(
                        "Transaction ID must be at least 12 characters long."
                    ));
                }
                if (refValue.length > 0) {
                    const dupCond = dataObj.payment_id
                        ? ` AND payment_id <> ${Number(dataObj.payment_id)}`
                        : '';
                    const dupRows = await getData(
                        `SELECT payment_id FROM payment_transactions
                          WHERE transaction_ref = '${refValue.replace(/'/g, "''")}'${dupCond}
                          LIMIT 1`,
                        next
                    );
                    if (dupRows && dupRows.length) {
                        return next(new CustomErrorHandler(409,
                            "This Transaction ID already exists. Please enter a unique Transaction ID."
                        ));
                    }
                }
            }

            /* ------------------ RM OWNERSHIP GUARD (P5) ------------------ */
            // Mirrors the COALESCE(ot.owner_rm_id, <client>.assign_to) pattern already used
            // by every other RM ownership gate in this file (e.g. updateOrderStatus above,
            // getStockOrderList, getOrderDetails). The acting RM's own id comes from the JWT
            // (req.user._id), never from the request body: this endpoint's Joi schema has
            // never accepted an employee_id field, and the NOT_RECEIVED guard just below
            // already resolves the actor the same JWT-sourced way for the same reason.
            // AM is intentionally left untouched — no ownership restriction existed for AM
            // anywhere else either, and this fix does not add one. A missing/invalid order
            // is left to the existing "Invalid order" check further down.
            if (dataObj.employee_type === 'RM') {
                const ownerRows = await getData(
                    `SELECT COALESCE(ot.owner_rm_id, client.assign_to) AS resolved_owner
                       FROM order_transactions ot
                       LEFT JOIN users client ON client.user_id = ot.user_id
                      WHERE ot.order_id = ${Number(dataObj.order_id)}
                      LIMIT 1`,
                    next
                );
                if (ownerRows && ownerRows.length) {
                    const resolvedOwner = ownerRows[0].resolved_owner;
                    const actorId = Number(req.user?._id);
                    if (resolvedOwner === null || Number(resolvedOwner) !== actorId) {
                        // 403, not CustomErrorHandler.unAuthorise() (401) — a 401 makes the
                        // frontend clear localStorage and redirect to /login, logging the
                        // blocked RM out. The established P4 convention for an ownership
                        // refusal that should not do that is a plain 403 (BACKEND-NOTES §17:
                        // refund guards, dashboards, etc. all use this, since
                        // CustomErrorHandler has no 403 static of its own).
                        return next(new CustomErrorHandler(403,
                            "This order is not owned by the given employee"
                        ));
                    }
                }
            }

            /* ------------------ REFUND GUARD ------------------ */
            const refundRows = await getData(
                `SELECT refund_status FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`,
                next
            );
            if (refundRows && refundRows.length && refundRows[0].refund_status !== 'NONE') {
                return next(CustomErrorHandler.badRequest(
                    "Refund process is active or completed for this order. Payments cannot be changed."
                ));
            }

            /* Phase 10: KYC VERIFICATION REQUIRED FOR AM CONFIRMATION/COMPLETION
               - Block AM RECEVIED confirmation if KYC incomplete (BUY + SELL)
               - Block SELL AM Add Payment if KYC incomplete
               - RM payment entry has NO restriction (workflow unchanged)
               - NOT_RECEIVED payments allowed (no KYC requirement) */
            if (dataObj.status === 'RECEVIED' && dataObj.employee_type === 'AM') {
                // AM confirming payment - check KYC (BUY and SELL)
                const userQuery = `SELECT user_id FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`;
                const userRows = await getData(userQuery, next);
                const userId = userRows?.[0]?.user_id;

                if (userId) {
                    const kycData = await kycHelper.getKYCStatus(userId, next);
                    if (kycData && kycData.overallStatus !== 'VERIFIED') {
                        return next(CustomErrorHandler.badRequest(
                            'KYC_INCOMPLETE'
                        ));
                    }
                }
            } else if (dataObj.employee_type === 'AM' && dataObj.transaction_type === 'SELL' && dataObj.status === 'RECEVIED') {
                // SELL AM Add/Update Payment with RECEVIED status - check KYC
                // Covers both INSERT (!payment_id) and UPDATE (payment_id exists)
                const userQuery = `SELECT user_id FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`;
                const userRows = await getData(userQuery, next);
                const userId = userRows?.[0]?.user_id;

                if (userId) {
                    const kycData = await kycHelper.getKYCStatus(userId, next);
                    if (kycData && kycData.overallStatus !== 'VERIFIED') {
                        return next(CustomErrorHandler.badRequest(
                            'KYC_INCOMPLETE'
                        ));
                    }
                }
            }

            /* ------------------ NOT_RECEIVED GUARDS (BUY + AM only) ------------------ */
            let previousAmStatus = null;
            if (dataObj.payment_id) {
                const prevRows = await getData(
                    `SELECT pt.order_id, pt.am_status, ot.transaction_type,
                            (SELECT MAX(x.payment_id) FROM payment_transactions x WHERE x.order_id = pt.order_id) AS latest_payment_id
                       FROM payment_transactions pt
                       LEFT JOIN order_transactions ot ON ot.order_id = pt.order_id
                      WHERE pt.payment_id = ${Number(dataObj.payment_id)} LIMIT 1`,
                    next
                );
                previousAmStatus = prevRows && prevRows.length ? prevRows[0].am_status : null;

                /* AM edit of a BUY payment: PENDING always, RECEVIED only the latest entry, NOT_RECEIVED never.
                   BUY is read from the stored row, not from the request. */
                const prev = prevRows?.[0];
                if (dataObj.employee_type === 'AM' && prev?.transaction_type === 'BUY') {
                    if (prev.order_id !== Number(dataObj.order_id)) {
                        return next(CustomErrorHandler.badRequest("Payment does not belong to this order"));
                    }
                    if (prev.am_status === 'NOT_RECEIVED') {
                        return next(new CustomErrorHandler(409, "A NOT_RECEIVED payment cannot be edited."));
                    }
                    if (prev.am_status === 'RECEVIED' && Number(prev.latest_payment_id) !== Number(dataObj.payment_id)) {
                        return next(new CustomErrorHandler(409, "Only the latest received payment of this order can be edited."));
                    }
                }

                if (
                    (dataObj.status === 'NOT_RECEIVED' || previousAmStatus === 'NOT_RECEIVED') &&
                    prevRows[0].order_id !== Number(dataObj.order_id)
                ) {
                    return next(CustomErrorHandler.badRequest("Payment does not belong to this order"));
                }
            }
            if (dataObj.status === 'NOT_RECEIVED') {
                if (dataObj.employee_type !== 'AM' || dataObj.transaction_type !== 'BUY') {
                    return next(CustomErrorHandler.badRequest("NOT_RECEIVED is allowed only for AM on BUY orders"));
                }
                // role comes from the token user, never from the request body
                const actor = await refundHelper.getActor(req.user?._id, next);
                if (!actor || actor.user_type !== 'AM') {
                    return next(new CustomErrorHandler(403, "Only the Account Manager can mark a payment as NOT_RECEIVED"));
                }
                if (!dataObj.payment_id || previousAmStatus === null) {
                    return next(CustomErrorHandler.badRequest("Payment entry not found"));
                }
                const ordRows = await getData(
                    `SELECT transaction_type, st_status FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`,
                    next
                );
                if (!ordRows || !ordRows.length || ordRows[0].transaction_type !== 'BUY') {
                    return next(CustomErrorHandler.badRequest("NOT_RECEIVED is allowed only on BUY orders"));
                }
                if (ordRows[0].st_status === 'COMPLETED') {
                    return next(CustomErrorHandler.badRequest("Share transfer is completed. Payment status cannot be changed."));
                }
            }
            // a payment that was NOT_RECEIVED has its status/remark touched (see below)
            const wasNotReceived = previousAmStatus === 'NOT_RECEIVED';

            /* ------------------ FETCH ORDER TOTAL ------------------ */
            const orderAmountQuery = `
            SELECT COALESCE(SUM(price_per_share * quantity), 0) AS order_amount
            FROM order_transactions
            WHERE order_id = ${dataObj.order_id}
        `;
            const orderAmountResult = await getData(orderAmountQuery, next);
            const orderAmount = orderAmountResult?.[0]?.order_amount || 0;
            if (!orderAmount) {
                return next(CustomErrorHandler.badRequest("Invalid order"));
            }

            /* ------------------ PAID AMOUNT ------------------ */
            let paidAmountQuery = `
            SELECT COALESCE(SUM(amount), 0) AS paid_amount
            FROM payment_transactions
            WHERE order_id = ${dataObj.order_id}
              AND (rm_status = 'RECEVIED' OR am_status = 'RECEVIED')
              AND IFNULL(am_status, '') <> 'NOT_RECEIVED'
        `;
            if (dataObj.payment_id) {
                paidAmountQuery += ` AND payment_id <> ${dataObj.payment_id}`;
            }

            const paidAmountResult = await getData(paidAmountQuery, next);
            const paidAmount = paidAmountResult?.[0]?.paid_amount || 0;
            const remainingAmount = orderAmount - paidAmount;

            /* BLOCK OVERPAYMENT FOR INSERT */
            // if (!dataObj.payment_id && dataObj.amount && dataObj.amount > remainingAmount) {
            //     return next(CustomErrorHandler.badRequest(
            //         `Payment exceeds remaining amount. Remaining: ${remainingAmount}`
            //     ));
            // }

            /* ------------------ PREPARE FINAL OBJECT ------------------ */
            let finalObj = {};
            const isInsert = !dataObj.payment_id;

            /* ============================
               BUY + RM  (Insert / Update)
            ============================ */
            if (dataObj.employee_type === "RM") {
                finalObj = {
                    order_id: dataObj.order_id,
                    bank_id: dataObj.bank_id,
                    amount: dataObj.amount,
                    payment_type: dataObj.payment_type,
                    remark: dataObj.remark,
                    user_Datetime: dataObj.user_Datetime,
                    rm_Datetime: dataObj.rm_Datetime,
                    rm_status: dataObj.status,
                    transaction_doc: dataObj.transaction_doc || null
                };
                // RM re-submits a payment the AM marked NOT_RECEIVED: it goes back to the AM as PENDING.
                // The previous AM remark stays on the row and every change is kept in payment_status_log.
                if (wasNotReceived) {
                    finalObj.am_status = 'PENDING';
                    finalObj.last_action_by = req.user?._id;
                }
            }

            /* ============================
               BUY + AM (Only Update)
            ============================ */
            if (dataObj.employee_type === "AM" && dataObj.transaction_type === "BUY") {
                finalObj = {
                    am_status: dataObj.status,
                    am_Datetime: dataObj.am_Datetime,
                    transaction_ref: dataObj.transaction_ref || null
                };
                if (dataObj.status === 'NOT_RECEIVED') {
                    finalObj.am_remark = String(dataObj.am_remark).trim();
                    finalObj.last_action_by = req.user?._id;
                } else if (wasNotReceived) {
                    // AM changed the status again: the old reason is cleared on the row (kept in the log)
                    finalObj.am_remark = null;
                    finalObj.last_action_by = req.user?._id;
                }
            }

            /* ============================
               SELL + AM (Insert / Update)
            ============================ */
            if (dataObj.employee_type === "AM" && dataObj.transaction_type === "SELL") {
                finalObj = {
                    order_id: dataObj.order_id,
                    bank_id: dataObj.bank_id,
                    amount: dataObj.amount,
                    payment_type: dataObj.payment_type,
                    remark: dataObj.remark,
                    am_status: dataObj.status,
                    am_Datetime: dataObj.am_Datetime,
                    transaction_ref: dataObj.transaction_ref || null,
                    transaction_doc: dataObj.transaction_doc || null
                };
            }

            /* Remaining Amount Logic */
            if (dataObj.amount) {
                finalObj.remaining_amount = remainingAmount - dataObj.amount;
            }

            if (!dataObj.transaction_doc) {
                delete finalObj.transaction_doc;
            }
            /* ------------------ INSERT / UPDATE QUERY ------------------ */
            let query = "";
            if (isInsert) {
                finalObj.created_at = new Date();
                query = `INSERT INTO payment_transactions SET ?`;
            } else {
                finalObj.updated_on = new Date();
                query = `UPDATE payment_transactions SET ? WHERE payment_id = ${dataObj.payment_id}`;
            }

            // Duplicate-key backstop for a true race (two simultaneous submissions
            // of the same transaction_ref both passing the SELECT-based check
            // above before either INSERT/UPDATE commits): migration 018's unique
            // index on transaction_ref_norm rejects the second write at the
            // database with MySQL error 1062, translated here to the same
            // user-facing message the pre-check already returns. Any other DB
            // error is forwarded unchanged, exactly as before this change.
            let dupKeyHit = false;
            const result = await insertData(query, finalObj, (err) => {
                if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
                    dupKeyHit = true;
                    return next(new CustomErrorHandler(409,
                        "This Transaction ID already exists. Please enter a unique Transaction ID."
                    ));
                }
                return next(err);
            });
            if (dupKeyHit || !result) return;

            if (isInsert) {
                finalObj.payment_id = result.insertId;
            } else {
                finalObj.payment_id = dataObj.payment_id;
            }

            /* Re-derive the stored remaining_amount of this order's payment rows, ignoring NOT_RECEIVED
               entries, so the list "Balance" is never based on money the AM did not receive.
               Runs only when a NOT_RECEIVED status is set or leaves a row (no effect on other orders/SELL). */
            if (dataObj.status === 'NOT_RECEIVED' || wasNotReceived) {
                await getData(
                    `UPDATE payment_transactions pt
                     JOIN (
                        SELECT x.payment_id,
                               ${Number(orderAmount)} - SUM(x.eff) OVER (ORDER BY x.payment_id) AS rem
                        FROM (
                            SELECT payment_id,
                                   IF((rm_status = 'RECEVIED' OR am_status = 'RECEVIED')
                                      AND IFNULL(am_status, '') <> 'NOT_RECEIVED', amount, 0) AS eff
                            FROM payment_transactions
                            WHERE order_id = ${Number(dataObj.order_id)}
                        ) x
                     ) c ON c.payment_id = pt.payment_id
                     SET pt.remaining_amount = c.rem
                     WHERE pt.order_id = ${Number(dataObj.order_id)}`,
                    next
                );
            }

            /* ------------------ RESPONSE ------------------ */
            return res.json({
                success: true,
                message: isInsert ? "Payment added successfully" : "Payment updated successfully",
                data: finalObj
            });

        } catch (error) {
            next(error);
        }
    },

    async getOverview(req, res, next) {
        try {
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().required(),
            });
            console.log(req.query);
            const { error, value } = holdingSchema.validate(req.query ?? {});
            if (error) return next(error);

            const query = `
            SELECT 
                sub.Category,
                SUM(sub.investment_amount)  AS invested_amount,
                SUM(sub.market_value)       AS market_value,
                SUM(sub.overall_PL)         AS overall_PL,
                CAST(
                    (SUM(sub.overall_PL) / NULLIF(SUM(sub.investment_amount), 0) * 100)
                AS DECIMAL(10,2))           AS overall_PL_percentage,
                SUM(sub.daily_PL)           AS todays_PL,
                CAST(
                    (SUM(sub.daily_PL) / NULLIF(SUM(sub.market_value - sub.daily_PL), 0) * 100)
                AS DECIMAL(10,2))           AS daily_PL_percentage

            FROM (
                SELECT 
                    CASE 
                        WHEN st.stock_type = 'ANGEL INVESTING' THEN 'ANGEL INVESTING' 
                        ELSE 'UNLISTED' 
                    END AS Category,
                    ot.stock_details_id,
                    ot.broker_id,

                    /* INVESTMENT AMOUNT — avg_price * net_qty (same as getUserHoldings) */
                    (
                        (SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0))
                        *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                                WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)
                    ) AS investment_amount,

                    /* MARKET VALUE */
                    (
                        MAX(sp.today_prices) *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                                WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)
                    ) AS market_value,

                    /* OVERALL PL */
                    (
                        (MAX(sp.today_prices) *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                                WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END))
                        -
                        ((SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                        NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0))
                        *
                        SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                                WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END))
                    ) AS overall_PL,

                    /* DAILY PL */
                    SUM(
                        (sp.today_prices - sp.prev_price) *
                        CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                            WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END
                    ) AS daily_PL

                FROM ${DB_NAME}.order_transactions ot
                JOIN ${DB_NAME}.stock_details st ON ot.stock_details_id = st.stock_details_id
                JOIN ${DB_NAME}.stock_price sp   ON sp.stock_details_id = st.stock_details_id
                JOIN (
                    SELECT stock_details_id, MAX(stock_price_id) AS latest_id 
                    FROM ${DB_NAME}.stock_price 
                    GROUP BY stock_details_id
                ) latest ON latest.latest_id = sp.stock_price_id

                WHERE ot.user_id = ${value.user_id}
                AND ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
                AND ot.position_group = (
                    SELECT MAX(position_group) FROM ${DB_NAME}.order_transactions 
                    WHERE user_id = ot.user_id 
                        AND stock_details_id = ot.stock_details_id 
                        AND broker_id = ot.broker_id
                )

                -- ✅ Same GROUP BY granularity as getUserHoldings
                GROUP BY ot.stock_details_id, ot.user_id, ot.broker_id, ot.position_group,
                        CASE WHEN st.stock_type = 'ANGEL INVESTING' THEN 'ANGEL INVESTING' ELSE 'UNLISTED' END

                HAVING SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity
                                WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) > 0

            ) AS sub
            GROUP BY sub.Category;`;
            const data = await getData(query, next);

            return res.json({
                message: 'success',
                records: data.length,
                data: data
            });

        } catch (err) {
            next(err);
        }
    },
    async getUnlistedAdvisorOverview(req, res, next) {
        try {
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().required(),
            });

            const { error, value } = holdingSchema.validate(req.query ?? {});
            if (error) return next(error);

            const query = `
                SELECT 
                    sub.advisor_name,
                    SUM(sub.investment_amount)   AS invested_amount,
                    SUM(sub.market_value)        AS market_value,
                    SUM(sub.overall_PL)          AS overall_PL,
                    CAST(
                        (SUM(sub.overall_PL) / NULLIF(SUM(sub.investment_amount), 0) * 100)
                    AS DECIMAL(10,2))            AS overall_PL_percentage,
                    SUM(sub.daily_PL)            AS todays_PL,
                    CAST(
                        (SUM(sub.daily_PL) / NULLIF(SUM(sub.market_value - sub.daily_PL), 0) * 100)
                    AS DECIMAL(10,2))            AS daily_PL_percentage

                FROM (
                    SELECT 
                        ad.advisor_name,
                        ot.stock_details_id,
                        bro.broker_id,

                        /* INVESTMENT AMOUNT — same formula as getUserHoldings */
                        (
                            (SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                            NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0))
                            *
                            SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                    WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)
                        ) AS investment_amount,

                        /* MARKET VALUE */
                        (MAX(sp.today_prices) * SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                                        WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END)
                        ) AS market_value,

                        /* OVERALL PL */
                        (
                            (MAX(sp.today_prices) * SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                                            WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END))
                            -
                            ((SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.price_per_share * ot.quantity ELSE 0 END) /
                            NULLIF(SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity ELSE 0 END), 0))
                            * SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                        WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END))
                        ) AS overall_PL,

                        /* DAILY PL */
                        SUM((sp.today_prices - sp.prev_price) * CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                                                    WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END
                        ) AS daily_PL

                    FROM ${DB_NAME}.order_transactions ot
                    JOIN ${DB_NAME}.advisor ad       ON ad.advisor_id = ot.advisor_id
                    JOIN ${DB_NAME}.broker bro       ON bro.broker_id = ot.broker_id
                    JOIN ${DB_NAME}.stock_details st ON ot.stock_details_id = st.stock_details_id
                    JOIN ${DB_NAME}.stock_price sp   ON sp.stock_details_id = st.stock_details_id
                    JOIN (
                        SELECT stock_details_id, MAX(stock_price_id) AS latest_id 
                        FROM ${DB_NAME}.stock_price 
                        GROUP BY stock_details_id
                    ) latest ON latest.latest_id = sp.stock_price_id

                    WHERE ot.user_id = ${value.user_id}
                    AND st.stock_type != 'ANGEL INVESTING'
                    AND ot.rm_status = 'COMPLETED' AND ot.am_status = 'COMPLETED' AND ot.st_status = 'COMPLETED'
                    AND ot.position_group = (
                        SELECT MAX(position_group) FROM ${DB_NAME}.order_transactions 
                        WHERE user_id = ot.user_id 
                            AND stock_details_id = ot.stock_details_id 
                            AND broker_id = ot.broker_id
                    )

                    -- ✅ Matches holdings GROUP BY exactly (includes broker)
                    GROUP BY ot.stock_details_id, ot.user_id, ot.position_group, 
                            ot.advisor_id, ad.advisor_name, bro.broker_id

                    HAVING SUM(CASE WHEN UPPER(ot.transaction_type) = 'BUY' THEN ot.quantity 
                                    WHEN UPPER(ot.transaction_type) = 'SELL' THEN -ot.quantity ELSE 0 END) > 0

                ) AS sub
                GROUP BY sub.advisor_name
                ORDER BY sub.advisor_name DESC;`;
            const data = await getData(query, next);

            return res.json({
                message: 'success',
                records: data.length,
                data: data
            });

        } catch (err) {
            next(err);
        }
    },
    async getUnlistedCount(req, res, next) {
        try {
            /* ------------------ Order Details Query ------------------ */
            const query = `SELECT ad.advisor_id, ad.advisor_name, CASE WHEN st.stock_type = 'ANGEL INVESTING' THEN 'ANGEL INVESTING' ELSE 'UNLISTED' END AS Category, SUM(ot.price_per_share * ot.quantity) AS invested_amount, SUM(sp.today_prices * ot.quantity) AS market_value, SUM((sp.today_prices * ot.quantity) - (ot.price_per_share * ot.quantity)) AS overall_PL, SUM((sp.today_prices - sp.prev_price) * ot.quantity) AS todays_PL FROM order_transactions ot JOIN advisor ad ON ad.advisor_id = ot.advisor_id JOIN stock_details st ON ot.stock_details_id = st.stock_details_id JOIN stock_price sp ON sp.stock_details_id = st.stock_details_id JOIN (SELECT stock_details_id, MAX(stock_price_id) AS latest_id FROM stock_price GROUP BY stock_details_id) latest ON latest.latest_id = sp.stock_price_id WHERE ad.advisor_id IN (1, 2) GROUP BY ad.advisor_id, ad.advisor_name, CASE WHEN st.stock_type = 'ANGEL INVESTING' THEN 'ANGEL INVESTING' ELSE 'UNLISTED' END ORDER BY ad.advisor_id;`;

            const data = await getData(query, next);
            return res.json({
                message: 'success',
                records: 1,
                data: data
            });

        } catch (err) {
            next(err);
        }
    },

    async getOrderStatement(req, res, next) {
        try {

            let query = `
                SELECT 
                    ot.order_id,
                    ot.share_Debit_Invoice AS invoice_no,
                    ot.order_type,
                    ot.transaction_type,
                    st.company_name AS stock,
                    st.isin_no,
                    ot.quantity AS qty,
                    ot.broker_id,
                    ot.st_datetime,
                    ot.price_per_share AS share_price,
                    CASE
                        WHEN ot.transaction_type = 'SELL' THEN
                            CASE
                                WHEN ot.markAsSold = 1 THEN 'Mark As Sold'
                                ELSE 'Thangiv'
                            END
                        ELSE NULL
                    END AS selling_type,
                    (ot.price_per_share * ot.quantity) AS total,
                    ot.created_at,
                    DATE_FORMAT(
                        CONVERT_TZ(ot.created_at, '+00:00', '+05:30'),
                        '%d-%m-%Y %h:%i %p'
                    ) AS date,
                    ot.st_datetime,
                    ot.am_datetime
                FROM order_transactions ot
                JOIN stock_details st 
                    ON ot.stock_details_id = st.stock_details_id
                WHERE 1
            `;

            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation ------------------ */
            const holdingSchema = Joi.object({
                user_id: Joi.number().integer().required(),
                transaction_type: Joi.string().valid('BUY', 'SELL').optional(),
                sort_order: Joi.string().valid('ASC', 'DESC').default('DESC').optional(),
                search: Joi.string().optional(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error, value } = holdingSchema.validate(req.query ?? {});
            if (error) return next(error);

            /* ------------------ Filters ------------------ */

            cond += ` AND ot.user_id = ${value.user_id}`;

            cond += `
                AND ot.rm_status = 'COMPLETED'
                AND ot.am_status = 'COMPLETED'
                AND ot.st_status = 'COMPLETED'
                AND ot.share_Debit_Invoice IS NOT NULL
            `;

            if (value.transaction_type) {
                cond += ` AND ot.transaction_type = '${value.transaction_type}'`;
            }

            if (value.search) {
                cond += `
                    AND (
                        st.company_name LIKE '%${value.search}%'
                        OR ${stockClass('st')} LIKE '%${value.search}%'
                        OR ot.order_id LIKE '%${value.search}%'
                    )
                `;
            }


            query += cond;

            /* ------------------ Sorting ------------------ */
            query += ` ORDER BY ot.created_at ${value.sort_order}`;

            /* ------------------ Pagination ------------------ */
            if (value.pagination) {
                page = await paginationQuery(
                    query,
                    next,
                    value.current_page,
                    value.per_page_records
                );
            }

            query += page.pageQuery;

            /* ------------------ Fetch Data ------------------ */
            const data = await getData(query, next);

            // Final Invoice data (saved Thangiv allocation + customer demat snapshot), batched and
            // limited to the owning customer or staff (helper/invoiceDataHelper.js).
            const statementActor = req.user ? await ownership.getActor(req.user._id, next) : null;
            await invoiceData.attachInvoiceData(data, statementActor, value.user_id, next);

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? data.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: data.length,
                data
            });

        } catch (err) {
            next(err);
        }
    },
    async getPayment(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const paymentSchema = Joi.object({
                user_id: Joi.number().integer().optional(),
                order_id: Joi.string().optional(),
                transaction_type: Joi.string().valid("BUY", "SELL").optional(),
                order_type: Joi.string().optional(),
                searchUser: Joi.string().optional(),

                company_name: Joi.string().optional(),
                am_status: Joi.string().valid("PENDING", "RECEVIED", "NOT_RECEIVED").optional(),
                // AM Order Status (Buy Order Transactions only): filters on the order's own am_status stage,
                // separate from pt.am_status above.
                order_am_status: Joi.string().valid("PENDING", "COMPLETED").optional(),
                payment_type: Joi.string().valid("FULL", "PARTIAL").optional(),
                from_date: Joi.string().optional(),
                to_date: Joi.string().optional(),

                employee_type: Joi.string()
                    .valid("RM", "AM", "ST", "PARTNER")
                    .optional(),

                employee_id: Joi.when("employee_type", {
                    is: Joi.string().valid("RM", "PARTNER").required(),
                    then: Joi.number().integer().required(),
                    otherwise: Joi.number().integer().optional()
                }),
                partner_id: Joi.number().integer().optional(),

                pagination: Joi.boolean().optional(),
                current_page: Joi.number().integer().optional(),
                per_page_records: Joi.number().integer().optional(),
            });

            const { error, value } = paymentSchema.validate(req.query ?? {});
            if (error) return next(error);

            /* ------------------ Base Query ------------------ */
            let query = `
            SELECT 
                pt.payment_id,
                pt.payment_custom_id,
                pt.order_id,
                
                /* Order Info */
                ot.user_id,
                ot.order_type,
                ot.transaction_type,
                ot.order_custom_id,
                ot.quantity,
                ot.bank_id,
                ot.st_status,
                ot.user_quantity,
                ot.created_at,
                ot.rm_datetime AS rm_datetimeOrder,
                ot.st_datetime,
                ot.share_Debit_Datetime,
                (ot.price_per_share * ot.quantity) AS deal_value,
                ot.price_per_share AS stock_price,
                ot.quantity AS quantity,
                st.company_name,

                /* User Info */
                u.user_custum_id,
                u.phone_number AS client_phone,
                CONCAT(
                    u.first_name, ' ',
                    IFNULL(u.middle_name, ''),
                    IF(u.middle_name IS NOT NULL AND u.middle_name != '', ' ', ''),
                    u.last_name
                ) AS client_name,

                CONCAT(
                    rm_user.first_name, ' ',
                    IFNULL(rm_user.middle_name, ''),
                    IF(rm_user.middle_name IS NOT NULL AND rm_user.middle_name != '', ' ', ''),
                    rm_user.last_name
                ) AS rm_name,
                
                /* Partner Info */
                partner_user.user_id AS partner_id,
                partner_user.user_custum_id AS partner_userID,
                partner_user.phone_number AS partner_phone,
                CONCAT(
                    partner_user.first_name, ' ',
                    IFNULL(partner_user.middle_name, ''),
                    IF(partner_user.middle_name IS NOT NULL AND partner_user.middle_name != '', ' ', ''),
                    partner_user.last_name
                ) AS partner_name,

                /* Payment Info */
                pt.rm_Datetime AS payment_date,
                pt.am_Datetime AS am_date,
                b.bank_id,
                b.bank_name,
                pt.amount,
                pt.remaining_amount,
                pt.payment_type,
                pt.transaction_ref,
                pt.transaction_doc,
                pt.remark,
                pt.rm_status,
                pt.am_status,
                pt.user_Datetime,
                pt.rm_Datetime,
                pt.am_Datetime

            FROM payment_transactions pt
            JOIN order_transactions ot 
                ON ot.order_id = pt.order_id
            LEFT JOIN users u
                ON u.user_id = ot.user_id
            LEFT JOIN users rm_user
                /* P4: owner-based display, falls back to assign_to for legacy rows. */
                ON rm_user.user_id = COALESCE(ot.owner_rm_id, u.assign_to)
            LEFT JOIN users partner_user
                ON partner_user.user_id = ot.addedPartnerID
            LEFT JOIN user_bank_details b
                ON b.bank_id = pt.bank_id
            LEFT JOIN stock_details st
                ON st.stock_details_id = ot.stock_details_id
            WHERE 1 = 1
            AND ot.rm_status NOT IN ('CANCEL', 'REJECTED')
            AND ot.cancellation_status <> 'COMPLETED'
            /* BUY orders in an active or finished refund (refund_status not NONE) hide their payment rows;
               a rejected request returns refund_status to NONE and the rows reappear. SELL is never filtered. */
            AND (ot.transaction_type <> 'BUY' OR ot.refund_status = 'NONE')
        `;

            /* ------------------ Filters ------------------ */
            let cond = "";

            if (value.user_id) {
                cond += ` AND ot.user_id = ${value.user_id}`;
            }

            if (value.order_id) {
                cond += ` AND ot.order_custom_id LIKE '%${value.order_id}%'`;
            }

            if (value.transaction_type) {
                cond += ` AND ot.transaction_type = '${value.transaction_type}'`;
            }

            if (value.order_type) {
                cond += ` AND ot.order_type = '${value.order_type}'`;
            }

            if (value.company_name) {
                cond += ` AND (st.company_name LIKE '%${value.company_name}%' OR ${stockClass('st')} LIKE '%${value.company_name}%')`;
            }
            if (value.partner_id) {
                cond += ` AND ot.addedPartnerID = ${value.partner_id}`;
            }

            if (value.searchUser) {
                cond += `
                    AND CONCAT(
                        IFNULL(u.first_name, ''),
                        ' ',
                        IFNULL(u.middle_name, ''),
                        ' ',
                        IFNULL(u.last_name, '')
                    ) LIKE '%${value.searchUser}%'
                `;
            }

            if (value.employee_id && value.employee_type === "RM") {
                // P4: owner-based.
                cond += ` AND COALESCE(ot.owner_rm_id, u.assign_to) = ${value.employee_id}`;
            }

            if (value.am_status === 'PENDING' && value.transaction_type === 'BUY') {
                // Buy Order Transactions only: Pending now also covers payments already
                // RECEVIED where the order's own AM stage is still PENDING. SELL, and every
                // other Transaction Status value (Received, Not Received, All), are unchanged.
                cond += ` AND (pt.am_status = 'PENDING' OR (pt.am_status = 'RECEVIED' AND ot.am_status = 'PENDING'))`;
            } else if (value.am_status) {
                cond += ` AND pt.am_status = '${value.am_status}'`;
            }

            if (value.order_am_status && value.transaction_type === 'BUY') {
                // New AM Order Status filter (Buy Order Transactions only): filters on the
                // order's own am_status, independent of the Transaction Status filter above.
                cond += ` AND ot.am_status = '${value.order_am_status}'`;
            }

            if (value.payment_type) {
                cond += ` AND pt.payment_type = '${value.payment_type}'`;
            }

            // if (value.employee_id && value.employee_type === "PARTNER") {
            //     cond += ` AND ot.addedPartnerID = ${value.employee_id}`;
            // }

            if (value.from_date) {
                cond += ` AND DATE(pt.rm_Datetime) >= '${value.from_date}'`;
            }

            if (value.to_date) {
                cond += ` AND DATE(pt.rm_Datetime) <= '${value.to_date}'`;
            }
            query += cond;
            query += ` ORDER BY pt.payment_id DESC, pt.updated_on ASC `;
            // query += ` ORDER BY pt.payment_id ASC `;

            /* ------------------ PAGINATION ------------------ */
            let page = { pageQuery: "" };

            if (value.pagination) {
                page = await paginationQuery(
                    query,
                    next,
                    value.current_page,
                    value.per_page_records
                );
            }

            query += page.pageQuery;

            /* ------------------ Fetch Data ------------------ */
            const data = await getData(query, next);

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? data.length,
                number_of_pages: page.number_of_pages ?? 1,
                currentPage: page.currentPage ?? 1,
                records: data.length,
                data
            });

        } catch (err) {
            next(err);
        }
    },

    // Phase 9: Get KYC verification status and counts
    async getKYCStatus(req, res, next) {
        try {
            const { user_id } = req.query;

            const userSchema = Joi.object({
                user_id: Joi.number().integer().required()
            });

            const { error, value } = userSchema.validate({ user_id });
            if (error) {
                return res.status(422).json({ status: false, message: error.details[0].message });
            }

            // Phase 9: Access control - fetch role from DB (token only has _id)
            const actorId = req.user._id;
            const targetUser = value.user_id;
            const actorData = await refundHelper.getActor(actorId, next);
            if (!actorData) {
                return res.status(401).json({ status: false, message: 'Actor not found' });
            }
            const actorRole = actorData.user_type;

            if (actorRole !== 'AM' && actorRole !== 'ADMIN') {
                // For customer/RM/ST/others: check if target is own account or authorized via order
                if (actorId !== targetUser) {
                    if (actorRole === 'RM' || actorRole === 'ST') {
                        // RM/ST can see KYC for customers in orders they own or manage
                        const ownershipQuery = `
                            SELECT ot.user_id
                            FROM order_transactions ot
                            WHERE ot.user_id = ${targetUser}
                            AND (
                                ot.owner_rm_id = ${actorId}
                                OR (SELECT u.assign_to FROM users u WHERE u.user_id = ${targetUser}) = ${actorId}
                            )
                            LIMIT 1
                        `;
                        const isOwner = await getData(ownershipQuery, next);
                        if (!isOwner || isOwner.length === 0) {
                            return res.status(403).json({ status: false, message: 'Access denied' });
                        }
                    } else {
                        return res.status(403).json({ status: false, message: 'Access denied' });
                    }
                }
            }

            const kycData = await kycHelper.getKYCStatus(value.user_id, next);

            if (!kycData) {
                return res.status(500).json({ status: false, message: 'Failed to fetch KYC status' });
            }

            // Mask sensitive bank details for non-owner actors
            if (actorId !== targetUser && actorRole === 'RM') {
                kycData.banks = kycData.banks.map(b => ({
                    ...b,
                    account_no: '••••' + (b.account_no?.slice(-4) || ''),
                    statement: null,
                    doc_pass: null
                }));
            }

            return res.json({
                status: true,
                message: 'KYC status fetched',
                data: kycData
            });
        } catch (err) {
            next(err);
        }
    },

    // Phase 9: Check if KYC is locked due to active orders
    async isKYCLocked(req, res, next) {
        try {
            const { user_id } = req.query;

            const userSchema = Joi.object({
                user_id: Joi.number().integer().required()
            });

            const { error, value } = userSchema.validate({ user_id });
            if (error) {
                return res.status(422).json({ status: false, message: error.details[0].message });
            }

            // Phase 9: Access control - same as getKYCStatus (fetch role from DB)
            const actorId = req.user._id;
            const targetUser = value.user_id;
            const actorData = await refundHelper.getActor(actorId, next);
            if (!actorData) {
                return res.status(401).json({ status: false, message: 'Actor not found' });
            }
            const actorRole = actorData.user_type;

            if (actorRole !== 'AM' && actorRole !== 'ADMIN') {
                if (actorId !== targetUser) {
                    if (actorRole === 'RM' || actorRole === 'ST') {
                        const ownershipQuery = `
                            SELECT ot.user_id
                            FROM order_transactions ot
                            WHERE ot.user_id = ${targetUser}
                            AND (
                                ot.owner_rm_id = ${actorId}
                                OR (SELECT u.assign_to FROM users u WHERE u.user_id = ${targetUser}) = ${actorId}
                            )
                            LIMIT 1
                        `;
                        const isOwner = await getData(ownershipQuery, next);
                        if (!isOwner || isOwner.length === 0) {
                            return res.status(403).json({ status: false, message: 'Access denied' });
                        }
                    } else {
                        return res.status(403).json({ status: false, message: 'Access denied' });
                    }
                }
            }

            // Phase 9: Check if this specific bank_id is used by active orders
            // If bank_id is not provided or is 0, check all active orders (old logic); otherwise check specific bank
            let isLocked = false;
            if (value.bank_id) {
                const bankOrderQuery = `
                    SELECT COUNT(*) as count
                    FROM order_transactions
                    WHERE user_id = ${value.user_id}
                      AND bank_id = ${value.bank_id}
                      AND NOT (rm_status IN ('REJECTED', 'CANCEL')
                               AND am_status IN ('REJECTED', 'CANCEL')
                               AND st_status IN ('REJECTED', 'CANCEL'))
                      AND NOT (cancellation_status = 'COMPLETED')
                    LIMIT 1
                `;
                const bankOrderResult = await getData(bankOrderQuery, next);
                isLocked = bankOrderResult[0]?.count > 0;
            } else {
                // Fallback: check if ANY active order exists (when bank_id not provided)
                isLocked = await kycHelper.isKYCLocked(value.user_id, next);
            }

            return res.json({
                status: true,
                message: 'KYC lock status checked',
                data: { isLocked }
            });
        } catch (err) {
            next(err);
        }
    }
};

export default transactionController;