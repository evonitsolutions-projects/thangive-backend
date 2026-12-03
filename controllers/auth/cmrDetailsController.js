/**
 * Phase 8: CMR Details Controller
 * Provides CMR details for the eye icon modal on ST share transfer pages
 * Enforces authenticated customer/order-level access
 */

import Joi from 'joi';
import { getData } from '../../config/index.js';
import { CustomErrorHandler } from '../../service/index.js';
import ownership from '../../helper/ownership.js';
import cmrStatusCalculator from '../../helper/cmrStatusCalculator.js';

const cmrDetailsController = {
    /**
     * GET /cmrDetails?user_id=X&order_id=Y
     * Returns CMR details for the modal (overall status + all active CMRs)
     * Access: authenticated user (customer/RM/ST/AM/ADMIN)
     * Authorization: customer can view own CMRs, staff can view any
     */
    async getCMRDetails(req, res, next) {
        try {
            const schema = Joi.object({
                user_id: Joi.number().integer().required(),
                order_id: Joi.number().integer().required()
            });

            const { error, value } = schema.validate(req.query);
            if (error) return next(error);

            // Verify order exists and matches user
            const orderQuery = `
                SELECT order_id, user_id, transaction_type, rm_status, am_status, st_status
                FROM order_transactions
                WHERE order_id = ${value.order_id}
                  AND user_id = ${value.user_id}
                LIMIT 1
            `;
            const orderData = await getData(orderQuery, next);

            if (!orderData.length) {
                return next(CustomErrorHandler.notFound('Order not found'));
            }

            // Authorization: customer can view own, staff can view any
            const actor = await ownership.getActor(req.user?._id, next);
            const isOwnOrder = actor && Number(actor.user_id) === Number(value.user_id);
            const isStaff = actor && ['RM', 'AM', 'ST', 'ADMIN', 'SM'].includes(actor.user_type);

            if (!isOwnOrder && !isStaff) {
                return next(CustomErrorHandler.forbidden('Cannot view CMR details for this order'));
            }

            // Get CMR details
            const cmrDetails = await cmrStatusCalculator.getCMRDetails(value.user_id, next);

            // Also fetch customer info for the modal
            const customerQuery = `
                SELECT user_id, username, email, phone_number, first_name, last_name, address, city, state
                FROM users
                WHERE user_id = ${value.user_id}
                LIMIT 1
            `;
            const customerData = await getData(customerQuery, next);

            res.json({
                message: 'success',
                data: {
                    customer: customerData?.[0] || {},
                    cmr_details: cmrDetails
                }
            });

        } catch (err) {
            next(err);
        }
    }
};

export default cmrDetailsController;
