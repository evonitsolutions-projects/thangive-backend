import { normalizeUserNames, normalizeBank, normalizeCmr } from '../../helper/textCase.js';
import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler, JwtService } from "../../service/index.js";
import md5 from 'md5';
import paginationQuery from '../../helper/paginationQuery.js';
import commonFunction from '../../helper/commonFunction.js';
import ownership from '../../helper/ownership.js';
import leadUserAssignment from '../../helper/leadUserAssignment.js';
import withTransaction from '../../helper/withTransaction.js';
import verificationResetHelper from '../../helper/verificationReset.js';
import kycHelper from '../../helper/kycHelper.js';
import kycRecordRules from '../../helper/kycRecordRules.js';
import { holderRule, normalizeHolder } from '../../helper/bankHolderHelper.js';

// P3b: matches the same local-helper pattern already used in refundController.js
// (CustomErrorHandler has no 403 static of its own).
const forbidden = (message) => new CustomErrorHandler(403, message);

const userController = {
    // async addUpdateUserProfile(req, res, next) {
    //     try {
    //         // ------------------ Validation Schema ------------------
    //         const baseSchema = {
    //             user_type: Joi.valid('user', 'PARTNER', 'RM', 'ADMIN', 'AM', 'SM', 'ST').required(),
    //             user_id: Joi.number().integer().optional(),
    //             employee_id: Joi.string().allow(""),
    //             profile: Joi.string().allow(""),
    //             username: Joi.string(),
    //             first_name: Joi.string(),
    //             middle_name: Joi.string().allow(""),
    //             last_name: Joi.string(),
    //             email: Joi.string().email(),
    //             phone_number: Joi.string(),
    //             whatsapp_number: Joi.string().allow(""),
    //             company_number: Joi.string().allow(""),
    //             password: Joi.string().allow(""),
    //             residency_status: Joi.string().allow("")
    //         };

    //         const userSchema = Joi.object(baseSchema)
    //             .when(Joi.object({ user_type: Joi.valid('user') }).unknown(), {
    //                 // 👉 USER TYPE = user (your existing logic)
    //                 then: Joi.object()
    //                     .when(Joi.object({ user_id: Joi.exist() }).unknown(), {
    //                         then: Joi.object({
    //                             first_name: Joi.string().required(),
    //                             middle_name: Joi.string().optional(),
    //                             last_name: Joi.string().required(),
    //                             email: Joi.string().email().optional(),
    //                             phone_number: Joi.string().optional(),
    //                             whatsapp_number: Joi.string().optional(),
    //                             profile: Joi.string().optional(),
    //                             password: Joi.string().optional(),
    //                         }),
    //                         otherwise: Joi.object({
    //                             username: Joi.string().required(),
    //                             email: Joi.string().email().required(),
    //                             phone_number: Joi.string().required(),
    //                             password: Joi.string().required(),
    //                             user_type: Joi.string().required(),
    //                             residency_status: Joi.string().required(),
    //                         }),
    //                     }),
    //             })
    //             .when(Joi.object({ user_type: Joi.valid('PARTNER') }).unknown(), {
    //                 then: Joi.object()
    //                     .when(Joi.object({ user_id: Joi.exist() }).unknown(), {
    //                         then: Joi.object({
    //                             first_name: Joi.string().required(),
    //                             middle_name: Joi.string().optional(),
    //                             last_name: Joi.string().required(),
    //                             email: Joi.string().email().optional(),
    //                             phone_number: Joi.string().optional(),
    //                             whatsapp_number: Joi.string().optional(),
    //                             profile: Joi.string().optional(),
    //                             password: Joi.string().optional(),
    //                         }),
    //                         otherwise: Joi.object({
    //                             username: Joi.string().required(),
    //                             email: Joi.string().email().required(),
    //                             phone_number: Joi.string().required(),
    //                             password: Joi.string().required(),
    //                             user_type: Joi.string().required(),
    //                             residency_status: Joi.string().required(),
    //                         }),
    //                     }),
    //             })
    //             .when(Joi.object({ user_type: Joi.invalid('user', 'PARTNER') }).unknown(), {
    //                 // 👉 USER TYPE ≠ user (Admin / Staff / Employee etc.)
    //                 then: Joi.object({
    //                     first_name: Joi.string().required(),
    //                     middle_name: Joi.string().optional(),
    //                     last_name: Joi.string().required(),
    //                     email: Joi.string().email().required(),
    //                     whatsapp_number: Joi.string().optional(),
    //                     phone_number: Joi.string().required(),
    //                     company_number: Joi.string().optional(),
    //                     profile: Joi.string().optional(),
    //                     user_type: Joi.string().required(),
    //                     username: Joi.string().required(),
    //                     password: Joi.string().optional(),
    //                     employee_id: Joi.string().optional(),
    //                 })
    //             });



    //         var dataObj = { ...req.body };

    //         if (req.files?.profile?.length > 0) {
    //             const file = req.files.profile[0];
    //             dataObj.profile = `uploads/upload/${file.filename}`;
    //         }
    //         // ------------------ Validate ------------------
    //         const { error } = userSchema.validate(dataObj ?? {});
    //         if (error) {
    //             return next(error);
    //         }

    //         // if (!['user', 'PARTNER'].includes(dataObj.user_type)) {
    //         //     dataObj.user_custum_id = dataObj.employee_id;
    //         //     delete dataObj.employee_id;
    //         // }

    //         // ------------------ Duplicate Email / Phone Check ------------------
    //         let condition = "";
    //         if ((dataObj.user_id && ['user', 'PARTNER'].includes(dataObj.user_type)) || !['user', 'PARTNER'].includes(dataObj.user_type)) {
    //             if (dataObj?.password) {
    //                 dataObj.password = md5(dataObj?.password);
    //             }
    //             condition = ` AND user_id != '${dataObj.user_id}'`;
    //         } else {
    //             // const phone = String(dataObj?.phone_number || "").trim();
    //             // dataObj.password = md5(phone);
    //             dataObj.password = md5(dataObj.password);
    //         }

    //         const duplicateQuery = `
    //             SELECT email, phone_number, whatsapp_number, is_deleted
    //             FROM users
    //             WHERE user_type='${dataObj.user_type}'
    //             ${condition}
    //             AND (
    //                 email='${dataObj.email}'
    //                 OR phone_number='${dataObj.phone_number}'
    //                 OR whatsapp_number='${dataObj.phone_number}'
    //                 ${dataObj.whatsapp_number?.trim()
    //                 ? `
    //                             OR phone_number='${dataObj.whatsapp_number}'
    //                             OR whatsapp_number='${dataObj.whatsapp_number}'
    //                         `
    //                 : ""
    //             }
    //             )
    //         `;

    //         const duplicateData = await getData(duplicateQuery, next);
    //         if (duplicateData.length > 0 && duplicateData[0].is_deleted == '0') {
    //             const emailExists = duplicateData[0].email == dataObj.email;
    //             const phoneExists =
    //                 duplicateData[0].phone_number == dataObj.phone_number ||
    //                 duplicateData[0].whatsapp_number == dataObj.phone_number;

    //             const whatsappExists = dataObj.whatsapp_number?.trim()
    //                 ? (
    //                     duplicateData[0].phone_number == dataObj.whatsapp_number ||
    //                     duplicateData[0].whatsapp_number == dataObj.whatsapp_number
    //                 )
    //                 : false;
    //             if (emailExists && phoneExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email, phone number and WhatsApp number already exist"
    //                     )
    //                 );
    //             }
    //             if (emailExists && phoneExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email and phone number already exist"
    //                     )
    //                 );
    //             }
    //             if (emailExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email and WhatsApp number already exist"
    //                     )
    //                 );
    //             }
    //             if (phoneExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Phone number and WhatsApp number already exist"
    //                     )
    //                 );
    //             }
    //             if (emailExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email already exists"
    //                     )
    //                 );
    //             }
    //             if (phoneExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Phone number already exists"
    //                     )
    //                 );
    //             }
    //             if (whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "WhatsApp number already exists"
    //                     )
    //                 );
    //             }

    //         }

    //         // const checkQuery = `
    //         //     SELECT user_id, is_deleted
    //         //     FROM users 
    //         //     WHERE (email='${dataObj.email}' 
    //         //         OR phone_number='${dataObj.phone_number}') AND user_type = '${dataObj.user_type}'
    //         //     ${condition}
    //         // `;

    //         // const existsDuplicate = await getData(checkQuery, next);
    //         // if ((existsDuplicate.length > 0) && existsDuplicate[0].is_deleted == '0') {
    //         //     return next(
    //         //         CustomErrorHandler.alreadyExist(
    //         //             "Email or phone number already exists"
    //         //         )
    //         //     );
    //         // }

    //         const exists = await getData(`SELECT user_id, is_deleted
    //             FROM users 
    //             WHERE username = '${dataObj.username}'${condition}`, next);
    //         if ((exists.length > 0) && exists[0].is_deleted == '0') {
    //             return next(
    //                 CustomErrorHandler.alreadyExist(
    //                     `${dataObj.username} Username already exists`
    //                 )
    //             );
    //         }
    //         // Send OTP only when creating new USER (no user_id)
    //         if (['user', 'PARTNER'].includes(dataObj.user_type) && !dataObj.user_id) {
    //             const otp = await commonFunction.setOtp({ phoneNumber: dataObj.phone_number }, next);
    //             const message = `Dear User, ${otp} is your login OTP for account access. Do not share it with anyone. - THANGIV CONSULTANCY PRIVATE LIMITED`;
    //             await commonFunction.sendSMS(dataObj.phone_number, message);
    //         }

    //         // if (!['user', 'PARTNER'].includes(dataObj.user_type)) {
    //         //     dataObj["is_deleted"] = 0;
    //         // }
    //         if (['user', 'PARTNER'].includes(dataObj.user_type) && !dataObj.user_id) {
    //             dataObj.is_verified = 0;
    //         }
    //         if (!['user', 'PARTNER'].includes(dataObj.user_type)) {
    //             dataObj["is_deleted"] = 0;
    //             dataObj["is_verified"] = 1; // admin-created accounts don't need OTP
    //         }
    //         // ------------------ Insert / Update ------------------
    //         // let query = "";
    //         // if (dataObj.user_id || (exists[0]?.user_id && exists[0]?.is_deleted != '0')) {
    //         //     query = `UPDATE users SET ? WHERE user_id='${dataObj.user_id}'`;
    //         // } else {
    //         //     query = `INSERT INTO users SET ?`;
    //         // }
    //         let query = "";
    //         if (dataObj.user_id) {
    //             query = `UPDATE users SET ? WHERE user_id='${dataObj.user_id}'`;
    //         } else if (exists[0]?.user_id && exists[0]?.is_deleted != '0') {
    //             query = `UPDATE users SET ? WHERE user_id='${exists[0].user_id}'`;
    //         } else {
    //             query = `INSERT INTO users SET ?`;
    //         }

    //         const isUpdate = !!dataObj.user_id;
    //         const result = await insertData(query, dataObj, next);

    //         if (result.insertId) {
    //             dataObj.user_id = result.insertId;
    //         }
    //         delete dataObj.password;
    //         return res.json({
    //             success: true,
    //             message: isUpdate
    //                 ? `${dataObj.user_type === "user" ? "User" : dataObj.user_type} Information updated successfully`
    //                 : `${dataObj.user_type === "user" ? "User" : dataObj.user_type} registered successfully`,
    //             data: dataObj
    //         });

    //     } catch (error) {
    //         next(error);
    //     }
    // },

    async addUpdateUserProfile(req, res, next) {
        try {
            // ------------------ Validation Schema ------------------
            const baseSchema = {
                user_type: Joi.valid('user', 'PARTNER', 'RM', 'ADMIN', 'AM', 'SM', 'ST').required(),
                user_id: Joi.number().integer().optional(),
                employee_id: Joi.string().allow(""),
                profile: Joi.string().allow(""),
                username: Joi.string(),
                first_name: Joi.string(),
                middle_name: Joi.string().allow(""),
                last_name: Joi.string(),
                email: Joi.string().email(),
                phone_number: Joi.string(),
                whatsapp_number: Joi.string().allow(""),
                company_number: Joi.string().allow(""),
                password: Joi.string().allow(""),
                residency_status: Joi.string().allow(""),

                dateofBirth: Joi.string().allow(""),
                bloodGroup: Joi.string().allow(""),
                address: Joi.string().allow(""),
                tempAddress: Joi.string().allow("")
            };

            const userSchema = Joi.object(baseSchema)
                .when(Joi.object({ user_type: Joi.valid('user') }).unknown(), {
                    // 👉 USER TYPE = user (your existing logic)
                    then: Joi.object()
                        .when(Joi.object({ user_id: Joi.exist() }).unknown(), {
                            then: Joi.object({
                                first_name: Joi.string().required(),
                                middle_name: Joi.string().optional(),
                                last_name: Joi.string().required(),
                                email: Joi.string().email().optional(),
                                phone_number: Joi.string().optional(),
                                whatsapp_number: Joi.string().optional(),
                                profile: Joi.string().optional(),
                                password: Joi.string().optional(),
                            }),
                            otherwise: Joi.object({
                                username: Joi.string().required(),
                                email: Joi.string().email().required(),
                                phone_number: Joi.string().required(),
                                password: Joi.string().required(),
                                user_type: Joi.string().required(),
                                residency_status: Joi.string().required(),
                            }),
                        }),
                })
                .when(Joi.object({ user_type: Joi.valid('PARTNER') }).unknown(), {
                    then: Joi.object()
                        .when(Joi.object({ user_id: Joi.exist() }).unknown(), {
                            then: Joi.object({
                                first_name: Joi.string().required(),
                                middle_name: Joi.string().optional(),
                                last_name: Joi.string().required(),
                                email: Joi.string().email().optional(),
                                phone_number: Joi.string().optional(),
                                whatsapp_number: Joi.string().optional(),
                                profile: Joi.string().optional(),
                                password: Joi.string().optional(),
                            }),
                            otherwise: Joi.object({
                                username: Joi.string().required(),
                                email: Joi.string().email().required(),
                                phone_number: Joi.string().required(),
                                password: Joi.string().required(),
                                user_type: Joi.string().required(),
                                residency_status: Joi.string().required(),
                            }),
                        }),
                })
                .when(Joi.object({ user_type: Joi.invalid('user', 'PARTNER') }).unknown(), {
                    // 👉 USER TYPE ≠ user (Admin / Staff / Employee etc.)
                    then: Joi.object({
                        first_name: Joi.string().required(),
                        middle_name: Joi.string().optional(),
                        last_name: Joi.string().required(),
                        email: Joi.string().email().required(),
                        whatsapp_number: Joi.string().optional(),
                        phone_number: Joi.string().required(),
                        company_number: Joi.string().optional(),
                        profile: Joi.string().optional(),
                        user_type: Joi.string().required(),
                        username: Joi.string().required(),
                        password: Joi.string().optional(),
                        employee_id: Joi.string().optional(),

                        dateofBirth: Joi.string().allow("").optional(),
                        bloodGroup: Joi.string().allow("").optional(),
                        address: Joi.string().allow("").optional(),
                        tempAddress: Joi.string().allow("").optional()
                    })
                });

            var dataObj = { ...req.body };
            // Text case (2026-12-10): username first letter capital, names proper case. Saved values are normalised here too.
            normalizeUserNames(dataObj);

            if (req.files?.profile?.length > 0) {
                const file = req.files.profile[0];
                dataObj.profile = `uploads/upload/${file.filename}`;
            }

            // ------------------ Validate ------------------
            const { error } = userSchema.validate(dataObj ?? {});
            if (error) {
                return next(error);
            }

            // ------------------ Password hashing / condition setup ------------------
            let condition = "";
            if ((dataObj.user_id && ['user', 'PARTNER'].includes(dataObj.user_type)) || !['user', 'PARTNER'].includes(dataObj.user_type)) {
                if (dataObj?.password) {
                    dataObj.password = md5(dataObj?.password);
                }
                condition = ` AND user_id != '${dataObj.user_id}'`;
            } else {
                dataObj.password = md5(dataObj.password);
            }

            // ------------------ Duplicate Email / Phone Check ------------------
            // NOTE: only block if a VERIFIED (is_verified=1) and NOT-deleted row already exists.
            // Unverified rows (is_verified=0) are considered "pending" and are handled separately below.
            const duplicateQuery = `
            SELECT user_id, email, phone_number, whatsapp_number, is_deleted, is_verified
            FROM users
            WHERE user_type='${dataObj.user_type}'
            ${condition}
            AND (
                email='${dataObj.email}'
                OR phone_number='${dataObj.phone_number}'
                OR whatsapp_number='${dataObj.phone_number}'
                ${dataObj.whatsapp_number?.trim()
                    ? `
                            OR phone_number='${dataObj.whatsapp_number}'
                            OR whatsapp_number='${dataObj.whatsapp_number}'
                        `
                    : ""
                }
            )
        `;

            const duplicateData = await getData(duplicateQuery, next);

            // Only rows that are NOT deleted AND ARE verified count as a real duplicate block.
            const verifiedDuplicate = duplicateData.find(
                (row) => row.is_deleted == '0' && row.is_verified == 1
            );

            if (verifiedDuplicate) {
                const emailExists = verifiedDuplicate.email == dataObj.email;
                const phoneExists =
                    verifiedDuplicate.phone_number == dataObj.phone_number ||
                    verifiedDuplicate.whatsapp_number == dataObj.phone_number;

                const whatsappExists = dataObj.whatsapp_number?.trim()
                    ? (
                        verifiedDuplicate.phone_number == dataObj.whatsapp_number ||
                        verifiedDuplicate.whatsapp_number == dataObj.whatsapp_number
                    )
                    : false;

                if (emailExists && phoneExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email, phone number and WhatsApp number already exist"
                        )
                    );
                }
                if (emailExists && phoneExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email and phone number already exist"
                        )
                    );
                }
                if (emailExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email and WhatsApp number already exist"
                        )
                    );
                }
                if (phoneExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Phone number and WhatsApp number already exist"
                        )
                    );
                }
                if (emailExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email already exists"
                        )
                    );
                }
                if (phoneExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Phone number already exists"
                        )
                    );
                }
                if (whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "WhatsApp number already exists"
                        )
                    );
                }
            }

            // ------------------ Username Duplicate Check ------------------
            const exists = await getData(`SELECT user_id, is_deleted, is_verified
            FROM users 
            WHERE username = '${dataObj.username}'${condition}`, next);

            const verifiedUsernameDuplicate = exists.find(
                (row) => row.is_deleted == '0' && row.is_verified == 1
            );
            if (verifiedUsernameDuplicate) {
                return next(
                    CustomErrorHandler.alreadyExist(
                        `${dataObj.username} Username already exists`
                    )
                );
            }

            // ------------------ Find pending (unverified) row for this user/partner ------------------
            // If the same person tried to sign up before but never verified OTP,
            // we reuse that row instead of creating a brand-new duplicate row.
            let pendingUser = null;
            if (['user', 'PARTNER'].includes(dataObj.user_type) && !dataObj.user_id) {
                const pendingQuery = `
                SELECT user_id
                FROM users
                WHERE user_type='${dataObj.user_type}'
                AND is_verified = 0
                AND (
                    phone_number='${dataObj.phone_number}'
                    OR email='${dataObj.email}'
                    ${dataObj.username ? `OR username='${dataObj.username}'` : ""}
                )
                ORDER BY user_id DESC
                LIMIT 1
            `;
                const pendingRows = await getData(pendingQuery, next);
                pendingUser = pendingRows[0] || null;
            }

            // ------------------ Set verification / deletion flags ------------------
            if (['user', 'PARTNER'].includes(dataObj.user_type) && !dataObj.user_id) {
                // New signup (or re-signup attempt) -> always pending until OTP verified
                dataObj.is_verified = 0;
                dataObj.is_deleted = 0;
            }
            if (!['user', 'PARTNER'].includes(dataObj.user_type)) {
                // Admin-created accounts (RM/ADMIN/AM/SM/ST) skip OTP flow entirely
                dataObj.is_deleted = 0;
                dataObj.is_verified = 1;
            }

            // Send OTP only when creating new USER/PARTNER (no user_id)
            if (['user', 'PARTNER'].includes(dataObj.user_type) && !dataObj.user_id) {
                const otp = await commonFunction.setOtp({ phoneNumber: dataObj.phone_number }, next);
                const message = `Dear User, ${otp} is your login OTP for account access. Do not share it with anyone. - THANGIV CONSULTANCY PRIVATE LIMITED`;
                await commonFunction.sendSMS(dataObj.phone_number, message);
            }

            // ------------------ Insert / Update ------------------
            let query = "";
            if (dataObj.user_id) {
                // Explicit update via user_id
                query = `UPDATE users SET ? WHERE user_id='${dataObj.user_id}'`;
            } else if (pendingUser?.user_id) {
                // Re-signup before verifying OTP -> update same pending row, don't duplicate
                query = `UPDATE users SET ? WHERE user_id='${pendingUser.user_id}'`;
            } else if (exists[0]?.user_id && exists[0]?.is_deleted != '0') {
                query = `UPDATE users SET ? WHERE user_id='${exists[0].user_id}'`;
            } else {
                query = `INSERT INTO users SET ?`;
            }

            const isUpdate = !!dataObj.user_id || !!pendingUser?.user_id || (exists[0]?.user_id && exists[0]?.is_deleted != '0');
            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.user_id = result.insertId;
            } else if (pendingUser?.user_id) {
                dataObj.user_id = pendingUser.user_id;
            }

            delete dataObj.password;
            return res.json({
                success: true,
                message: isUpdate
                    ? `${dataObj.user_type === "user" ? "User" : dataObj.user_type} Information updated successfully`
                    : `${dataObj.user_type === "user" ? "User" : dataObj.user_type} registered successfully`,
                data: dataObj
            });

        } catch (error) {
            next(error);
        }
    },
    async rmCreateUpdateUser(req, res, next) {
        try {
            // ------------------ Validation Schema ------------------
            const schema = Joi.object({
                user_id: Joi.number().integer().optional(),  // 👈 optional for update
                username: Joi.string().required(),
                user_type: Joi.valid('user').required(),
                assign_to: Joi.number().integer().required(),
                created_id: Joi.number().integer().required(),
                // residency_status: Joi.string().required(),
                residency_status: Joi.string().when('user_id', {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required()
                }),
                first_name: Joi.string().required(),
                middle_name: Joi.string().allow("").optional(),
                last_name: Joi.string().required(),
                email: Joi.string().email().required(),
                whatsapp_number: Joi.string().allow("").optional(),
                phone_number: Joi.string().required(),
                profile: Joi.string().optional(),
                // Partner lead the new user comes from. The partner id is NEVER taken from the request.
                partener_order_id: Joi.number().integer().positive().optional(),
            });

            var dataObj = { ...req.body };
            // Text case (2026-12-10): username first letter capital, names proper case. Saved values are normalised here too.
            normalizeUserNames(dataObj);
            if (req.files?.profile?.length > 0) {
                const file = req.files.profile[0];
                dataObj.profile = `uploads/upload/${file.filename}`;
            }

            // ------------------ Validate ------------------
            const { error } = schema.validate(dataObj ?? {});
            if (error) return next(error);

            // partener_order_id is not a users column: take it out before any SET ? query
            const leadId = dataObj.partener_order_id ? Number(dataObj.partener_order_id) : null;
            delete dataObj.partener_order_id;

            /* P3a: for RM callers, assign_to and created_id MUST come from the JWT, not the body.
             * ADMIN / SM callers may continue to send explicit values (left as-is).
             * Any other role reaching this endpoint is unexpected — rejected. */
            const rmActor = await ownership.getActor(req.user?._id, next);
            if (!rmActor) {
                return next(CustomErrorHandler.unAuthorise ? CustomErrorHandler.unAuthorise('Unknown actor') : CustomErrorHandler.notFound('Unknown actor'));
            }
            if (rmActor.user_type === 'RM') {
                dataObj.assign_to = Number(rmActor.user_id);
                dataObj.created_id = Number(rmActor.user_id);
            } else if (rmActor.user_type !== 'ADMIN' && rmActor.user_type !== 'SM') {
                return next(CustomErrorHandler.badRequest(`rmCreateUpdateUser: role '${rmActor.user_type}' is not allowed to call this endpoint`));
            }
            // ADMIN / SM: body-supplied assign_to and created_id stand.

            const isUpdate = !!dataObj.user_id;  // 👈 true if user_id present
            const condition = isUpdate ? ` AND user_id != '${dataObj.user_id}'` : "";

            // ------------------ Partner lead (immediate Partner assignment) ------------------
            // Only for creating a NEW user. Partner id comes from the lead row, never from the body.
            if (leadId) {
                if (isUpdate) {
                    return next(CustomErrorHandler.badRequest('A partner lead can only be used when creating a new user'));
                }
                if (!(await leadUserAssignment.historyReasonSupported(next))) {
                    return next(new CustomErrorHandler(503, 'Partner lead user creation is not available: database migration 032 (or 013) has not been applied'));
                }
                // Early check (also gives the clear 404 / 403 / 400); repeated under a row lock inside the transaction.
                leadUserAssignment.checkLead(await leadUserAssignment.loadLead(leadId, next), rmActor, dataObj);
            }

            // ------------------ Duplicate Email / Phone / WhatsApp Check ------------------
            // Only a VERIFIED, non-deleted row counts as a real duplicate block —
            // consistent with addUpdateUserProfile. This also means an RM can
            // reactivate/take over a soft-deleted row, but not one that's still
            // sitting in someone else's unverified self-signup limbo... though
            // since RM-created users are verified instantly, that edge case is
            // narrow. See note below the code.
            const duplicateQuery = `
            SELECT user_id, email, phone_number, whatsapp_number, is_deleted, is_verified
            FROM users
            WHERE user_type='user'
            ${condition}
            AND (
                email='${dataObj.email}'
                OR phone_number='${dataObj.phone_number}'
                OR whatsapp_number='${dataObj.phone_number}'
                ${dataObj.whatsapp_number?.trim()
                    ? `
                            OR phone_number='${dataObj.whatsapp_number}'
                            OR whatsapp_number='${dataObj.whatsapp_number}'
                        `
                    : ""
                }
            )
        `;
            const duplicateData = await getData(duplicateQuery, next);

            const verifiedDuplicate = duplicateData.find(
                (row) => row.is_deleted == '0' && row.is_verified == 1
            );

            if (verifiedDuplicate) {
                const emailExists = verifiedDuplicate.email == dataObj.email;
                const phoneExists =
                    verifiedDuplicate.phone_number == dataObj.phone_number ||
                    verifiedDuplicate.whatsapp_number == dataObj.phone_number;
                const whatsappExists = dataObj.whatsapp_number?.trim()
                    ? (
                        verifiedDuplicate.phone_number == dataObj.whatsapp_number ||
                        verifiedDuplicate.whatsapp_number == dataObj.whatsapp_number
                    )
                    : false;

                if (emailExists && phoneExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email, phone number and WhatsApp number already exist"
                        )
                    );
                }
                if (emailExists && phoneExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email and phone number already exist"
                        )
                    );
                }
                if (emailExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email and WhatsApp number already exist"
                        )
                    );
                }
                if (phoneExists && whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Phone number and WhatsApp number already exist"
                        )
                    );
                }
                if (emailExists) {
                    return next(
                        CustomErrorHandler.alreadyExist("Email already exists")
                    );
                }
                if (phoneExists) {
                    return next(
                        CustomErrorHandler.alreadyExist("Phone number already exists")
                    );
                }
                if (whatsappExists) {
                    return next(
                        CustomErrorHandler.alreadyExist("WhatsApp number already exists")
                    );
                }
            }

            // ------------------ Duplicate Username Check ------------------
            const usernameCheck = await getData(
                `SELECT user_id, is_deleted, is_verified FROM users WHERE username = '${dataObj.username}' ${condition}`,
                next
            );
            const verifiedUsernameDuplicate = usernameCheck.find(
                (row) => row.is_deleted == '0' && row.is_verified == 1
            );
            if (verifiedUsernameDuplicate) {
                return next(CustomErrorHandler.alreadyExist(`${dataObj.username} Username already exists`));
            }

            // ------------------ Password (only on CREATE, no OTP needed) ------------------
            if (!isUpdate) {
                const phone = String(dataObj.phone_number).trim();
                dataObj.password = md5(phone);

                dataObj.is_deleted = 0;
                // RM-created users skip OTP entirely — verified immediately.
                dataObj.is_verified = 1;
            }

            // ------------------ Insert / Update ------------------
            let query;
            if (isUpdate) {
                // 👉 RM updating existing user
                query = `UPDATE users SET ? WHERE user_id='${dataObj.user_id}'`;
                delete dataObj.user_id; // remove from SET clause
            } else if (duplicateData.length > 0 && duplicateData[0].is_deleted != '0') {
                // 👉 Soft-deleted user → reactivate, mark verified
                query = `UPDATE users SET ? WHERE user_id='${duplicateData[0].user_id}'`;
                dataObj.user_id = duplicateData[0].user_id;
            } else {
                // 👉 Fresh insert
                query = `INSERT INTO users SET ?`;
            }

            let partnerAssignment = null;
            if (leadId && query === `INSERT INTO users SET ?`) {
                // New user from a partner lead: user + assign_partner + history in ONE transaction.
                const created = await leadUserAssignment.createUserFromLead({ leadId, actor: rmActor, userRow: dataObj });
                dataObj.user_id = created.userId;
                dataObj.assign_partner = created.partnerId;
                partnerAssignment = { status: 'ASSIGNED', partner_id: created.partnerId };
            } else {
                const result = await insertData(query, dataObj, next);
                if (result.insertId) {
                    dataObj.user_id = result.insertId;
                }
                // A reactivated (soft-deleted) user keeps whatever partner it had: never overwritten here.
                if (leadId) partnerAssignment = { status: 'SKIPPED_REACTIVATED_USER' };
            }

            delete dataObj.password;

            return res.json({
                success: true,
                message: isUpdate ? "User updated successfully" : "User registered successfully",
                data: dataObj,
                ...(partnerAssignment ? { partner_assignment: partnerAssignment } : {})
            });

        } catch (error) {
            next(error);
        }
    },
    // async rmCreateUpdateUser(req, res, next) {
    //     try {
    //         // ------------------ Validation Schema ------------------
    //         const schema = Joi.object({
    //             user_id: Joi.number().integer().optional(),  // 👈 optional for update
    //             username: Joi.string().required(),
    //             user_type: Joi.valid('user').required(),
    //             assign_to: Joi.number().integer().required(),
    //             created_id: Joi.number().integer().required(),
    //             residency_status: Joi.string().required(),
    //             first_name: Joi.string().required(),
    //             middle_name: Joi.string().allow("").optional(),
    //             last_name: Joi.string().required(),
    //             email: Joi.string().email().required(),
    //             whatsapp_number: Joi.string().allow("").optional(),
    //             phone_number: Joi.string().required(),
    //             profile: Joi.string().optional(),
    //         });

    //         var dataObj = { ...req.body };
    //         if (req.files?.profile?.length > 0) {
    //             const file = req.files.profile[0];
    //             dataObj.profile = `uploads/upload/${file.filename}`;
    //         }

    //         // ------------------ Validate ------------------
    //         const { error } = schema.validate(dataObj ?? {});
    //         if (error) return next(error);

    //         const isUpdate = !!dataObj.user_id;  // 👈 true if user_id present
    //         const condition = isUpdate ? ` AND user_id != '${dataObj.user_id}'` : "";

    //         // ------------------ Duplicate Email / Phone / WhatsApp Check ------------------
    //         const duplicateQuery = `
    //             SELECT user_id, email, phone_number, whatsapp_number, is_deleted
    //             FROM users
    //             WHERE user_type='user'
    //             ${condition}
    //             AND (
    //                 email='${dataObj.email}'
    //                 OR phone_number='${dataObj.phone_number}'
    //                 OR whatsapp_number='${dataObj.phone_number}'
    //                 ${dataObj.whatsapp_number?.trim()
    //                 ? `
    //                             OR phone_number='${dataObj.whatsapp_number}'
    //                             OR whatsapp_number='${dataObj.whatsapp_number}'
    //                         `
    //                 : ""
    //             }
    //             )
    //         `;
    //         const duplicateData = await getData(duplicateQuery, next);
    //         // const exists = await getData(checkQuery, next);
    //         if (duplicateData.length > 0 && duplicateData[0].is_deleted == '0') {
    //             const emailExists =
    //                 duplicateData[0].email == dataObj.email;
    //             console.log(emailExists);
    //             const phoneExists =
    //                 duplicateData[0].phone_number == dataObj.phone_number ||
    //                 duplicateData[0].whatsapp_number == dataObj.phone_number;
    //             console.log(phoneExists)
    //             const whatsappExists = dataObj.whatsapp_number?.trim()
    //                 ? (
    //                     duplicateData[0].phone_number == dataObj.whatsapp_number ||
    //                     duplicateData[0].whatsapp_number == dataObj.whatsapp_number
    //                 )
    //                 : false;

    //             if (emailExists && phoneExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email, phone number and WhatsApp number already exist"
    //                     )
    //                 );
    //             }

    //             if (emailExists && phoneExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email and phone number already exist"
    //                     )
    //                 );
    //             }

    //             if (emailExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email and WhatsApp number already exist"
    //                     )
    //                 );
    //             }

    //             if (phoneExists && whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Phone number and WhatsApp number already exist"
    //                     )
    //                 );
    //             }

    //             if (emailExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist("Email already exists")
    //                 );
    //             }

    //             if (phoneExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist("Phone number already exists")
    //                 );
    //             }

    //             if (whatsappExists) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist("WhatsApp number already exists")
    //                 );
    //             }
    //         }
    //         // ------------------ Duplicate Username Check ------------------
    //         const usernameCheck = await getData(
    //             `SELECT user_id, is_deleted FROM users WHERE username = '${dataObj.username}' ${condition}`,
    //             next
    //         );
    //         if (usernameCheck.length > 0 && usernameCheck[0].is_deleted == '0') {
    //             return next(CustomErrorHandler.alreadyExist(`${dataObj.username} Username already exists`));
    //         }

    //         // ------------------ Password & OTP (only on CREATE) ------------------
    //         if (!isUpdate) {
    //             const phone = String(dataObj.phone_number).trim();
    //             dataObj.password = md5(phone);

    //             // const otp = await commonFunction.setOtp({ phoneNumber: dataObj.phone_number }, next);
    //             // const message = `Dear User, ${otp} is your login OTP for account access. Do not share it with anyone. - THANGIV CONSULTANCY PRIVATE LIMITED`;
    //             // await commonFunction.sendSMS(dataObj.phone_number, message);

    //             dataObj.is_deleted = 0;
    //         }

    //         // ------------------ Insert / Update ------------------
    //         let query;
    //         if (isUpdate) {
    //             // 👉 RM updating existing user
    //             query = `UPDATE users SET ? WHERE user_id='${dataObj.user_id}'`;
    //             delete dataObj.user_id; // remove from SET clause
    //         } else if (duplicateData.length > 0 && duplicateData[0].is_deleted != '0') {
    //             // 👉 Soft-deleted user → reactivate
    //             query = `UPDATE users SET ? WHERE user_id='${duplicateData[0].user_id}'`;
    //             dataObj.user_id = duplicateData[0].user_id;
    //         } else {
    //             // 👉 Fresh insert
    //             query = `INSERT INTO users SET ?`;
    //         }

    //         const result = await insertData(query, dataObj, next);

    //         if (result.insertId) {
    //             dataObj.user_id = result.insertId;
    //         }

    //         delete dataObj.password;

    //         return res.json({
    //             success: true,
    //             message: isUpdate ? "User updated successfully" : "User registered successfully",
    //             data: dataObj
    //         });

    //     } catch (error) {
    //         next(error);
    //     }
    // },

    async addUpdateUserDocument(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const documentSchema = Joi.object({
                doc_id: Joi.number().integer().optional(),

                user_id: Joi.number().integer().required(),
                document_name: Joi.string().required(),
                document_number: Joi.string().required(),
                user_type: Joi.valid('user', 'PARTNER', 'RM', 'ADMIN', 'AM', 'SM', 'ST').required(),
                document_path: Joi.string()
                    .allow('')
                    .required()
                    .messages({
                        'any.required': 'Document (user_document) is required',
                    }),
                document_pass: Joi.string().allow("").optional(),
                created_id: Joi.number().integer().optional(),
            }).when(Joi.object({ doc_id: Joi.exist() }).unknown(), {
                then: Joi.object({
                    document_path: Joi.string().required(),
                    document_pass: Joi.string().optional(),
                }),
            });

            // console.log(req.files);

            /* ------------------ Validate ------------------ */
            var dataObj = { ...req.body };

            /* ------------------ Handle file upload ------------------ */
            if (req.files?.user_document?.length > 0) {
                const file = req.files.user_document[0];
                dataObj.document_path = file.path;
            }
            console.log(JSON.stringify(dataObj, null, 12));
            const { error } = documentSchema.validate(dataObj);
            if (error) {
                return next(error);
            }




            /* ------------------ Duplicate Document Check ------------------ */
            let condition = "";
            if (dataObj.doc_id) {
                condition = `AND doc_id != ${dataObj.doc_id}`;
            }

            const checkQuery = `
                SELECT doc_id
                FROM user_documents
                WHERE user_type = '${dataObj.user_type}'
                AND document_number = '${dataObj.document_number}'
                ${condition}
            `;

            const exists = await getData(checkQuery, next);
            console.log(exists);
            if (exists.length > 0) {
                return next(
                    CustomErrorHandler.alreadyExist("Document already exists for this user")
                );
            }

            /* ------------------ Insert / Update ------------------ */
            let query = "";
            if (dataObj.doc_id) {
                query = `UPDATE user_documents SET ? WHERE doc_id = ${dataObj.doc_id}`;
                dataObj.updated_on = new Date();
            } else {
                query = `INSERT INTO user_documents SET ?`;
                dataObj.created_at = new Date();
            }
            const isUpdate = !!dataObj.doc_id;

            // Phase 9: Check if KYC is locked (active orders exist)
            // Allow edits only if status is REJECTED (correction flow)
            if (dataObj.document_name === 'PAN' && isUpdate) {
                const isLocked = await kycHelper.isKYCLocked(dataObj.user_id, next);
                if (isLocked) {
                    // Get current status to allow REJECTED corrections
                    const currentQuery = `SELECT pan_verification_status FROM user_documents WHERE doc_id = ${dataObj.doc_id} LIMIT 1`;
                    const current = await getData(currentQuery, next);
                    const currentStatus = current[0]?.pan_verification_status || 'PENDING';

                    if (currentStatus !== 'REJECTED') {
                        return next(forbidden('Cannot edit PAN while active orders exist. Only REJECTED status can be corrected.'));
                    }
                }
            }

            // Phase 8: Check if PAN changed before updating
            let shouldResetPAN = false;
            if (dataObj.document_name === 'PAN' && isUpdate) {
                shouldResetPAN = await verificationResetHelper.hasPANChanged(dataObj.doc_id, dataObj, next);
            }

            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.doc_id = result.insertId;
            }

            // Phase 8: Auto-reset PAN verification only if changes detected
            // Actor derived from authenticated identity (JWT token), not untrusted request fields
            if (shouldResetPAN) {
                await verificationResetHelper.resetPANVerification(
                    dataObj.doc_id,
                    dataObj.user_id,
                    req.user._id,
                    'PAN document updated',
                    next
                );
            }

            return res.json({
                success: true,
                message: isUpdate
                    ? `${dataObj.document_name} updated successfully`
                    : `${dataObj.document_name} saved successfully`,
                data: dataObj,
            });

        } catch (error) {
            next(error);
        }
    },

    async addUpdateUserBankDetails(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const bankSchema = Joi.object({
                bank_id: Joi.number().integer().optional(),

                user_id: Joi.number().integer().required(),
                bank_name: Joi.string().required(),
                account_type: Joi.string().required(),
                account_no: Joi.string().required(),
                ifsc_code: Joi.string().required(),
                account_status: Joi.string().required(),
                phone_number: Joi.string().optional(),
                branch: Joi.string().required(),
                user_type: Joi.valid('user', 'PARTNER', 'RM', 'ADMIN', 'AM', 'SM', 'ST').required(),
                statement: Joi.string()
                    .allow('')
                    .required()
                    .messages({
                        'any.required': 'Bank statement(bank_document) is required',
                    }),

                doc_pass: Joi.string().allow('').optional(),
                created_id: Joi.number().integer().optional(),
                // Migration 030. Required when adding (otherwise branch); on edit an older client may
                // omit it and the stored value is kept, but a value that is sent must be valid.
                account_holder_name: holderRule().optional(),
            }).when(Joi.object({ bank_id: Joi.exist() }).unknown(), {
                then: Joi.object({
                    statement: Joi.string().required(),
                    doc_pass: Joi.string().optional(),
                }),
                otherwise: Joi.object({
                    account_holder_name: holderRule().required(),
                }),
            });

            /* ------------------ Prepare Data ------------------ */
            let dataObj = { ...req.body };
            // Text case (2026-12-10): bank name, account type, branch, account status and holder name upper case.
            normalizeBank(dataObj);
            // Account Holder Name: trimmed before validation and stored trimmed. An omitted key is
            // left out of the UPDATE so an existing name is preserved.
            if (dataObj.account_holder_name !== undefined) {
                dataObj.account_holder_name = normalizeHolder(dataObj.account_holder_name);
            }
            /* ------------------ Handle File Upload ------------------ */
            if (req.files?.bank_document?.length > 0) {
                const file = req.files.bank_document[0];
                dataObj.statement = file.path;
            }

            // console.log(JSON.stringify(dataObj, null, 4));

            /* ------------------ Validate ------------------ */
            const { error } = bankSchema.validate(dataObj);
            if (error) {
                return next(error);
            }

            /* ------------------ Duplicate Account Check ------------------ */
            let condition = '';
            if (dataObj.bank_id) {
                condition = `AND bank_id != ${dataObj.bank_id}`;
            }

            const checkQuery = `
                SELECT bank_id
                FROM user_bank_details
                WHERE account_no = '${dataObj.account_no}'
                AND (
                    bank_name = '${dataObj.bank_name}'
                    OR account_no = '${dataObj.account_no}'
                )
                ${condition}
            `;

            const exists = await getData(checkQuery, next);
            if (exists.length > 0) {
                return next(
                    CustomErrorHandler.alreadyExist(
                        'Bank name or account number already exists for this user type.'
                    )
                );
            }

            /* ------------------ Insert / Update ------------------ */
            let query = '';
            if (dataObj.bank_id) {
                query = `UPDATE user_bank_details SET ? WHERE bank_id = ${dataObj.bank_id}`;
                dataObj.updated_on = new Date();
            } else {
                query = `INSERT INTO user_bank_details SET ?`;
                dataObj.created_at = new Date();
            }

            const isUpdate = !!dataObj.bank_id;

            // Edit rule (2026-12-10, helper/kycRecordRules.js): while the customer has a running order a
            // VERIFIED bank account cannot be edited; PENDING and REJECTED ones can. The check uses the
            // stored record (its own status and owner), not values from the request.
            if (isUpdate) {
                const current = await getData(
                    `SELECT user_id, bank_verification_status FROM user_bank_details WHERE bank_id = ${Number(dataObj.bank_id)} LIMIT 1`,
                    next
                );
                if (!current || !current.length) {
                    return next(CustomErrorHandler.notFound('Bank account not found'));
                }
                const perm = await kycRecordRules.permissionsFor(current[0].user_id, current[0].bank_verification_status, next);
                if (!perm.canEdit) {
                    return next(forbidden(kycRecordRules.refusalMessage('edit', 'bank account', current[0].bank_verification_status)));
                }
            }

            // Phase 8: Check if bank details changed before updating
            let shouldResetBank = false;
            if (isUpdate) {
                shouldResetBank = await verificationResetHelper.hasBankChanged(dataObj.bank_id, dataObj, next);
            }

            const result = await insertData(query, dataObj, next);

            if (!isUpdate && result.insertId) {
                dataObj.bank_id = result.insertId;
            }

            // Phase 8: Auto-reset bank verification only if changes detected
            // Actor derived from authenticated identity (JWT token), not untrusted request fields
            // Transaction: insertData wrapper ensures data update + reset + history are atomic
            if (shouldResetBank) {
                await verificationResetHelper.resetBankVerification(
                    dataObj.bank_id,
                    dataObj.user_id,
                    req.user._id,
                    'Bank account details updated',
                    next
                );
            }

            return res.json({
                success: true,
                message: isUpdate
                    ? "Bank details updated successfully"
                    : "Bank details saved successfully",
                data: dataObj,
            });

        } catch (error) {
            next(error);
        }
    },

    async addUpdateUserCMRDetails(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const cmrSchema = Joi.object({
                cmr_id: Joi.number().integer().optional(),

                user_id: Joi.number().integer().required(),
                broker_id: Joi.string().required(),
                client_id: Joi.string().required(),
                client_name: Joi.string().required(),
                broker_custom_id: Joi.string().required(),
                crm_status: Joi.string().valid("Active", "Inactive").required(),
                cmr_document: Joi.string()
                    .allow('')
                    .optional()
                    .messages({
                        'any.required': 'CMR document (cmr_document) is required',
                    }),
                cmr_password: Joi.string().allow('').optional(),
                created_id: Joi.number().integer().optional(),
            }).when(Joi.object({ cmr_id: Joi.exist() }).unknown(), {
                then: Joi.object({
                    cmr_document: Joi.string().optional(),
                }),
            });

            /* ------------------ Prepare Data ------------------ */
            let dataObj = { ...req.body };
            // Text case (2026-12-10): CMR text fields upper case.
            normalizeCmr(dataObj);

            /* ------------------ Handle File Upload ------------------ */
            if (req.files?.cmr_document?.length > 0) {
                const file = req.files.cmr_document[0];
                dataObj.cmr_document = file.path;
            }

            console.log(JSON.stringify(dataObj, null, 4));

            /* ------------------ Validate ------------------ */
            const { error } = cmrSchema.validate(dataObj);
            if (error) {
                return next(error);
            }

            /* ------------------ CMR edit rule (edit only, 2026-12-10, helper/kycRecordRules.js) ------------------ */
            // While the customer has a running order a VERIFIED CMR cannot be edited; PENDING and REJECTED can.
            if (!!dataObj.cmr_id) {
                const currentCMR = await getData(
                    `SELECT user_id, cmr_verification_status FROM user_cmr_details
                     WHERE cmr_id = ${Number(dataObj.cmr_id)} LIMIT 1`,
                    next
                );
                if (!currentCMR.length) {
                    return next(CustomErrorHandler.notFound('CMR not found'));
                }
                const perm = await kycRecordRules.permissionsFor(currentCMR[0].user_id, currentCMR[0].cmr_verification_status, next);
                if (!perm.canEdit) {
                    return next(new CustomErrorHandler(409, kycRecordRules.refusalMessage('edit', 'CMR account', currentCMR[0].cmr_verification_status)));
                }
            }

            /* ------------------ Duplicate CMR Check ------------------ */
            let condition = '';
            if (dataObj.cmr_id) {
                condition = `AND cmr_id != ${dataObj.cmr_id}`;
            }

            const checkQuery = `
                SELECT cmr_id
                FROM user_cmr_details
                WHERE broker_id = '${dataObj.broker_id}'
                AND client_id = '${dataObj.client_id}'
                ${condition}
            `;

            const exists = await getData(checkQuery, next);
            if (exists.length > 0) {
                return next(
                    CustomErrorHandler.alreadyExist(
                        'CMR details already exist for this user'
                    )
                );
            }

            /* ------------------ Phase 6: Check if CMR changed (for updates) ------------------ */
            const isUpdate = !!dataObj.cmr_id;
            let shouldResetCMR = false;
            if (isUpdate) {
                shouldResetCMR = await verificationResetHelper.hasCMRChanged(dataObj.cmr_id, dataObj, next);
            }

            /* ------------------ Insert / Update ------------------ */
            let query = '';
            if (isUpdate) {
                query = `UPDATE user_cmr_details SET ? WHERE cmr_id = ${dataObj.cmr_id}`;
                dataObj.updated_on = new Date();
            } else {
                query = `INSERT INTO user_cmr_details SET ?`;
                dataObj.created_at = new Date();
            }

            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.cmr_id = result.insertId;
            }

            /* ------------------ Phase 6: Auto-reset CMR verification only if changes detected ------------------ */
            if (shouldResetCMR) {
                // Actor derived from authenticated identity (JWT token)
                const actor = await ownership.getActor(req.user._id, next);
                await verificationResetHelper.resetCMRVerification(
                    dataObj.cmr_id,
                    dataObj.user_id,
                    req.user._id,
                    actor?.user_type || 'unknown',
                    'CMR details updated',
                    next
                );
            }

            const getQuery = `
                SELECT
                    c.*,
                    b.broker_name
                FROM user_cmr_details c
                LEFT JOIN broker b ON b.broker_id = c.broker_id
                WHERE c.cmr_id = ${dataObj.cmr_id}
            `;

            const latestData = await getData(getQuery, next);
            return res.json({
                success: true,
                message: isUpdate
                    ? "User CMR details updated successfully"
                    : "User CMR details added successfully",
                data: latestData[0],
            });

        } catch (error) {
            next(error);
        }
    },

    async getUserList(req, res, next) {
        try {
            /* ------------------ Access control (Create Direct Order, P-CDO) ------------------
               GET /userList serves two different callers: a profile self-fetch
               (?user_id=<own id>, used by every role to load their own profile)
               and a staff search/list capability (phone_number/username/email,
               or a user_id belonging to someone else). Only RM/AM/ADMIN/SM may
               search or look up another person's profile; every other caller
               may fetch only their own record, and the requested user_id is
               checked against the authenticated actor id from the JWT, never
               trusted from the query string alone. */
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor) {
                return next(forbidden('Not authorized'));
            }
            const STAFF_ROLES_FOR_USER_SEARCH = ['RM', 'AM', 'ADMIN', 'SM'];
            if (!STAFF_ROLES_FOR_USER_SEARCH.includes(actor.user_type)) {
                const requestedId = req.query.user_id ? Number(req.query.user_id) : null;
                if (!requestedId || requestedId !== Number(actor.user_id)) {
                    return next(forbidden('You are not authorized to view this profile'));
                }
            }

            /* ------------------ Base Query ------------------ */
            let query = "SELECT * FROM users WHERE 1 AND user_type='user' AND is_deleted = 0 AND is_verified=1 AND user_type != 'ADMIN'";
            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const userSchema = Joi.object({
                user_id: Joi.number().integer(),
                assign_to: Joi.number().integer(),
                username: Joi.string(),
                // Plain string, not .email() -- matches phone_number's own
                // validation so a partial, as-you-type address (e.g. "ram@gm")
                // reaches the existing `email LIKE '%...%'` filter below
                // instead of being rejected by a strict email-format check.
                email: Joi.string(),
                phone_number: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error } = userSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Filters ------------------ */
            if (req.query.user_id) {
                cond += ` AND user_id = ${req.query.user_id}`;
            }

            if (req.query.username) {
                cond += ` AND username LIKE '%${req.query.username}%'`;
            }

            if (req.query.email) {
                cond += ` AND email LIKE '%${req.query.email}%'`;
            }

            if (req.query.phone_number) {
                cond += ` AND phone_number LIKE '%${req.query.phone_number}%'`;
            }

            if (req.query.assign_to) {
                cond += ` AND assign_to LIKE '%${req.query.assign_to}%'`;
            }

            /* ------------------ Pagination ------------------ */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + page.pageQuery;

            /* ------------------ Fetch Users ------------------ */
            const users = await getData(query, next);

            /* ------------------ Attach Documents ------------------ */
            if (users.length) {
                for (const user of users) {
                    const docQuery = `
                        SELECT * FROM user_documents
                        WHERE is_deleted = 0 AND user_id = ${user.user_id}
                    `;
                    const documents = await getData(docQuery, next);
                    user.documents = documents ?? [];
                }
            }

            /* ------------------ Bank  Details ------------------ */
            if (users.length) {
                for (const user of users) {
                    const docQuery = `
                        SELECT * FROM user_bank_details
                        WHERE is_deleted = 0 AND user_id = ${user.user_id}
                    `;
                    const bankDetails = await getData(docQuery, next);
                    // console.log(bankDetails);
                    user.bankDetails = bankDetails ?? [];
                }
            }

            /* ------------------ Bank  Details ------------------ */
            if (users.length) {
                for (const user of users) {
                    const docQuery = `
                    SELECT 
                        cmr.*,
                        broker.broker_name,
                        broker.broker_email,
                        broker.broker_contact
                    FROM user_cmr_details AS cmr
                    INNER JOIN broker 
                        ON broker.broker_id = cmr.broker_id
                    WHERE cmr.is_deleted = 0
                      AND cmr.user_id = "${user.user_id}"
                `;
                    const cmrDetails = await getData(docQuery, next);
                    user.cmrDetails = cmrDetails ?? [];
                }
            }

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? users.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: users.length,
                data: users
            });

        } catch (err) {
            next(err);
        }
    },

    async RMuserList(req, res, next) {
        try {
            /* ------------------ Base Query ------------------ */
            // let query = "SELECT * FROM users WHERE 1 AND user_type='user' AND is_deleted = 0 AND is_verified = 1 AND user_type != 'ADMIN'";
            let query = `
                SELECT 
                    u.*,
                    TRIM(CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name)) AS partner_name,
                    p.user_custum_id AS partner_id
                FROM users u
                LEFT JOIN users p ON p.user_id = u.assign_partner
                WHERE 1 
                AND u.user_type = 'user' 
                AND u.is_deleted = 0 
                AND u.is_verified = 1 
                AND u.user_type != 'ADMIN'`;
            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const userSchema = Joi.object({
                user_id: Joi.number().integer(),
                assign_to: Joi.number().integer(),
                assign_partner: Joi.number().integer(),
                username: Joi.string(),
                email: Joi.string().email(),
                phone_number: Joi.string(),
                search: Joi.string(),
                searchUsernamePhone_numberEmail: Joi.string(),
                partner_name: Joi.string().optional(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error } = userSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Filters ------------------ */
            if (req.query.user_id) {
                cond += ` AND u.user_id = ${req.query.user_id}`;
            }

            if (req.query.username) {
                cond += ` AND u.username LIKE '%${req.query.username}%'`;
            }

            if (req.query.email) {
                cond += ` AND u.email LIKE '%${req.query.email}%'`;
            }

            if (req.query.phone_number) {
                cond += ` AND u.phone_number LIKE '%${req.query.phone_number}%'`;
            }

            if (req.query.assign_to) {
                cond += ` AND u.assign_to LIKE '%${req.query.assign_to}%'`;
            }

            if (req.query.assign_partner) {
                cond += ` AND u.assign_partner LIKE '%${req.query.assign_partner}%'`;
            }

            if (req.query.search) {
                const search = req.query.search;

                cond += ` AND (
                    u.username LIKE '%${search}%'
                    OR u.phone_number LIKE '%${search}%'
                    OR CONCAT(
                        COALESCE(u.first_name, ''), ' ',
                        COALESCE(u.middle_name, ''), ' ',
                        COALESCE(u.last_name, '')
                    ) LIKE '%${search}%'
                )`;
            }

            if (req.query.searchUsernamePhone_numberEmail) {
                const search = req.query.searchUsernamePhone_numberEmail;

                cond += ` AND (
                    u.username LIKE '%${search}%'
                    OR u.phone_number LIKE '%${search}%'
                    OR u.email LIKE '%${search}%'
                )`;
            }

            if (req.query.partner_name) {
                const partnerName = req.query.partner_name.trim();

                cond += ` AND (
                    p.first_name LIKE '%${partnerName}%'
                    OR p.middle_name LIKE '%${partnerName}%'
                    OR p.last_name LIKE '%${partnerName}%'
                    OR TRIM(CONCAT_WS(' ', p.first_name, p.middle_name, p.last_name))
                        LIKE '%${partnerName}%'
                )`;
            }

            cond += `ORDER BY u.user_id DESC`;
            /* ------------------ Pagination ------------------ */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + page.pageQuery;

            /* ------------------ Fetch Users ------------------ */
            const users = await getData(query, next);
            return res.json({
                message: 'success',
                total_records: page.total_rec ?? users.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: users.length,
                data: users
            });

        } catch (err) {
            next(err);
        }
    },

    async getEmplyees(req, res, next) {
        try {
            /* ------------------ Base Query ------------------ */
            let query = "SELECT * FROM users WHERE 1 AND user_type!='user' AND user_type!='admin' AND user_type!='PARTNER' AND is_deleted = 0 AND is_verified = 1 AND user_type != 'ADMIN'";
            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const userSchema = Joi.object({
                user_id: Joi.number().integer(),
                username: Joi.string(),
                email: Joi.string().email(),
                phone_number: Joi.string(),
                user_type: Joi.valid('RM', 'AM', 'SM', 'ST').optional(),
                searchUsernamePhone_numberEmail: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error } = userSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Filters ------------------ */
            if (req.query.user_id) {
                cond += ` AND user_id = ${req.query.user_id}`;
            }

            if (req.query.user_type) {
                cond += ` AND user_type = '${req.query.user_type}'`;
            }

            if (req.query.username) {
                cond += ` AND username LIKE '%${req.query.username}%'`;
            }

            if (req.query.email) {
                cond += ` AND email LIKE '%${req.query.email}%'`;
            }

            if (req.query.phone_number) {
                cond += ` AND phone_number LIKE '%${req.query.phone_number}%'`;
            }

            if (req.query.searchUsernamePhone_numberEmail) {
                const search = req.query.searchUsernamePhone_numberEmail;

                cond += ` AND (
                    username LIKE '%${search}%'
                    OR phone_number LIKE '%${search}%'
                    OR email LIKE '%${search}%'
                )`;
            }

            cond += ` ORDER BY user_id DESC`;

            /* ------------------ Pagination ------------------ */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + page.pageQuery;

            /* ------------------ Fetch Users ------------------ */
            const users = await getData(query, next);

            /* ------------------ Attach Documents ------------------ */
            if (users.length) {
                for (const user of users) {
                    const docQuery = `
                        SELECT * FROM user_documents
                        WHERE is_deleted = 0 AND user_id = ${user.user_id}
                    `;
                    const documents = await getData(docQuery, next);
                    user.documents = documents ?? [];
                }
            }

            /* ------------------ Bank  Details ------------------ */
            if (users.length) {
                for (const user of users) {
                    const docQuery = `
                        SELECT * FROM user_bank_details
                        WHERE is_deleted = 0 AND user_id = ${user.user_id}
                    `;
                    const bankDetails = await getData(docQuery, next);
                    user.bankDetails = bankDetails ?? [];
                }
            }

            /* ------------------ Bank  Details ------------------ */
            // if (users.length) {
            //     for (const user of users) {
            //         const docQuery = `
            //         SELECT 
            //             cmr.*,
            //             broker.broker_name,
            //             broker.broker_email,
            //             broker.broker_contact
            //         FROM user_cmr_details AS cmr
            //         INNER JOIN broker 
            //             ON broker.broker_id = cmr.broker_id
            //         WHERE cmr.is_deleted = 0
            //           AND cmr.user_id = "${user.user_id}"
            //     `;
            //         const cmrDetails = await getData(docQuery, next);
            //         user.cmrDetails = cmrDetails ?? [];
            //     }
            // }

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? users.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: users.length,
                data: users
            });

        } catch (err) {
            next(err);
        }
    },

    async getRMList(req, res, next) {
        try {
            /* ------------------ Base Query ------------------ */
            let query = "SELECT `user_id` AS `id`,`username` FROM `users` WHERE `user_type`='RM' AND is_deleted = 0";
            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const userSchema = Joi.object({
                user_id: Joi.number().integer(),
                username: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error } = userSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Filters ------------------ */
            if (req.query.user_id) {
                cond += ` AND user_id = ${req.query.user_id}`;
            }

            if (req.query.username) {
                cond += ` AND username LIKE '%${req.query.username}%'`;
            }

            /* ------------------ Pagination ------------------ */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + page.pageQuery;

            /* ------------------ Fetch Users ------------------ */
            const users = await getData(query, next);

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? users.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: users.length,
                data: users
            });

        } catch (err) {
            next(err);
        }
    },

    async assignToRM(req, res, next) {
        const userSchema = Joi.object({
            user_id: Joi.number().integer().required(),
            assign_to: Joi.number().integer().required(),
        });

        const dataObj = req.body ?? {};
        const { error, value } = userSchema.validate(dataObj);
        if (error) {
            return next(error);
        }

        try {
            /* P3b: ADMIN/SM only. Verified callers before restricting: every
             * frontend call site is inside pages/Dashboard/SiteManager/
             * (Users.jsx, Partners.jsx, PartnerList.jsx), which
             * RoleProtectedRoute already gates to ["ADMIN","SM"] — this
             * backend check cannot break a legitimate existing caller. */
            const actor = await ownership.getActor(req.user?._id, next);
            if (!actor) return next(CustomErrorHandler.doesNotExist('Unknown actor'));
            if (actor.user_type !== 'ADMIN' && actor.user_type !== 'SM') {
                return next(forbidden('assignToRM: ADMIN or SM role required'));
            }

            // ---------- Check RM exists ----------
            const rmExists = await getData(
                `SELECT user_id FROM users WHERE user_id = ${Number(value.assign_to)}`,
                next
            );
            if (!rmExists || rmExists.length === 0) {
                return next(CustomErrorHandler.doesNotExist("RM not found"));
            }

            const newRm = Number(value.assign_to);
            const targetUserId = Number(value.user_id);

            const result = await withTransaction(async (tx) => {
                const targetRows = await tx.getData(
                    `SELECT user_id, user_type, assign_to
                       FROM users
                      WHERE user_id = ${targetUserId}
                      FOR UPDATE`
                );
                if (!targetRows || !targetRows.length) {
                    return { notFound: true };
                }
                const target = targetRows[0];
                const prevRm = target.assign_to;
                const isPartner = target.user_type === 'PARTNER';

                if (prevRm == null || Number(prevRm) !== newRm) {
                    await tx.insertData(`UPDATE users SET assign_to = ? WHERE user_id = ?`, [newRm, targetUserId]);

                    if (isPartner) {
                        // Partner rows also get the dedicated partner_rm_id column (D-08e).
                        await tx.insertData(`UPDATE users SET partner_rm_id = ? WHERE user_id = ?`, [newRm, targetUserId]);
                        await tx.insertData(
                            `INSERT INTO partner_rm_assignment_history
                                (partner_user_id, previous_rm_id, new_rm_id, changed_by, reason)
                             VALUES (?, ?, ?, ?, 'ADMIN_MANUAL')`,
                            [targetUserId, prevRm, newRm, actor.user_id]
                        );
                    } else {
                        await tx.insertData(
                            `INSERT INTO user_rm_assignment_history
                                (user_id, previous_rm_id, new_rm_id, changed_by, reason, order_id)
                             VALUES (?, ?, ?, ?, 'ADMIN_MANUAL', NULL)`,
                            [targetUserId, prevRm, newRm, actor.user_id]
                        );
                    }
                }

                // D-06 NULL-owner promotion — only meaningful for client (user_type='user')
                // self-placed orders; partners do not place orders as order_transactions.user_id.
                let promoted = 0;
                if (!isPartner) {
                    const orphanRows = await tx.getData(
                        `SELECT order_id
                           FROM order_transactions
                          WHERE user_id = ${targetUserId}
                            AND owner_rm_id IS NULL
                            AND rm_status NOT IN ('REJECTED','CANCEL')
                            AND am_status NOT IN ('REJECTED','CANCEL')
                            AND st_status NOT IN ('REJECTED','CANCEL')
                            AND cancellation_status <> 'COMPLETED'
                            AND revenue_rm_id IS NULL
                          FOR UPDATE`
                    );
                    for (const row of orphanRows || []) {
                        await tx.insertData(
                            `UPDATE order_transactions SET owner_rm_id = ? WHERE order_id = ? AND owner_rm_id IS NULL`,
                            [newRm, row.order_id]
                        );
                        await tx.insertData(
                            `INSERT INTO order_owner_history
                                (order_id, previous_owner_rm_id, new_owner_rm_id, reason, changed_by)
                             VALUES (?, NULL, ?, 'ADMIN_ASSIGN', ?)`,
                            [row.order_id, newRm, actor.user_id]
                        );
                        promoted += 1;
                    }
                }

                return { notFound: false, isPartner, promoted };
            });

            if (result.notFound) {
                return next(CustomErrorHandler.doesNotExist("User not found"));
            }

            return res.json({
                success: true,
                message: "RM assigned successfully",
                data: {
                    user_id: targetUserId,
                    assign_to: newRm,
                    is_partner: result.isPartner,
                    orphan_orders_promoted: result.promoted,
                }
            });

        } catch (err) {
            return next(err);
        }
    },
    async addContact(req, res, next) {
        try {
            const contactSchema = Joi.object({
                contact_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().optional(),

                name: Joi.string().when("status", {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required(),
                }),

                email: Joi.string().email().when("status", {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required(),
                }),

                phone: Joi.string().pattern(/^[0-9]{10}$/).when("status", {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required(),
                }),

                message: Joi.string().when("status", {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required(),
                }),

                status: Joi.string()
                    .valid(
                        "Resolved",
                        "Pending",
                        "Allocated to RM",
                        "In Discussion",
                        "Allocated to Management",
                        "Not Relatable",
                        "Cancel",
                        "Closed"
                    )
                    .optional(),
            });

            let dataObj = { ...req.body };

            const { error } = contactSchema.validate(dataObj);
            if (error) return next(error);

            let query = "";

            if (dataObj.contact_id) {
                query = `UPDATE contact SET ? WHERE contact_id = ${dataObj.contact_id}`;
                dataObj.updated_at = new Date();
            } else {
                query = `INSERT INTO contact SET ?`;
                dataObj.created_at = new Date();
            }

            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.contact_id = result.insertId;
            }

            return res.json({
                success: true,
                message: dataObj.contact_id
                    ? "Query updated successfully"
                    : "Query submitted successfully",
                data: dataObj,
            });
        } catch (error) {
            next(error);
        }
    },
    async fetchContactedQuery(req, res, next) {
        try {
            /* ------------------ Base Query ------------------ */
            let query = `
                SELECT
                    contact.*,
                    users.user_custum_id
                FROM contact
                LEFT JOIN users
                    ON contact.user_id = users.user_id
                WHERE 1 = 1
            `;
            let cond = "";
            let page = { pageQuery: "" };

            /* ------------------ Validation ------------------ */
            const contactSchema = Joi.object({
                contact_id: Joi.number().integer(),
                user_id: Joi.number().integer(),
                name: Joi.string(),
                email: Joi.string().email(),
                phone: Joi.string(),
                search: Joi.string(),
                Exists: Joi.string().valid("existing", "new").optional(),
                status: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });

            const { error } = contactSchema.validate(req.query);
            if (error) return next(error);

            /* ------------------ Filters ------------------ */
            if (req.query.contact_id) {
                cond += ` AND contact.contact_id = ${req.query.contact_id}`;
            }

            if (req.query.user_id) {
                cond += ` AND contact.user_id = ${req.query.user_id}`;
            }

            if (req.query.name) {
                cond += ` AND contact.name LIKE '%${req.query.name}%'`;
            }

            if (req.query.email) {
                cond += ` AND contact.email LIKE '%${req.query.email}%'`;
            }

            if (req.query.phone) {
                cond += ` AND contact.phone LIKE '%${req.query.phone}%'`;
            }

            if (req.query.status) {
                cond += ` AND contact.status = '${req.query.status}'`;
            }

            if (req.query.search) {
                cond += `
                    AND (
                        contact.name LIKE '%${req.query.search}%'
                        OR contact.email LIKE '%${req.query.search}%'
                        OR contact.phone LIKE '%${req.query.search}%'
                    )
                `;
            }

            if (req.query.Exists === "existing") {
                cond += `
                    AND contact.user_id IS NOT NULL
                `;
            }

            if (req.query.Exists === "new") {
                cond += `
                    AND (contact.user_id IS NULL OR contact.user_id = '')
                `;
            }

            /* ------------------ Pagination ------------------ */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + ` ORDER BY contact.contact_id DESC ` + page.pageQuery;

            const data = await getData(query, next);

            return res.json({
                success: true,
                message: "success",
                total_records: page.total_rec ?? data.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: data.length,
                data,
            });

        } catch (err) {
            next(err);
        }
    }

    // async addContact(req, res, next) 
    // {
    //     try {
    //         const contactSchema = Joi.object({
    //             contact_id: Joi.number().integer().optional(),
    //             name: Joi.string().required(),
    //             email: Joi.string().email().required(),
    //             phone: Joi.string().pattern(/^[0-9]{10}$/).required(),
    //             message: Joi.string().required(),
    //             // is_deleted: Joi.number().integer().optional(),
    //         });
    //         let dataObj = { ...req.body };
    //         const { error } = contactSchema.validate(dataObj);
    //         if (error) return next(error);
    //         let condition = "";
    //         if (dataObj.contact_id) {
    //             condition = `AND contact_id != ${dataObj.contact_id}`;
    //         }
    //         const checkQuery = `
    //             SELECT contact_id 
    //             FROM contact
    //             WHERE (
    //                 email = '${dataObj.email}'
    //                 OR phone = '${dataObj.phone}'
    //             )
    //             ${condition}
    //         `;
    //         const exists = await getData(checkQuery, next);
    //         if (exists.length > 0) {
    //             return next(
    //                 CustomErrorHandler.alreadyExist(
    //                     "Same contact already exists"
    //                 )
    //             );
    //         }
    //         let query = "";
    //         if (dataObj.contact_id) {
    //             query = `UPDATE contact SET ? WHERE contact_id = ${dataObj.contact_id}`;
    //             dataObj.updated_at = new Date();
    //         } else {
    //             query = `INSERT INTO contact SET ?`;
    //             dataObj.created_at = new Date();
    //         }
    //         const result = await insertData(query, dataObj, next);
    //         if (result.insertId) {
    //             dataObj.contact_id = result.insertId;
    //         }
    //         return res.json({
    //             success: true,
    //             message: dataObj.contact_id
    //                 ? "Contact updated successfully"
    //                 : "Contact saved successfully",
    //             data: dataObj
    //         });
    //     } catch (error) {
    //         next(error);
    //     }
    // }
}
export default userController;


// BEGIN
//     DECLARE total_watchlists INT;

//     IF OLD.is_deleted = 1
//        AND NEW.is_deleted = 0
//        AND NEW.user_type = 'user' THEN

//         -- Count existing watchlists
//         SELECT COUNT(*)
//         INTO total_watchlists
//         FROM wishlist
//         WHERE user_id = NEW.user_id;

//         -- Only insert if less than 4
//         IF total_watchlists = 0 THEN
//             INSERT INTO wishlist (user_id, wishlist_name, created_at)
//             VALUES
//                 (NEW.user_id, 'Watchlist 1', NOW()),
//                 (NEW.user_id, 'Watchlist 2', NOW()),
//                 (NEW.user_id, 'Watchlist 3', NOW()),
//                 (NEW.user_id, 'Watchlist 4', NOW());
//         END IF;

//     END IF;
// END




// BEGIN
//     DECLARE next_id INT DEFAULT 1;
//     DECLARE prefix VARCHAR(10);

//     -- User Prefix (THNGVMMYY)
//     SET prefix = CONCAT(
//         'THNGV',
//         DATE_FORMAT(CURDATE(), '%m'),
//         DATE_FORMAT(CURDATE(), '%y')
//     );

//     /* ---------------- User ID ---------------- */
//     IF NEW.user_type = 'user' THEN

//         SELECT IFNULL(
//             MAX(
//                 CAST(
//                     SUBSTRING_INDEX(user_custum_id, '_', -1) AS UNSIGNED
//                 )
//             ),
//             0
//         ) + 1
//         INTO next_id
//         FROM users
//         WHERE user_type = 'user'
//           AND user_custum_id LIKE 'THNGV%';

//         SET NEW.user_custum_id = CONCAT(
//             prefix,
//             '_',
//             LPAD(next_id, 2, '0')
//         );

//     /* ---------------- Partner ID ---------------- */
//     ELSEIF NEW.user_type = 'Partner' THEN

//         SELECT IFNULL(
//             MAX(
//                 CAST(
//                     SUBSTRING_INDEX(user_custum_id, '_', -1) AS UNSIGNED
//                 )
//             ),
//             0
//         ) + 1
//         INTO next_id
//         FROM users
//         WHERE user_type = 'Partner'
//           AND user_custum_id LIKE 'PTR_%';

//         SET NEW.user_custum_id = CONCAT(
//             'PTR_',
//             LPAD(next_id, 2, '0')
//         );

//     /* ---------------- Employee ID (RM, AM, ST) ---------------- */
//     ELSEIF NEW.user_type IN ('RM', 'AM', 'ST') THEN

//         SELECT IFNULL(
//             MAX(
//                 CAST(
//                     SUBSTRING_INDEX(user_custum_id, '_', -1) AS UNSIGNED
//                 )
//             ),
//             0
//         ) + 1
//         INTO next_id
//         FROM users
//         WHERE user_type IN ('RM', 'AM', 'ST')
//           AND user_custum_id LIKE 'EMP_%';

//         SET NEW.user_custum_id = CONCAT(
//             'EMP_',
//             LPAD(next_id, 2, '0')
//         );

//     END IF;

// END