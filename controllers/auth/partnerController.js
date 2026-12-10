import Joi from 'joi';
import { getData, insertData } from '../../config/index.js';
import { CustomErrorHandler, JwtService } from "../../service/index.js";
import md5 from 'md5';
import paginationQuery from '../../helper/paginationQuery.js';
import commonFunction from '../../helper/commonFunction.js';
import refundHelper from '../../helper/refundHelper.js';
import { normalizeUserNames, normalizePartnerBank } from '../../helper/textCase.js';
import { partnerPriceError } from '../../helper/partnerPriceRule.js';

/* ---------- Prospect document passwords: who may read / write them ---------- */
const PROSPECT_PASSWORD_FIELDS = [
    'scanned_aadharcard_copy_password',
    'scanned_pancard_copy_password',
    'cancel_cheque_copy_password',
    'scanned_cmr_copy_password',
    'fund_transfer_document_password',
];

/**
 * Role comes from users.user_type of the token user (never from the request).
 * Allowed: the PARTNER who owns the prospect, the RM the partner is assigned to
 * (P4: users.partner_rm_id, falling back to users.assign_to for legacy rows not
 * yet backfilled), ADMIN.
 */
async function canAccessProspectPasswords(actor, ownerId, next) {
    if (!actor) return false;
    if (actor.user_type === 'ADMIN') return true;
    if (actor.user_type === 'PARTNER') return Number(actor.user_id) === Number(ownerId);
    if (actor.user_type === 'RM') {
        const rows = await getData(
            `SELECT COALESCE(partner_rm_id, assign_to) AS effective_rm FROM users WHERE user_id = ${Number(ownerId) || 0} AND user_type = 'PARTNER' LIMIT 1`,
            next
        );
        return !!(rows && rows.length && Number(rows[0].effective_rm) === Number(actor.user_id));
    }
    return false;
}

/** Blank the password fields of every prospect the caller is not allowed to see. */
async function maskProspectPasswords(rows, userId, next) {
    if (!rows || !rows.length) return rows;
    const actor = await refundHelper.getActor(userId, next);
    const allowedByOwner = {};
    for (const row of rows) {
        const owner = row.user_id;
        if (allowedByOwner[owner] === undefined) {
            allowedByOwner[owner] = await canAccessProspectPasswords(actor, owner, next);
        }
        if (!allowedByOwner[owner]) {
            for (const f of PROSPECT_PASSWORD_FIELDS) {
                if (f in row) row[f] = null;
            }
        }
    }
    return rows;
}

const partnerController = {
    async getPartners(req, res, next) {
        try {

            /* ------------------ Base Query ------------------ */
            let query = `
                SELECT 
                    u.*,
                    CASE
                        WHEN u.created_id IS NOT NULL THEN 'Admin'
                        ELSE 'Self'
                    END AS created_by,
                    p.partner_financial_id,
                    p.business_type,
                    p.gst_compliant,
                    p.gst_number,
                    p.aadhar_number,
                    p.pan_number,
                    p.aadharcard_copy,
                    p.pancard_copy,
                    p.cmr_copy,
                    p.stamp_signature,
                    p.aadhar_status,
                    p.pan_status,
                    p.cmr_status,
                    p.stamp_signature_status,
                    p.aadhar_password,         
                    p.pan_password,            
                    p.cmr_password,            
                    p.stamp_signature_password,
                    p.is_deleted AS financial_is_deleted,
                    p.franchise_upload_date,
                    p.franchise_status,
                    p.franchise_agreement,
                    p.created_at AS financial_created_at,
                    p.updated_on AS financial_updated_on
                FROM users u
                LEFT JOIN partner_financial_details p
                    ON p.user_id = u.user_id
                    AND p.is_deleted = 0
                WHERE u.is_deleted = 0
                AND u.is_verified = 1
                AND u.user_type = 'PARTNER'
            `;

            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Validation Schema ------------------ */
            const userSchema = Joi.object({
                user_id: Joi.number().integer(),
                assign_to: Joi.number().integer(),
                username: Joi.string(),
                search: Joi.string(),
                searchUsernamePhone_numberEmail: Joi.string(),
                email: Joi.string().email(),
                phone_number: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
                status: Joi.string()
            });

            const { error } = userSchema.validate(req.query);

            if (error) {
                return next(error);
            }

            /* ------------------ Filters ------------------ */

            if (req.query.user_id) {
                cond += ` AND u.user_id = ${req.query.user_id}`;
            }

            if (req.query.assign_to) {
                // P4: prefer the dedicated partner_rm_id column; falls back to the
                // double-duty assign_to for any legacy partner row not yet backfilled.
                cond += ` AND COALESCE(u.partner_rm_id, u.assign_to) = ${req.query.assign_to}`;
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

            // --- NEW STATUS FILTER LOGIC ---
            if (req.query.status) {
                const status = req.query.status.toLowerCase();

                if (status === 'pending') {
                    // Fetch if ANY of the statuses is NOT 'Verified' (or if it is null)
                    cond += ` AND (
                        COALESCE(p.aadhar_status, '') != 'Verified'
                        OR COALESCE(p.pan_status, '') != 'Verified'
                        OR COALESCE(p.cmr_status, '') != 'Verified'
                        OR COALESCE(p.stamp_signature_status, '') != 'Verified'
                        OR COALESCE(p.franchise_status, '') != 'Verified'
                    )`;
                } else if (status === 'verified') {
                    // Fetch ONLY if ALL of the statuses are 'Verified'
                    cond += ` AND (
                        p.aadhar_status = 'Verified'
                        AND p.pan_status = 'Verified'
                        AND p.cmr_status = 'Verified'
                        AND p.stamp_signature_status = 'Verified'
                        AND p.franchise_status = 'Verified'
                    )`;
                }
            }
            // -------------------------------

            /* ------------------ Pagination ------------------ */

            if (req.query.pagination) {

                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );

            }

            query += cond + ` ORDER BY u.created_at DESC ` + page.pageQuery;

            /* ------------------ Fetch Partners ------------------ */

            const partners = await getData(query, next);

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? partners.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: partners.length,
                data: partners
            });

        } catch (err) {

            next(err);

        }
    },
    async updatePartnerProfile(req, res, next) {
    },

    async PartnerProfileCreateUpdate(req, res, next) {
        try {
            /* =========================================================
               PREPARE DATA
            ========================================================= */
            const dataObj = { ...req.body };
            // Text case (2026-12-10): username first letter capital, names proper case
            normalizeUserNames(dataObj);

            /* =========================================================
               BASIC VALIDATION
            ========================================================= */
            const basicSchema = Joi.object({
                user_id: Joi.number().integer().required(),
            });

            const { error: basicError } = basicSchema.validate({
                user_id: dataObj.user_id,
            });

            if (basicError) {
                return next(basicError);
            }

            /* =========================================================
               CHECK PARTNER EXISTS
            ========================================================= */
            const checkPartner = await getData(
                `
            SELECT *
            FROM users
            WHERE user_id = '${dataObj.user_id}'
            AND user_type = 'PARTNER'
            AND is_deleted = 0
            `,
                next
            );

            if (!checkPartner.length) {
                return next(CustomErrorHandler.notFound("Partner not found"));
            }

            /* =========================================================
               CHECK REQUEST TYPE
            ========================================================= */
            const hasProfileData =
                dataObj.first_name !== undefined ||
                dataObj.last_name !== undefined ||
                dataObj.email !== undefined ||
                dataObj.phone_number !== undefined ||
                dataObj.business_type !== undefined;

            // KYC request = any KYC file OR a KYC number
            // (numbers alone must also be saved when no new file is picked)
            const hasKycData =
                KYC_FILES.some(({ file }) => req.files?.[file]?.length > 0) ||
                dataObj.aadharNumber !== undefined ||
                dataObj.panNumber !== undefined;

            /* =========================================================
               PROFILE + BUSINESS DETAILS
            ========================================================= */
            if (hasProfileData) {
                /* ------------------ Validation ------------------ */
                const partnerSchema = Joi.object({
                    user_id: Joi.number().integer().required(),

                    first_name: Joi.string().required(),
                    middle_name: Joi.string().allow(""),
                    last_name: Joi.string().required(),

                    email: Joi.string().email().required(),
                    phone_number: Joi.string().required(),
                    whatsapp_number: Joi.string().required(),

                    state: Joi.string().required(),
                    contry: Joi.string().required(),
                    city: Joi.string().required(),
                    address: Joi.string().required(),
                    zipcode: Joi.string().required(),

                    profile: Joi.string().allow("").optional(),

                    business_type: Joi.string().required(),
                    gst_compliant: Joi.string().allow(""),
                    gst_number: Joi.string().allow(""),
                });

                const { error } = partnerSchema.validate(dataObj, {
                    abortEarly: false,
                    allowUnknown: false,
                });

                if (error) {
                    console.log("JOI ERROR:", error.details);
                    return next(error);
                }

                /* ------------- Duplicate email / phone ------------- */
                const duplicateUser = await getData(
                    `
                SELECT user_id
                FROM users
                WHERE (
                    email = '${dataObj.email}'
                    OR phone_number = '${dataObj.phone_number}'
                )
                AND user_type = 'PARTNER'
                AND user_id != '${dataObj.user_id}'
                AND is_deleted = 0
                `,
                    next
                );

                if (duplicateUser.length > 0) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            "Email or phone number already exists"
                        )
                    );
                }

                /* ------------------ Update users ------------------ */
                const userData = {
                    first_name: dataObj.first_name,
                    middle_name: dataObj.middle_name,
                    last_name: dataObj.last_name,

                    email: dataObj.email,
                    phone_number: dataObj.phone_number,
                    whatsapp_number: dataObj.whatsapp_number,

                    state: dataObj.state,
                    contry: dataObj.contry,
                    city: dataObj.city,
                    address: dataObj.address,
                    zipcode: dataObj.zipcode,
                };

                if (req.files?.profile?.length > 0) {
                    userData.profile = req.files.profile[0].path;
                }

                await insertData(
                    `
                UPDATE users
                SET ?
                WHERE user_id = '${dataObj.user_id}'
                AND user_type = 'PARTNER'
                AND is_deleted = 0
                `,
                    userData,
                    next
                );

                /* ------------------ Financial data ------------------ */
                const isIndividual = dataObj.business_type === "Individual";
                const gstCompliant = ["Yes", "No"].includes(dataObj.gst_compliant)
                    ? dataObj.gst_compliant
                    : null;

                const financialData = {
                    business_type: dataObj.business_type,
                    // never send '' to an ENUM column
                    gst_compliant: isIndividual ? null : gstCompliant,
                    gst_number:
                        !isIndividual && gstCompliant === "Yes"
                            ? dataObj.gst_number ?? ""
                            : "",
                    // KYC files / numbers / passwords if sent together
                    ...buildKycData(req, dataObj),
                };

                await saveFinancialDetails(dataObj.user_id, financialData, next);
            }

            /* =========================================================
               KYC ONLY
            ========================================================= */
            else if (hasKycData) {
                const kycData = buildKycData(req, dataObj);

                await saveFinancialDetails(dataObj.user_id, kycData, next);
            }

            /* =========================================================
               GET UPDATED PARTNER
               (file passwords are intentionally NOT returned here)
            ========================================================= */
            const updatedPartner = await getData(
                `
            SELECT
                u.*,

                p.partner_financial_id,
                p.business_type,

                p.aadhar_number,
                p.pan_number,
                p.gst_number,
                p.cin_number,

                p.gst_compliant,

                p.aadharcard_copy,
                p.pancard_copy,
                p.cmr_copy,
                p.stamp_signature,

                p.aadhar_status,
                p.pan_status,
                p.cmr_status,
                p.stamp_signature_status,

                p.franchise_agreement,

                p.is_deleted AS financial_is_deleted,

                p.franchise_upload_date,

                p.created_at AS financial_created_at,
                p.updated_on AS financial_updated_on

            FROM users u

            LEFT JOIN partner_financial_details p
                ON p.user_id = u.user_id
                AND p.is_deleted = 0

            WHERE u.user_id = '${dataObj.user_id}'
            AND u.user_type = 'PARTNER'
            AND u.is_deleted = 0
            `,
                next
            );

            /* =========================================================
               RESPONSE
            ========================================================= */
            return res.json({
                success: true,
                message: "Partner profile updated successfully",
                data: updatedPartner,
            });
        } catch (error) {
            next(error);
        }
    },
    // async PartnerProfileCreateUpdate(req, res, next) {
    //     try {

    //         /* =========================================================
    //            PREPARE DATA
    //         ========================================================= */

    //         let dataObj = { ...req.body };


    //         /* =========================================================
    //            BASIC VALIDATION
    //         ========================================================= */

    //         const basicSchema = Joi.object({
    //             user_id: Joi.number().integer().required()
    //         });

    //         const { error: basicError } = basicSchema.validate({
    //             user_id: dataObj.user_id
    //         });

    //         if (basicError) {
    //             return next(basicError);
    //         }


    //         /* =========================================================
    //            CHECK PARTNER EXISTS
    //         ========================================================= */

    //         const checkPartnerQuery = `
    //         SELECT *
    //         FROM users
    //         WHERE user_id = '${dataObj.user_id}'
    //         AND user_type = 'PARTNER'
    //         AND is_deleted = 0
    //     `;

    //         const checkPartner = await getData(
    //             checkPartnerQuery,
    //             next
    //         );

    //         if (!checkPartner.length) {
    //             return next(
    //                 CustomErrorHandler.notFound("Partner not found")
    //             );
    //         }


    //         /* =========================================================
    //            CHECK REQUEST TYPE
    //         ========================================================= */

    //         const hasProfileData =
    //             dataObj.first_name !== undefined ||
    //             dataObj.last_name !== undefined ||
    //             dataObj.email !== undefined ||
    //             dataObj.phone_number !== undefined ||
    //             dataObj.business_type !== undefined;

    //         const hasKycFiles =
    //             req.files?.aadharCard?.length > 0 ||
    //             req.files?.panCard?.length > 0 ||
    //             req.files?.cmr?.length > 0 ||
    //             req.files?.sealSignature?.length > 0;


    //         /* =========================================================
    //            PROFILE + BUSINESS DETAILS
    //         ========================================================= */

    //         if (hasProfileData) {

    //             /* ------------------ Validation ------------------ */

    //             const partnerSchema = Joi.object({

    //                 user_id: Joi.number().integer().required(),

    //                 first_name: Joi.string().required(),
    //                 middle_name: Joi.string().allow(""),
    //                 last_name: Joi.string().required(),

    //                 email: Joi.string().email().required(),
    //                 phone_number: Joi.string().required(),
    //                 whatsapp_number: Joi.string().required(),

    //                 state: Joi.string().required(),
    //                 contry: Joi.string().required(),
    //                 city: Joi.string().required(),
    //                 address: Joi.string().required(),
    //                 zipcode: Joi.string().required(),

    //                 profile: Joi.string().allow("").optional(),

    //                 business_type: Joi.string().required(),
    //                 gst_compliant: Joi.string().allow(""),
    //                 gst_number: Joi.string().allow("")

    //             });


    //             const { error } = partnerSchema.validate(
    //                 dataObj,
    //                 {
    //                     abortEarly: false,
    //                     allowUnknown: false
    //                 }
    //             );

    //             if (error) {
    //                 console.log("JOI ERROR:", error.details);
    //                 return next(error);
    //             }


    //             /* =====================================================
    //                DUPLICATE EMAIL / PHONE CHECK
    //             ===================================================== */

    //             const duplicateQuery = `
    //             SELECT user_id
    //             FROM users
    //             WHERE (
    //                 email = '${dataObj.email}'
    //                 OR phone_number = '${dataObj.phone_number}'
    //             )
    //             AND user_type = 'PARTNER'
    //             AND user_id != '${dataObj.user_id}'
    //             AND is_deleted = 0
    //         `;

    //             const duplicateUser = await getData(
    //                 duplicateQuery,
    //                 next
    //             );

    //             if (duplicateUser.length > 0) {
    //                 return next(
    //                     CustomErrorHandler.alreadyExist(
    //                         "Email or phone number already exists"
    //                     )
    //                 );
    //             }


    //             /* =====================================================
    //                UPDATE USERS TABLE
    //             ===================================================== */

    //             const userData = {

    //                 first_name: dataObj.first_name,
    //                 middle_name: dataObj.middle_name,
    //                 last_name: dataObj.last_name,

    //                 email: dataObj.email,
    //                 phone_number: dataObj.phone_number,
    //                 whatsapp_number: dataObj.whatsapp_number,

    //                 state: dataObj.state,
    //                 contry: dataObj.contry,
    //                 city: dataObj.city,
    //                 address: dataObj.address,
    //                 zipcode: dataObj.zipcode

    //             };


    //             /* ------------------ Profile Image ------------------ */

    //             if (req.files?.profile?.length > 0) {

    //                 const file = req.files.profile[0];

    //                 userData.profile = file.path;
    //             }


    //             const updateUserQuery = `
    //             UPDATE users
    //             SET ?
    //             WHERE user_id = '${dataObj.user_id}'
    //             AND user_type = 'PARTNER'
    //             AND is_deleted = 0
    //         `;

    //             await insertData(
    //                 updateUserQuery,
    //                 userData,
    //                 next
    //             );


    //             /* =====================================================
    //                CHECK FINANCIAL DETAILS
    //             ===================================================== */

    //             const checkFinancialQuery = `
    //             SELECT partner_financial_id
    //             FROM partner_financial_details
    //             WHERE user_id = '${dataObj.user_id}'
    //             AND is_deleted = 0
    //         `;

    //             const checkFinancial = await getData(
    //                 checkFinancialQuery,
    //                 next
    //             );


    //             /* =====================================================
    //                FINANCIAL DATA
    //             ===================================================== */

    //             // const financialData = {

    //             //     business_type: dataObj.business_type,
    //             //     gst_compliant: dataObj.gst_compliant,

    //             //     gst_number: dataObj.gst_number

    //             // };

    //             const isIndividual = dataObj.business_type === "Individual";
    //             const gstCompliant = ["Yes", "No"].includes(dataObj.gst_compliant) ? dataObj.gst_compliant : null;

    //             const financialData = {
    //                 business_type: dataObj.business_type,
    //                 // never send '' to an ENUM column
    //                 gst_compliant: isIndividual ? null : gstCompliant,
    //                 gst_number: (!isIndividual && gstCompliant === "Yes") ? (dataObj.gst_number ?? "") : ""
    //             };


    //             /* =====================================================
    //                KYC FILES IF SENT WITH PROFILE
    //             ===================================================== */

    //             /* ------------------ Aadhar ------------------ */

    //             if (req.files?.aadharCard?.length > 0) {

    //                 const file = req.files.aadharCard[0];

    //                 financialData.aadharcard_copy = file.path;

    //                 financialData.aadhar_status = "Pending";
    //             }


    //             /* ------------------ Aadhar Number ------------------ */

    //             if (dataObj.aadharNumber !== undefined) {

    //                 financialData.aadhar_number =
    //                     dataObj.aadharNumber;
    //             }


    //             /* ------------------ PAN ------------------ */

    //             if (req.files?.panCard?.length > 0) {

    //                 const file = req.files.panCard[0];

    //                 financialData.pancard_copy = file.path;

    //                 financialData.pan_status = "Pending";
    //             }


    //             /* ------------------ PAN Number ------------------ */

    //             if (dataObj.panNumber !== undefined) {

    //                 financialData.pan_number =
    //                     dataObj.panNumber;
    //             }


    //             /* ------------------ CMR ------------------ */

    //             if (req.files?.cmr?.length > 0) {

    //                 const file = req.files.cmr[0];

    //                 financialData.cmr_copy = file.path;

    //                 financialData.cmr_status = "Pending";
    //             }


    //             /* ------------------ Seal / Signature ------------------ */

    //             if (req.files?.sealSignature?.length > 0) {

    //                 const file = req.files.sealSignature[0];

    //                 financialData.stamp_signature = file.path;

    //                 financialData.stamp_signature_status =
    //                     "Pending";
    //             }


    //             /* =====================================================
    //                UPDATE / INSERT FINANCIAL DETAILS
    //             ===================================================== */

    //             if (checkFinancial.length > 0) {

    //                 const updateFinancialQuery = `
    //                 UPDATE partner_financial_details
    //                 SET ?
    //                 WHERE user_id = '${dataObj.user_id}'
    //                 AND is_deleted = 0
    //             `;

    //                 await insertData(
    //                     updateFinancialQuery,
    //                     financialData,
    //                     next
    //                 );

    //             } else {

    //                 financialData.user_id =
    //                     dataObj.user_id;

    //                 const insertFinancialQuery = `
    //                 INSERT INTO partner_financial_details
    //                 SET ?
    //             `;

    //                 await insertData(
    //                     insertFinancialQuery,
    //                     financialData,
    //                     next
    //                 );
    //             }

    //         }


    //         /* =========================================================
    //            KYC ONLY
    //         ========================================================= */

    //         else if (hasKycFiles) {

    //             /* =====================================================
    //                CHECK FINANCIAL DETAILS
    //             ===================================================== */

    //             const checkFinancialQuery = `
    //             SELECT partner_financial_id
    //             FROM partner_financial_details
    //             WHERE user_id = '${dataObj.user_id}'
    //             AND is_deleted = 0
    //         `;

    //             const checkFinancial = await getData(
    //                 checkFinancialQuery,
    //                 next
    //             );


    //             /* =====================================================
    //                KYC DATA
    //             ===================================================== */

    //             const kycData = {};


    //             /* ------------------ Aadhar Card ------------------ */

    //             if (req.files?.aadharCard?.length > 0) {

    //                 const file = req.files.aadharCard[0];

    //                 kycData.aadharcard_copy = file.path;

    //                 kycData.aadhar_status = "Pending";
    //             }


    //             /* ------------------ Aadhar Number ------------------ */

    //             if (dataObj.aadharNumber !== undefined) {

    //                 kycData.aadhar_number =
    //                     dataObj.aadharNumber;
    //             }


    //             /* ------------------ PAN Card ------------------ */

    //             if (req.files?.panCard?.length > 0) {

    //                 const file = req.files.panCard[0];

    //                 kycData.pancard_copy = file.path;

    //                 kycData.pan_status = "Pending";
    //             }


    //             /* ------------------ PAN Number ------------------ */

    //             if (dataObj.panNumber !== undefined) {

    //                 kycData.pan_number =
    //                     dataObj.panNumber;
    //             }


    //             /* ------------------ CMR ------------------ */

    //             if (req.files?.cmr?.length > 0) {

    //                 const file = req.files.cmr[0];

    //                 kycData.cmr_copy = file.path;

    //                 kycData.cmr_status = "Pending";
    //             }


    //             /* ------------------ Seal / Signature ------------------ */

    //             if (req.files?.sealSignature?.length > 0) {

    //                 const file = req.files.sealSignature[0];

    //                 kycData.stamp_signature = file.path;

    //                 kycData.stamp_signature_status =
    //                     "Pending";
    //             }


    //             /* =====================================================
    //                UPDATE / INSERT KYC
    //             ===================================================== */

    //             if (checkFinancial.length > 0) {

    //                 const updateFinancialQuery = `
    //                 UPDATE partner_financial_details
    //                 SET ?
    //                 WHERE user_id = '${dataObj.user_id}'
    //                 AND is_deleted = 0
    //             `;

    //                 await insertData(
    //                     updateFinancialQuery,
    //                     kycData,
    //                     next
    //                 );

    //             } else {

    //                 kycData.user_id =
    //                     dataObj.user_id;

    //                 const insertFinancialQuery = `
    //                 INSERT INTO partner_financial_details
    //                 SET ?
    //             `;

    //                 await insertData(
    //                     insertFinancialQuery,
    //                     kycData,
    //                     next
    //                 );
    //             }

    //         }


    //         /* =========================================================
    //            GET UPDATED PARTNER
    //         ========================================================= */

    //         const updatedPartnerQuery = `
    //         SELECT

    //             u.*,

    //             p.partner_financial_id,
    //             p.business_type,

    //             p.aadhar_number,
    //             p.pan_number,
    //             p.gst_number,
    //             p.cin_number,

    //             p.gst_compliant,

    //             p.aadharcard_copy,
    //             p.pancard_copy,
    //             p.cmr_copy,
    //             p.stamp_signature,

    //             p.aadhar_status,
    //             p.pan_status,
    //             p.cmr_status,
    //             p.stamp_signature_status,

    //             p.franchise_agreement,

    //             p.is_deleted AS financial_is_deleted,

    //             p.franchise_upload_date,

    //             p.created_at AS financial_created_at,
    //             p.updated_on AS financial_updated_on

    //         FROM users u

    //         LEFT JOIN partner_financial_details p
    //             ON p.user_id = u.user_id
    //             AND p.is_deleted = 0

    //         WHERE u.user_id = '${dataObj.user_id}'
    //         AND u.user_type = 'PARTNER'
    //         AND u.is_deleted = 0
    //     `;

    //         const updatedPartner = await getData(
    //             updatedPartnerQuery,
    //             next
    //         );


    //         /* =========================================================
    //            RESPONSE
    //         ========================================================= */

    //         return res.json({

    //             success: true,

    //             message: "Partner profile updated successfully",

    //             data: updatedPartner

    //         });

    //     } catch (error) {

    //         next(error);

    //     }
    // },
    // async PartnerKycUpdate(req, res, next) {
    //     try {
    //         const dataObj = { ...req.body };
    //         const files = req.files || {};
    //         const AADHAR_REGEX = /^[0-9]{12}$/;
    //         const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
    //         const hasFile = (name) => files[name]?.length > 0;
    //         const isAdmin =
    //             dataObj.is_admin === "1" ||
    //             dataObj.is_admin === 1 ||
    //             dataObj.is_admin === true ||
    //             dataObj.is_admin === "true";
    //         const fileStatus = isAdmin ? "Verified" : "Pending";
    //         const { error } = Joi.object({
    //             user_id: Joi.number().integer().required(),
    //             aadharNumber: Joi.string().pattern(AADHAR_REGEX),
    //             panNumber: Joi.string().pattern(PAN_REGEX),
    //         }).validate(
    //             {
    //                 user_id: dataObj.user_id,
    //                 aadharNumber: dataObj.aadharNumber,
    //                 panNumber: dataObj.panNumber,
    //             },
    //             { abortEarly: false }
    //         );
    //         if (error) return next(error);
    //         const checkPartner = await getData(
    //             `SELECT user_id
    //                 FROM users
    //                 WHERE user_id = '${dataObj.user_id}'
    //                 AND user_type = 'PARTNER'
    //                 AND is_deleted = 0`,
    //             next
    //         );

    //         if (!checkPartner.length) {
    //             return next(CustomErrorHandler.notFound("Partner not found"));
    //         }

    //         const kycData = {};

    //         if (hasFile("aadharCard")) {
    //             kycData.aadharcard_copy = files.aadharCard[0].path;
    //             kycData.aadhar_status = fileStatus;
    //         }

    //         if (dataObj.aadharNumber !== undefined) {
    //             kycData.aadhar_number = dataObj.aadharNumber;
    //         }

    //         if (hasFile("panCard")) {
    //             kycData.pancard_copy = files.panCard[0].path;
    //             kycData.pan_status = fileStatus;
    //         }

    //         if (dataObj.panNumber !== undefined) {
    //             kycData.pan_number = dataObj.panNumber;
    //         }

    //         if (hasFile("cmr")) {
    //             kycData.cmr_copy = files.cmr[0].path;
    //             kycData.cmr_status = fileStatus;
    //         }

    //         if (hasFile("sealSignature")) {
    //             kycData.stamp_signature = files.sealSignature[0].path;
    //             kycData.stamp_signature_status = fileStatus;
    //         }

    //         if (Object.keys(kycData).length === 0) {
    //             return res.status(400).json({
    //                 success: false,
    //                 message: "No KYC data provided",
    //             });
    //         }

    //         const existing = await getData(
    //             `SELECT partner_financial_id
    //                 FROM partner_financial_details
    //                 WHERE user_id = '${dataObj.user_id}'
    //                 AND is_deleted = 0`,
    //             next
    //         );

    //         if (existing.length > 0) {
    //             await insertData(
    //                 `UPDATE partner_financial_details
    //                     SET ?
    //                     WHERE user_id = '${dataObj.user_id}'
    //                     AND is_deleted = 0`,
    //                 kycData,
    //                 next
    //             );
    //         } else {
    //             await insertData(
    //                 `INSERT INTO partner_financial_details SET ?`,
    //                 { ...kycData, user_id: dataObj.user_id },
    //                 next
    //             );
    //         }

    //         const updated = await getData(
    //             `SELECT
    //                     u.user_id,
    //                     p.partner_financial_id,

    //                     p.aadhar_number,
    //                     p.pan_number,

    //                     p.aadharcard_copy,
    //                     p.pancard_copy,
    //                     p.cmr_copy,
    //                     p.stamp_signature,

    //                     p.aadhar_status,
    //                     p.pan_status,
    //                     p.cmr_status,
    //                     p.stamp_signature_status

    //                 FROM users u
    //                 LEFT JOIN partner_financial_details p
    //                     ON p.user_id = u.user_id
    //                     AND p.is_deleted = 0
    //                 WHERE u.user_id = '${dataObj.user_id}'
    //                 AND u.user_type = 'PARTNER'
    //                 AND u.is_deleted = 0`,
    //             next
    //         );

    //         return res.json({
    //             success: true,
    //             message: "KYC details updated successfully",
    //             data: updated,
    //         });
    //     } catch (error) {
    //         next(error);
    //     }
    // },
    async PartnerKycUpdate(req, res, next) {
        try {
            const dataObj = { ...req.body };
            const files = req.files || {};
            const AADHAR_REGEX = /^[0-9]{12}$/;
            const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
            const hasFile = (name) => files[name]?.length > 0;
            const isAdmin =
                dataObj.is_admin === "1" ||
                dataObj.is_admin === 1 ||
                dataObj.is_admin === true ||
                dataObj.is_admin === "true";
            const fileStatus = isAdmin ? "Verified" : "Pending";
            const { error } = Joi.object({
                user_id: Joi.number().integer().required(),
                aadharNumber: Joi.string().pattern(AADHAR_REGEX),
                panNumber: Joi.string().pattern(PAN_REGEX),
            }).validate(
                {
                    user_id: dataObj.user_id,
                    aadharNumber: dataObj.aadharNumber,
                    panNumber: dataObj.panNumber,
                },
                { abortEarly: false }
            );
            if (error) return next(error);
            const checkPartner = await getData(
                `SELECT user_id
                    FROM users
                    WHERE user_id = '${dataObj.user_id}'
                    AND user_type = 'PARTNER'
                    AND is_deleted = 0`,
                next
            );

            if (!checkPartner.length) {
                return next(CustomErrorHandler.notFound("Partner not found"));
            }

            const kycData = {};

            if (hasFile("aadharCard")) {
                kycData.aadharcard_copy = files.aadharCard[0].path;
                kycData.aadhar_status = fileStatus;
                kycData.aadhar_password = dataObj.aadharPassword || null; // optional
            }

            if (dataObj.aadharNumber !== undefined) {
                kycData.aadhar_number = dataObj.aadharNumber;
            }

            if (hasFile("panCard")) {
                kycData.pancard_copy = files.panCard[0].path;
                kycData.pan_status = fileStatus;
                kycData.pan_password = dataObj.panPassword || null; // optional
            }

            if (dataObj.panNumber !== undefined) {
                kycData.pan_number = dataObj.panNumber;
            }

            if (hasFile("cmr")) {
                kycData.cmr_copy = files.cmr[0].path;
                kycData.cmr_status = fileStatus;
                kycData.cmr_password = dataObj.cmrPassword || null; // optional
            }

            if (hasFile("sealSignature")) {
                kycData.stamp_signature = files.sealSignature[0].path;
                kycData.stamp_signature_status = fileStatus;
                kycData.stamp_signature_password = dataObj.sealPassword || null; // optional
            }

            if (Object.keys(kycData).length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "No KYC data provided",
                });
            }

            const existing = await getData(
                `SELECT partner_financial_id
                    FROM partner_financial_details
                    WHERE user_id = '${dataObj.user_id}'
                    AND is_deleted = 0`,
                next
            );

            if (existing.length > 0) {
                await insertData(
                    `UPDATE partner_financial_details
                        SET ?
                        WHERE user_id = '${dataObj.user_id}'
                        AND is_deleted = 0`,
                    kycData,
                    next
                );
            } else {
                await insertData(
                    `INSERT INTO partner_financial_details SET ?`,
                    { ...kycData, user_id: dataObj.user_id },
                    next
                );
            }

            const updated = await getData(
                `SELECT
                        u.user_id,
                        p.partner_financial_id,

                        p.aadhar_number,
                        p.pan_number,

                        p.aadharcard_copy,
                        p.pancard_copy,
                        p.cmr_copy,
                        p.stamp_signature,

                        p.aadhar_status,
                        p.pan_status,
                        p.cmr_status,
                        p.stamp_signature_status

                    FROM users u
                    LEFT JOIN partner_financial_details p
                        ON p.user_id = u.user_id
                        AND p.is_deleted = 0
                    WHERE u.user_id = '${dataObj.user_id}'
                    AND u.user_type = 'PARTNER'
                    AND u.is_deleted = 0`,
                next
            );

            return res.json({
                success: true,
                message: "KYC details updated successfully",
                data: updated,
            });
        } catch (error) {
            next(error);
        }
    },

    async createPartnerAdmin(req, res, next) {
        try {
            // ------------------ Validation ------------------
            const schema = Joi.object({
                user_id: Joi.number().integer().optional(),

                username: Joi.string().when('user_id', {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required()
                }),

                first_name: Joi.string().required(),
                middle_name: Joi.string().allow("").optional(),
                last_name: Joi.string().required(),

                email: Joi.string().email().required(),
                phone_number: Joi.string().required(),
                whatsapp_number: Joi.string().allow("").optional(),

                address: Joi.string().required(),
                zipcode: Joi.string().required(),
                city: Joi.string().required(),
                state: Joi.string().required(),
                contry: Joi.string().required(),

                business_type: Joi.string().required(),
                gst_compliant: Joi.string().allow("").optional(),
                gst_number: Joi.string().allow("").optional(),

                profile: Joi.string().allow("").optional(),
                created_id: Joi.number().integer().optional(),
            });

            const dataObj = { ...req.body };
            // Text case (2026-12-10): username first letter capital, names proper case
            normalizeUserNames(dataObj);

            const { error } = schema.validate(dataObj, { abortEarly: false, allowUnknown: false });
            if (error) return next(error);

            const isUpdate = !!dataObj.user_id;
            const condition = isUpdate ? ` AND user_id != '${dataObj.user_id}'` : "";

            // ------------------ Update: partner must exist ------------------
            if (isUpdate) {
                const exist = await getData(
                    `SELECT user_id FROM users
                 WHERE user_id='${dataObj.user_id}' AND user_type='PARTNER' AND is_deleted=0`,
                    next
                );
                if (!exist.length) {
                    return next(CustomErrorHandler.notFound("Partner not found"));
                }
            }

            // ------------------ Duplicate Email / Phone / WhatsApp ------------------
            const hasWhatsapp = !!dataObj.whatsapp_number?.trim();

            const duplicateData = await getData(`
            SELECT user_id, email, phone_number, whatsapp_number, is_deleted, is_verified
            FROM users
            WHERE user_type='PARTNER'
            ${condition}
            AND (
                email='${dataObj.email}'
                OR phone_number='${dataObj.phone_number}'
                OR whatsapp_number='${dataObj.phone_number}'
                ${hasWhatsapp ? `
                    OR phone_number='${dataObj.whatsapp_number}'
                    OR whatsapp_number='${dataObj.whatsapp_number}'` : ""}
            )
        `, next);

            const verifiedDuplicate = duplicateData.find(
                (row) => row.is_deleted == '0' && row.is_verified == 1
            );

            if (verifiedDuplicate) {
                const emailExists = verifiedDuplicate.email == dataObj.email;
                const phoneExists =
                    verifiedDuplicate.phone_number == dataObj.phone_number ||
                    verifiedDuplicate.whatsapp_number == dataObj.phone_number;
                const whatsappExists = hasWhatsapp
                    ? (verifiedDuplicate.phone_number == dataObj.whatsapp_number ||
                        verifiedDuplicate.whatsapp_number == dataObj.whatsapp_number)
                    : false;

                const found = [];
                if (emailExists) found.push("Email");
                if (phoneExists) found.push("Phone number");
                if (whatsappExists) found.push("WhatsApp number");

                if (found.length) {
                    return next(
                        CustomErrorHandler.alreadyExist(
                            `${found.join(" and ")} already ${found.length > 1 ? "exist" : "exists"}`
                        )
                    );
                }
            }

            // ------------------ Duplicate Username (create only if sent) ------------------
            if (dataObj.username) {
                const usernameCheck = await getData(
                    `SELECT user_id, is_deleted, is_verified FROM users
                 WHERE username='${dataObj.username}' ${condition}`,
                    next
                );
                const verifiedUsernameDuplicate = usernameCheck.find(
                    (row) => row.is_deleted == '0' && row.is_verified == 1
                );
                if (verifiedUsernameDuplicate) {
                    return next(
                        CustomErrorHandler.alreadyExist(`${dataObj.username} Username already exists`)
                    );
                }
            }

            // ------------------ Split data: users table / financial table ------------------
            const userData = {
                first_name: dataObj.first_name,
                middle_name: dataObj.middle_name ?? "",
                last_name: dataObj.last_name,
                email: dataObj.email,
                phone_number: dataObj.phone_number,
                whatsapp_number: dataObj.whatsapp_number ?? "",
                address: dataObj.address,
                zipcode: dataObj.zipcode,
                city: dataObj.city,
                state: dataObj.state,
                contry: dataObj.contry,
                created_id: dataObj.created_id || null
            };

            if (req.files?.profile?.length > 0) {
                userData.profile = req.files.profile[0].path;
            }

            const isIndividual = dataObj.business_type === "Individual";
            const gstCompliant = ["Yes", "No"].includes(dataObj.gst_compliant) ? dataObj.gst_compliant : null;

            const financialData = {
                business_type: dataObj.business_type,
                // never send '' to an ENUM column
                gst_compliant: isIndividual ? null : gstCompliant,
                gst_number: (!isIndividual && gstCompliant === "Yes") ? (dataObj.gst_number ?? "") : ""
            };

            // ------------------ Insert / Update users ------------------
            let partnerId;

            if (isUpdate) {
                await insertData(
                    `UPDATE users SET ? WHERE user_id='${dataObj.user_id}' AND user_type='PARTNER' AND is_deleted=0`,
                    userData,
                    next
                );
                partnerId = dataObj.user_id;
            } else {
                userData.username = dataObj.username;
                userData.user_type = 'PARTNER';
                userData.password = md5(String(dataObj.phone_number).trim()); // password = mobile number
                userData.is_deleted = 0;
                userData.is_verified = 1; // admin-created -> no OTP

                // Re-use a soft-deleted OR unverified (abandoned self-signup) partner row
                const reusable = duplicateData.find(
                    (row) => row.is_deleted != '0' || row.is_verified == 0
                );

                if (reusable) {
                    await insertData(
                        `UPDATE users SET ? WHERE user_id='${reusable.user_id}'`,
                        userData,
                        next
                    );
                    partnerId = reusable.user_id;
                } else {
                    const result = await insertData(`INSERT INTO users SET ?`, userData, next);
                    partnerId = result.insertId;
                }
            }

            // ------------------ Upsert partner_financial_details ------------------
            const checkFinancial = await getData(
                `SELECT partner_financial_id FROM partner_financial_details
             WHERE user_id='${partnerId}' AND is_deleted=0`,
                next
            );

            if (checkFinancial.length > 0) {
                await insertData(
                    `UPDATE partner_financial_details SET ? WHERE user_id='${partnerId}' AND is_deleted=0`,
                    financialData,
                    next
                );
            } else {
                financialData.user_id = partnerId;
                await insertData(`INSERT INTO partner_financial_details SET ?`, financialData, next);
            }

            // ------------------ Response ------------------
            const partner = await getData(`
                SELECT u.user_id, u.username, u.first_name, u.middle_name, u.last_name,
                    u.email, u.phone_number, u.whatsapp_number, u.address, u.zipcode,
                    u.city, u.state, u.contry, u.profile,
                    p.partner_financial_id, p.business_type, p.gst_compliant, p.gst_number
                FROM users u
                LEFT JOIN partner_financial_details p
                    ON p.user_id = u.user_id AND p.is_deleted = 0
                WHERE u.user_id='${partnerId}' AND u.user_type='PARTNER'
            `, next);

            return res.json({
                success: true,
                message: isUpdate ? "Partner updated successfully" : "Partner created successfully",
                data: partner[0] || { user_id: partnerId }
            });

        } catch (error) {
            next(error);
        }
    },
    async updatePartnerKycStatus(req, res, next) {
        try {
            const { user_id, document_type, status } = req.body;
            const basicSchema = Joi.object({
                user_id: Joi.number().integer().required(),

                document_type: Joi.string()
                    .valid(
                        "aadhar",
                        "pan",
                        "cmr",
                        "stamp_signature"
                    )
                    .required(),

                status: Joi.string()
                    .valid(
                        "Pending",
                        "Verified",
                        "Rejected"
                    )
                    .required(),
            });


            const { error } = basicSchema.validate(req.body, {
                abortEarly: false,
                allowUnknown: false,
            });

            if (error) {
                return next(error);
            }
            const checkPartnerQuery = `
            SELECT user_id
            FROM users
            WHERE user_id = '${user_id}'
            AND user_type = 'PARTNER'
            AND is_deleted = 0
        `;

            const partner = await getData(
                checkPartnerQuery,
                next
            );

            if (!partner.length) {
                return next(
                    CustomErrorHandler.notFound(
                        "Partner not found"
                    )
                );
            }

            const statusFieldMap = {
                aadhar: "aadhar_status",
                pan: "pan_status",
                cmr: "cmr_status",
                stamp_signature: "stamp_signature_status",
            };

            const statusField =
                statusFieldMap[document_type];

            const checkFinancialQuery = `
            SELECT partner_financial_id
            FROM partner_financial_details
            WHERE user_id = '${user_id}'
            AND is_deleted = 0
        `;

            const financialDetails = await getData(
                checkFinancialQuery,
                next
            );

            if (!financialDetails.length) {
                return next(
                    CustomErrorHandler.notFound(
                        "Partner KYC details not found"
                    )
                );
            }

            const updateKycQuery = `
            UPDATE partner_financial_details
            SET ${statusField} = ?
            WHERE user_id = '${user_id}'
            AND is_deleted = 0
        `;

            await insertData(
                updateKycQuery,
                [status],
                next
            );

            return res.json({
                success: true,

                message:
                    `${document_type} document status updated successfully`,

                data: {
                    user_id,
                    document_type,
                    status,
                },
            });


        } catch (error) {

            next(error);

        }
    },
    async getPartnersFinancialInfo(req, res, next) {
        try {
            /* ------------------ Validation ------------------ */
            const financialSchema = Joi.object({
                partner_financial_id: Joi.number().integer(),
                user_id: Joi.number().integer(),
                business_type: Joi.string(),
                business_name: Joi.string(),
                contact_phone: Joi.string(),
                pan_number: Joi.string(),
                gst_number: Joi.string(),
                cin_number: Joi.string(),
                company_website: Joi.string(),
                gst_compliant: Joi.string(),
                city: Joi.string(),
                state: Joi.string(),
                country: Joi.string(),
                postcode: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });
            const { error } = financialSchema.validate(req.query);
            if (error) {
                return next(error);
            }
            /* ------------------ Base Query ------------------ */
            let query = `
                    SELECT 
                        pfd.*,

                        pbi.partner_bank_id,
                        pbi.bank_account_name,
                        pbi.bank_account_number,
                        pbi.account_type,
                        pbi.bank_name,
                        pbi.neft_code,
                        pbi.swift_code,
                        pbi.micr_code,
                        pbi.bank_branch_address

                    FROM partner_financial_details pfd

                    LEFT JOIN partner_bank_information pbi
                        ON pbi.user_id = pfd.user_id

                    WHERE pfd.is_deleted = 0
                `;
            let cond = '';
            let page = { pageQuery: '' };
            /* ------------------ Filters ------------------ */
            if (req.query.partner_financial_id) {
                cond += ` AND partner_financial_id = '${req.query.partner_financial_id}'`;
            }
            if (req.query.user_id) {
                cond += ` AND pfd.user_id = '${req.query.user_id}'`;
            }
            if (req.query.business_type) {
                cond += ` AND business_type LIKE '%${req.query.business_type}%'`;
            }
            if (req.query.business_name) {
                cond += ` AND business_name LIKE '%${req.query.business_name}%'`;
            }
            if (req.query.contact_phone) {
                cond += ` AND contact_phone LIKE '%${req.query.contact_phone}%'`;
            }
            if (req.query.pan_number) {
                cond += ` AND pan_number LIKE '%${req.query.pan_number}%'`;
            }
            if (req.query.gst_number) {
                cond += ` AND gst_number LIKE '%${req.query.gst_number}%'`;
            }
            if (req.query.cin_number) {
                cond += ` AND cin_number LIKE '%${req.query.cin_number}%'`;
            }
            if (req.query.company_website) {
                cond += ` AND company_website LIKE '%${req.query.company_website}%'`;
            }
            if (req.query.gst_compliant) {
                cond += ` AND gst_compliant = '${req.query.gst_compliant}'`;
            }
            if (req.query.city) {
                cond += ` AND city LIKE '%${req.query.city}%'`;
            }
            if (req.query.state) {
                cond += ` AND state LIKE '%${req.query.state}%'`;
            }
            if (req.query.country) {
                cond += ` AND country LIKE '%${req.query.country}%'`;
            }
            if (req.query.postcode) {
                cond += ` AND postcode LIKE '%${req.query.postcode}%'`;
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
            /* ------------------ Get Data ------------------ */
            const financialInfo = await getData(query, next);
            financialInfo.forEach((item) => {
                item.bankinfo = {
                    partner_bank_id: item.partner_bank_id || "",
                    bank_account_name: item.bank_account_name || "",
                    bank_account_number: item.bank_account_number || "",
                    account_type: item.account_type || "",
                    bank_name: item.bank_name || "",
                    neft_code: item.neft_code || "",
                    swift_code: item.swift_code || "",
                    micr_code: item.micr_code || "",
                    bank_branch_address: item.bank_branch_address || ""
                };
            });
            /* ------------------ Response ------------------ */
            return res.json({
                success: true,
                message: "Partner financial info fetched successfully",
                total_records: page.total_rec ?? financialInfo.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: financialInfo.length,
                data: financialInfo
            });

        } catch (error) {

            next(error);

        }

    },
    async updatePartnerFinancialInformation(req, res, next) {
        try {
            /* ------------------ Validation Schema ------------------ */
            const financialSchema = Joi.object({
                partner_financial_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().required(),
                type: Joi.string()
                    .valid("financial", "address")
                    .required(),
                business_type: Joi.when("type", {
                    is: "financial",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),
                business_name: Joi.when("type", {
                    is: "financial",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),

                contact_phone: Joi.when("type", {
                    is: "financial",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),
                pan_number: Joi.when("type", {
                    is: "financial",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),
                gst_number: Joi.string().allow('').optional(),
                cin_number: Joi.string().allow('').optional(),
                company_website: Joi.string().allow('').optional(),
                franchise_upload_date: Joi.string().allow('').optional(),
                gst_compliant: Joi.string()
                    .valid('Yes', 'No')
                    .allow('')
                    .optional(),

                company_logo: Joi.string().allow('').optional(),
                aadharcard_copy: Joi.string().allow('').optional(),
                pancard_copy: Joi.string().allow('').optional(),
                cmr_copy: Joi.string().allow('').optional(),
                cancelled_cheque: Joi.string().allow('').optional(),
                franchise_agreement: Joi.string().allow('').optional(),
                stamp_signature: Joi.string().allow('').optional(),

                /* ------------------ Address ------------------ */
                address_line_1: Joi.when("type", {
                    is: "address",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),

                address_line_2: Joi.string().allow('').optional(),
                city: Joi.when("type", {
                    is: "address",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),

                state: Joi.when("type", {
                    is: "address",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),
                country: Joi.when("type", {
                    is: "address",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                }),

                postcode: Joi.when("type", {
                    is: "address",
                    then: Joi.string().required(),
                    otherwise: Joi.string().allow("").optional()
                })
            });

            /* ------------------ Prepare Data ------------------ */
            let dataObj = { ...req.body };


            if (!["financial", "address"].includes(dataObj.type)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid type. Allowed values: financial, address"
                });
            }

            /* ------------------ Handle File Upload ------------------ */

            if (req.files?.company_logo?.length > 0) {
                const file = req.files.company_logo[0];
                dataObj.company_logo = file.path;
            }

            if (req.files?.aadharcard_copy?.length > 0) {
                const file = req.files.aadharcard_copy[0];
                dataObj.aadharcard_copy = file.path;
            }

            if (req.files?.pancard_copy?.length > 0) {
                const file = req.files.pancard_copy[0];
                dataObj.pancard_copy = file.path;
            }

            if (req.files?.cmr_copy?.length > 0) {
                const file = req.files.cmr_copy[0];
                dataObj.cmr_copy = file.path;
            }

            if (req.files?.cancelled_cheque?.length > 0) {
                const file = req.files.cancelled_cheque[0];
                dataObj.cancelled_cheque = file.path;
            }

            if (req.files?.franchise_agreement?.length > 0) {
                const file = req.files.franchise_agreement[0];
                dataObj.franchise_agreement = file.path;
            }

            if (req.files?.stamp_signature?.length > 0) {
                const file = req.files.stamp_signature[0];
                dataObj.stamp_signature = file.path;
            }

            console.log(JSON.stringify(dataObj, null, 4));

            /* ------------------ Validate ------------------ */
            const { error } = financialSchema.validate(dataObj);

            if (error) {
                return next(error);
            }
            delete dataObj.type;
            /* ------------------ Check Existing ------------------ */
            const checkQuery = `
                SELECT partner_financial_id
                FROM partner_financial_details
                WHERE user_id = ${dataObj.user_id}
                AND is_deleted = 0
            `;

            const exists = await getData(checkQuery, next);

            /* ------------------ Insert / Update ------------------ */

            let query = '';

            if (exists.length > 0) {

                dataObj.updated_on = new Date();

                query = `
                    UPDATE partner_financial_details 
                    SET ? 
                    WHERE user_id = ${dataObj.user_id}
                `;

                dataObj.partner_financial_id = exists[0].partner_financial_id;

            } else {

                dataObj.created_at = new Date();

                query = `INSERT INTO partner_financial_details SET ?`;

            }

            const result = await insertData(query, dataObj, next);

            if (result.insertId) {
                dataObj.partner_financial_id = result.insertId;
            }

            /* ------------------ Get Latest Data ------------------ */

            const getQuery = `
                SELECT 
                    pfd.*,

                    pbi.partner_bank_id,
                    pbi.bank_account_name,
                    pbi.bank_account_number,
                    pbi.account_type,
                    pbi.bank_name,
                    pbi.neft_code,
                    pbi.swift_code,
                    pbi.micr_code,
                    pbi.bank_branch_address

                FROM partner_financial_details pfd

                LEFT JOIN partner_bank_information pbi
                    ON pbi.user_id = pfd.user_id

                WHERE pfd.partner_financial_id = ${dataObj.partner_financial_id}
            `;

            const latestData = await getData(getQuery, next);
            latestData.forEach((item) => {
                item.bankinfo = {

                    partner_bank_id: item.partner_bank_id || "",
                    bank_account_name: item.bank_account_name || "",
                    bank_account_number: item.bank_account_number || "",
                    account_type: item.account_type || "",
                    bank_name: item.bank_name || "",
                    neft_code: item.neft_code || "",
                    swift_code: item.swift_code || "",
                    micr_code: item.micr_code || "",
                    bank_branch_address: item.bank_branch_address || ""
                };
            });
            return res.json({
                success: true,
                message: exists.length > 0
                    ? 'Partner financial information updated successfully'
                    : 'Partner financial information added successfully',
                data: latestData,
            });

        } catch (error) {

            next(error);

        }
    },
    async updateFranchiseAgreement(req, res, next) {
        try {
            const schema = Joi.object({
                user_id: Joi.number().integer().required(),
                franchise_upload_date: Joi.string().allow("").optional(),
                franchise_agreement: Joi.string()
                    .allow("")
                    .optional(),
                franchise_status: Joi.string().valid("Pending", "Verified", "Rejected").required()
            });

            const dataObj = { ...req.body };

            if (req.files?.franchise_agreement?.length > 0) {
                const file = req.files.franchise_agreement[0];
                dataObj.franchise_agreement = file.path;
            }

            const { error } = schema.validate(dataObj);
            if (error) {
                return next(error);
            }

            const checkQuery = `SELECT partner_financial_id, franchise_agreement FROM partner_financial_details WHERE user_id = ${dataObj.user_id} AND is_deleted = 0`;

            const existingData = await getData(checkQuery, next);

            if (!existingData.length) {
                return res.status(404).json({
                    success: false,
                    message: "Partner financial information not found"
                });
            }

            const updateData = {
                franchise_status: dataObj.franchise_status,
                updated_on: new Date()
            };

            if (dataObj.franchise_upload_date) {
                updateData.franchise_upload_date = dataObj.franchise_upload_date;
            }

            if (dataObj.franchise_agreement) {
                updateData.franchise_agreement = dataObj.franchise_agreement;
            }

            const updateQuery = `UPDATE partner_financial_details SET ? WHERE user_id = ${dataObj.user_id} AND is_deleted = 0`;

            await insertData(updateQuery, updateData, next);

            const getQuery = `SELECT partner_financial_id, user_id, franchise_agreement, franchise_upload_date, franchise_status, updated_on FROM partner_financial_details WHERE user_id = ${dataObj.user_id} AND is_deleted = 0`;

            const latestData = await getData(getQuery, next);

            return res.json({
                success: true,
                message: "Franchise Agreement updated successfully",
                data: latestData
            });
        } catch (error) {
            next(error);
        }
    },
    async updatePartnerBankInformation(req, res, next) {
        try {

            /* ------------------ Validation ------------------ */

            const bankSchema = Joi.object({

                partner_bank_id:
                    Joi.number()
                        .integer()
                        .optional(),

                user_id:
                    Joi.number()
                        .integer()
                        .required(),

                bank_account_name:
                    Joi.string()
                        .allow("")
                        .optional(),

                bank_account_number:
                    Joi.string()
                        .allow("")
                        .optional(),

                account_type:
                    Joi.string()
                        .allow("")
                        .optional(),

                bank_name:
                    Joi.string()
                        .allow("")
                        .optional(),

                neft_code:
                    Joi.string()
                        .allow("")
                        .optional(),

                bank_branch_address:
                    Joi.string()
                        .allow("")
                        .optional(),

                status:
                    Joi.string()
                        .valid("Active", "Inactive")
                        .optional(),

                set_as_default:
                    Joi.string()
                        .valid("Yes", "No")
                        .optional(),
                verification_status: Joi.string().valid("Pending", "Verified", "Rejected").optional(),
                bank_document_password: Joi.string().allow("").optional(),

            });


            /* ------------------ Request Data ------------------ */

            let dataObj = {
                ...req.body
            };
            // Text case (2026-12-10): holder name, account type, bank name and branch upper case
            normalizePartnerBank(dataObj);


            /* ------------------ Validate ------------------ */

            const { error } =
                bankSchema.validate(dataObj);

            if (error) {
                return next(error);
            }

            /* ------------------ ROLE CHECK (permission enforcement) ------------------ */
            const bankActor = await refundHelper.getActor(req.user?._id, next);
            if (!bankActor) {
                return; // getActor already sends 401 if missing
            }

            const isAdmin = bankActor.user_type === 'ADMIN';
            const isOwnPartner = Number(bankActor.user_id) === Number(dataObj.user_id);

            // ADMIN can manage any partner's banks; PARTNER can only manage their own
            if (!isAdmin && !isOwnPartner) {
                return next(new CustomErrorHandler(403, "You are not allowed to manage this partner's bank information"));
            }

            // If not ADMIN and trying to manage own bank, PARTNER verification lock applies
            // (This is enforced by backend checks during update if needed; frontend also gates this)

            /* =====================================================
               BANK DOCUMENT
            ===================================================== */

            if (req.files?.bank_document && req.files.bank_document.length > 0) {

                const file = req.files.bank_document[0];


                dataObj.bank_document = file.path;

                // optional; a new document replaces the old password
                dataObj.bank_document_password = dataObj.bank_document_password || null;

            } else {

                // no new document => leave the saved password untouched
                delete dataObj.bank_document_password;

            }


            /* =====================================================
               UPDATE EXISTING BANK
               
               partner_bank_id present
            ===================================================== */

            if (dataObj.partner_bank_id) {

                /* ------------------ Check Bank ------------------ */

                const checkQuery = `
                SELECT partner_bank_id
                FROM partner_bank_information
                WHERE partner_bank_id =
                    ${dataObj.partner_bank_id}
                AND user_id =
                    ${dataObj.user_id}
                LIMIT 1
            `;


                const exists =
                    await getData(
                        checkQuery,
                        next
                    );


                if (exists.length === 0) {

                    return res.status(404).json({

                        success: false,

                        message:
                            "Partner bank information not found."

                    });

                }


                /* ------------------ Update Data ------------------ */

                dataObj.updated_at =
                    new Date();


                /*
                 * These are only used
                 * in WHERE condition.
                 */

                const partnerBankId =
                    dataObj.partner_bank_id;

                const userId =
                    dataObj.user_id;


                delete dataObj.partner_bank_id;

                delete dataObj.user_id;


                /* ------------------ Update ------------------ */

                const updateQuery = `
                UPDATE partner_bank_information

                SET ?

                WHERE partner_bank_id =
                    ${partnerBankId}

                AND user_id =
                    ${userId}
            `;


                await insertData(
                    updateQuery,
                    dataObj,
                    next
                );


                /* =================================================
                   IF THIS BANK IS DEFAULT
                   MAKE OTHER BANKS NON DEFAULT
                ================================================= */

                if (
                    dataObj.set_as_default === "Yes"
                ) {

                    const removeDefaultQuery = `
                    UPDATE partner_bank_information

                    SET set_as_default = 'No'

                    WHERE user_id =
                        ${userId}

                    AND partner_bank_id !=
                        ${partnerBankId}
                `;


                    await insertData(
                        removeDefaultQuery,
                        {},
                        next
                    );

                }


                /* ------------------ Latest Data ------------------ */

                const getQuery = `
                SELECT
                    partner_bank_id,
                    user_id,
                    bank_account_name,
                    bank_account_number,
                    account_type,
                    bank_name,
                    neft_code,
                    bank_branch_address,
                    status,
                    set_as_default,
                    bank_document,
                    bank_document_password,
                    created_at,
                    updated_at

                FROM partner_bank_information

                WHERE partner_bank_id =
                    ${partnerBankId}

                AND user_id =
                    ${userId}

                LIMIT 1
            `;


                const latestData =
                    await getData(
                        getQuery,
                        next
                    );


                return res.json({

                    success: true,

                    message:
                        "Partner bank information updated successfully",

                    data:
                        latestData.length > 0
                            ? latestData[0]
                            : {}

                });

            }


            /* =====================================================
               ADD NEW BANK

               partner_bank_id NOT present
               => ALWAYS INSERT NEW ROW
            ===================================================== */

            dataObj.created_at =
                new Date();

            dataObj.updated_at =
                new Date();

            /* NEW: ADMIN auto-verification for new banks */
            // ADMIN adding bank for any partner -> Verified
            // PARTNER adding own bank -> Pending
            if (!dataObj.partner_bank_id) {
                if (isAdmin) {
                    dataObj.verification_status = 'Verified';
                } else {
                    dataObj.verification_status = 'Pending';
                }
            }

            const insertQuery = `
            INSERT INTO partner_bank_information
            SET ?
        `;


            const result =
                await insertData(
                    insertQuery,
                    dataObj,
                    next
                );


            const partnerBankId =
                result.insertId;


            /* =====================================================
               IF NEW BANK IS DEFAULT
               MAKE OTHER BANKS NON DEFAULT
            ===================================================== */
            if (
                dataObj.set_as_default === "Yes"
            ) {

                const removeDefaultQuery = `
                UPDATE partner_bank_information

                SET set_as_default = 'No'

                WHERE user_id =
                    ${req.body.user_id}

                AND partner_bank_id !=
                    ${partnerBankId}
            `;


                await insertData(
                    removeDefaultQuery,
                    {},
                    next
                );

            }


            /* ------------------ Latest Data ------------------ */

            const getQuery = `
            SELECT
                partner_bank_id,
                user_id,
                bank_account_name,
                bank_account_number,
                account_type,
                bank_name,
                neft_code,
                bank_branch_address,
                status,
                set_as_default,
                bank_document,
                bank_document_password,
                created_at,
                updated_at

            FROM partner_bank_information

            WHERE partner_bank_id =
                ${partnerBankId}

            AND user_id =
                ${req.body.user_id}

            LIMIT 1
        `;


            const latestData =
                await getData(
                    getQuery,
                    next
                );


            /* ------------------ Response ------------------ */

            return res.json({

                success: true,

                message:
                    "Partner bank information added successfully",

                data:
                    latestData.length > 0
                        ? latestData[0]
                        : {}

            });


        } catch (error) {

            next(error);

        }
    },
    async getPartnerBanks(req, res, next) {
        try {

            /* ------------------ Base Query ------------------ */

            let query = `
            SELECT
                partner_bank_id,
                user_id,
                bank_account_name,
                bank_account_number,
                account_type,
                bank_name,
                neft_code,
                bank_branch_address,
                status,
                set_as_default,
                bank_document,
                bank_document_password,
                verification_status,
                created_at,
                updated_at
            FROM partner_bank_information
            WHERE 1 = 1
        `;

            let cond = '';
            let page = { pageQuery: '' };


            /* ------------------ Validation Schema ------------------ */

            const bankSchema = Joi.object({
                partner_bank_id: Joi.number().integer(),
                user_id: Joi.number().integer(),
                bank_account_name: Joi.string(),
                bank_account_number: Joi.string(),
                bank_name: Joi.string(),
                status: Joi.string().valid("Active", "Inactive"),
                set_as_default: Joi.string().valid("Yes", "No"),
                verification_status: Joi.string().valid("Pending", "Verified", "Rejected"),
                search: Joi.string(),
                pagination: Joi.boolean(),
                current_page: Joi.number().integer(),
                per_page_records: Joi.number().integer(),
            });


            const { error } = bankSchema.validate(req.query);

            if (error) {
                return next(error);
            }


            /* ------------------ Filters ------------------ */

            if (req.query.partner_bank_id) {
                cond += `
                AND partner_bank_id = ${req.query.partner_bank_id}
            `;
            }

            if (req.query.user_id) {
                cond += `
                AND user_id = ${req.query.user_id}
            `;
            }

            if (req.query.bank_account_name) {
                cond += `
                AND bank_account_name LIKE '%${req.query.bank_account_name}%'
            `;
            }

            if (req.query.bank_account_number) {
                cond += `
                AND bank_account_number LIKE '%${req.query.bank_account_number}%'
            `;
            }

            if (req.query.bank_name) {
                cond += `
                AND bank_name LIKE '%${req.query.bank_name}%'
            `;
            }

            if (req.query.status) {
                cond += `
                AND status = '${req.query.status}'
            `;
            }
            if (req.query.verification_status) {
                cond += ` AND verification_status = '${req.query.verification_status}' `;
            }

            if (req.query.set_as_default) {
                cond += `
                AND set_as_default = '${req.query.set_as_default}'
            `;
            }


            /* ------------------ Search ------------------ */

            if (req.query.search) {

                const search = req.query.search;

                cond += `
                AND (
                    bank_account_name LIKE '%${search}%'
                    OR bank_account_number LIKE '%${search}%'
                    OR bank_name LIKE '%${search}%'
                    OR neft_code LIKE '%${search}%'
                    OR bank_branch_address LIKE '%${search}%'
                )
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


            query += cond + page.pageQuery;


            /* ------------------ Fetch Partner Banks ------------------ */

            const partnerBanks = await getData(
                query,
                next
            );


            /* ------------------ Response ------------------ */

            return res.json({
                message: 'success',
                total_records: page.total_rec ?? partnerBanks.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: partnerBanks.length,
                data: partnerBanks
            });


        } catch (error) {

            next(error);

        }
    },
    async verifyPartnerBank(req, res, next) {
        try {
            const schema = Joi.object({
                partner_bank_id: Joi.number().integer().required(),
                verification_status: Joi.string().valid('Verified', 'Rejected').required(),
            });

            const { error } = schema.validate(req.body);
            if (error) return next(error);

            const { partner_bank_id, verification_status } = req.body;

            /* ------------------ ROLE CHECK (only ADMIN or the partner can verify their own bank) ------------------ */
            const bankVerifyActor = await refundHelper.getActor(req.user?._id, next);
            if (!bankVerifyActor) {
                return; // getActor already sends 401 if missing
            }

            const isAdmin = bankVerifyActor.user_type === 'ADMIN';
            // For non-ADMIN (PARTNER), check that it's their own bank
            if (!isAdmin) {
                if (bankVerifyActor.user_type !== 'PARTNER') {
                    return next(new CustomErrorHandler(403, "Only ADMIN or PARTNER can verify bank information"));
                }
                // If PARTNER, verify it's their own bank
                const bankOwner = await getData(
                    `SELECT user_id FROM partner_bank_information WHERE partner_bank_id = ${partner_bank_id} LIMIT 1`,
                    next
                );
                if (!bankOwner || bankOwner.length === 0 || Number(bankOwner[0].user_id) !== Number(bankVerifyActor.user_id)) {
                    return next(new CustomErrorHandler(403, "You can only verify your own bank information"));
                }
            }

            const exists = await getData(
                `SELECT partner_bank_id FROM partner_bank_information WHERE partner_bank_id = ${partner_bank_id} LIMIT 1`,
                next
            );
            if (exists.length === 0) {
                return res.status(404).json({ success: false, message: "Bank not found." });
            }

            await insertData(
                `UPDATE partner_bank_information SET ? WHERE partner_bank_id = ${partner_bank_id}`,
                { verification_status, updated_at: new Date() },
                next
            );

            return res.json({
                success: true,
                message: `Bank ${verification_status.toLowerCase()} successfully`,
            });
        } catch (error) {
            next(error);
        }
    },
    async updatePartnerProspectInformation(req, res, next) {
        try {
            /* ------------------ Validation ------------------ */
            const prospectSchema = Joi.object({
                partner_prospect_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().required(),
                client_type: Joi.string()
                    .valid('individual', 'firm')
                    .optional(),
                client_firm_name: Joi.string().allow('').optional(),
                gst_number: Joi.string().allow('').optional(),
                email: Joi.string().allow('').optional(),
                phone: Joi.string().allow('').optional(),
                rm_name: Joi.string().allow('').optional(),
                note: Joi.string().allow('').optional(),
                lead_creation_date: Joi.string().allow('').optional(),
                followup_date: Joi.string().allow('').optional(),
                lead_type: Joi.string()
                    .valid('Prospects', 'Converted', 'New Lead')
                    .allow('')
                    .optional(),
                scanned_cmr_copy: Joi.string().allow('').optional(),
                scanned_pancard_copy: Joi.string().allow('').optional(),
                scanned_aadharcard_copy: Joi.string().allow('').optional(),
                cancel_cheque_copy: Joi.string().allow('').optional(),
                fund_transfer_document: Joi.string().allow('').optional(),
                scanned_cmr_copy_password: Joi.string().allow('').max(100).optional(),
                scanned_pancard_copy_password: Joi.string().allow('').max(100).optional(),
                scanned_aadharcard_copy_password: Joi.string().allow('').max(100).optional(),
                cancel_cheque_copy_password: Joi.string().allow('').max(100).optional(),
                fund_transfer_document_password: Joi.string().allow('').max(100).optional(),
                stocks: Joi.any().optional(),
                lead_status: Joi.string()
                    .valid('Prospects', 'Deal Closed', 'Not Interested', 'In discussion')
                    .allow('')
                    .optional(),
                created_by: Joi.number().integer().optional(),
            });
            /* ------------------ PREPARE DATA ------------------ */
            let dataObj = { ...req.body };
            /* ------------------ FILES ------------------ */
            if (req.files?.scanned_cmr_copy?.length > 0) {
                dataObj.scanned_cmr_copy =
                    req.files.scanned_cmr_copy[0].path;
            }
            if (req.files?.scanned_aadharcard_copy?.length > 0) {
                dataObj.scanned_aadharcard_copy =
                    req.files.scanned_aadharcard_copy[0].path;
            }
            if (req.files?.scanned_pancard_copy?.length > 0) {
                dataObj.scanned_pancard_copy =
                    req.files.scanned_pancard_copy[0].path;
            }
            if (req.files?.cancel_cheque_copy?.length > 0) {
                dataObj.cancel_cheque_copy =
                    req.files.cancel_cheque_copy[0].path;
            }
            if (req.files?.fund_transfer_document?.length > 0) {
                dataObj.fund_transfer_document =
                    req.files.fund_transfer_document[0].path;
            }
            /* ------------------ STOCKS ------------------ */
            // Stock rows are replaced ONLY when the request really carries a stocks list.
            // (A status-only update has no stocks and must leave the existing rows alone.)
            let stocks = [];
            let stocksProvided = false;
            if (dataObj.stocks !== undefined && dataObj.stocks !== null) {
                if (Array.isArray(dataObj.stocks)) {
                    stocks = dataObj.stocks;
                    stocksProvided = true;
                } else {
                    try {
                        const parsed = JSON.parse(dataObj.stocks);
                        if (Array.isArray(parsed)) {
                            stocks = parsed;
                            stocksProvided = true;
                        }
                    } catch (err) {
                        stocksProvided = false;
                    }
                }
            }
            /* ------------------ VALIDATE ------------------ */
            const { error } = prospectSchema.validate(dataObj);
            if (error) {
                return next(error);
            }
            /* ------------------ CHECK EXISTING ------------------ */
            const checkQuery = `
                SELECT partner_prospect_id, user_id
                FROM partner_prospects
                WHERE partner_prospect_id = '${dataObj.partner_prospect_id || 0}'
                AND is_deleted = 0
            `;
            const exists = await getData(checkQuery, next);

            /* ------------------ DOCUMENT PASSWORD AUTHORIZATION ------------------ */
            if (PROSPECT_PASSWORD_FIELDS.some((f) => dataObj[f] !== undefined)) {
                const actor = await refundHelper.getActor(req.user?._id, next);
                const ownerId = exists.length > 0 ? exists[0].user_id : dataObj.user_id;
                if (!(await canAccessProspectPasswords(actor, ownerId, next))) {
                    return next(new CustomErrorHandler(403, "You are not allowed to set document passwords for this prospect"));
                }
            }
            let query = '';
            /* ------------------ UPDATE ------------------ */
            if (exists.length > 0) {
                dataObj.updated_at = new Date();
                delete dataObj.created_by;
                query = `
                    UPDATE partner_prospects
                    SET ?
                    WHERE partner_prospect_id = ${dataObj.partner_prospect_id}
                `;
            } else {
                /* ------------------ INSERT ------------------ */
                dataObj.created_at = new Date();
                dataObj.created_by = dataObj.created_by || dataObj.user_id;
                query = `INSERT INTO partner_prospects SET ? `;
            }
            /* ------------------ REMOVE STOCKS FIELD ------------------ */
            delete dataObj.stocks;
            /* ------------------ INSERT / UPDATE ------------------ */
            const result = await insertData(query, dataObj, next);
            /* ------------------ GET INSERT ID ------------------ */

            if (result.insertId) {

                dataObj.partner_prospect_id = result.insertId;

            }

            /* ------------------ DELETE OLD STOCKS ------------------ */

            if (stocksProvided) {
                const deleteQuery = `
                DELETE FROM partner_prospect_stocks
                WHERE partner_prospect_id = ${dataObj.partner_prospect_id}
            `;
                await getData(deleteQuery, next);
            }

            /* ------------------ INSERT STOCKS ------------------ */

            if (stocksProvided && stocks.length > 0) {
                for (const stock of stocks) {
                    const stockObj = {
                        partner_prospect_id:
                            dataObj.partner_prospect_id,
                        user_id:
                            dataObj.user_id,
                        broker_name:
                            stock.broker_name || "",
                        broker_id:
                            stock.broker_id || null,
                        stock_name:
                            stock.stock || "",
                        stock_id:
                            stock.stock_id || null,
                        quantity:
                            stock.quantity || 0,
                        price:
                            stock.price || 0,
                        buy_sell:
                            stock.buy_sell || "buy",
                        created_at:
                            new Date(),
                    };
                    await insertData(
                        `INSERT INTO partner_prospect_stocks SET ?`,
                        stockObj,
                        next
                    );
                }
            }

            /* ------------------ RESPONSE ------------------ */
            return res.json({

                success: true,
                partner_prospect_id: dataObj.partner_prospect_id,
                message: exists.length > 0
                    ? 'Prospect updated successfully'
                    : 'Prospect added successfully',
            });

        } catch (error) {

            next(error);
        }
    },
    // async getPartnerProspects(req, res, next) {
    //     try {
    //         /* ---------------- VALIDATION ---------------- */
    //         const prospectSchema = Joi.object({
    //             partner_prospect_id: Joi.number().integer().optional(),
    //             user_id: Joi.number().integer().optional(),
    //             client_type: Joi.string().optional(),
    //             search: Joi.string().optional(),
    //             client_firm_name: Joi.string().optional(),
    //             gst_number: Joi.string().optional(),
    //             email: Joi.string().optional(),
    //             phone: Joi.string().optional(),
    //             rm_name: Joi.string().optional(),
    //             lead_type: Joi.string().optional(),
    //             pagination: Joi.boolean().optional(),
    //             current_page: Joi.number().integer().optional(),
    //             per_page_records: Joi.number().integer().optional(),
    //             lead_status: Joi.string().optional(),
    //         });
    //         const { error } = prospectSchema.validate(req.query);
    //         if (error) {
    //             return next(error);
    //         }
    //         /* ---------------- BASE QUERY ---------------- */
    //         let query = `
    //             SELECT *
    //             FROM partner_prospects
    //             WHERE is_deleted = 0
    //         `;
    //         let cond = '';
    //         let page = { pageQuery: '' };
    //         /* ---------------- FILTERS ---------------- */
    //         if (req.query.partner_prospect_id) {
    //             cond += `
    //                 AND partner_prospect_id =
    //                 '${req.query.partner_prospect_id}'
    //             `;
    //         }
    //         if (req.query.user_id) {
    //             cond += `AND user_id = '${req.query.user_id}'`;
    //         }
    //         if (req.query.client_type) {
    //             cond += `
    //             AND client_type =
    //             '${req.query.client_type}'
    //         `;
    //         }
    //         if (req.query.client_firm_name) {
    //             cond += `
    //             AND client_firm_name LIKE
    //             '%${req.query.client_firm_name}%'
    //         `;
    //         }
    //         if (req.query.search) {
    //             cond += `
    //             AND client_firm_name LIKE
    //             '%${req.query.search}%'
    //         `;
    //         }
    //         if (req.query.gst_number) {
    //             cond += `
    //             AND gst_number LIKE
    //             '%${req.query.gst_number}%'
    //         `;
    //         }
    //         if (req.query.email) {
    //             cond += `
    //             AND email LIKE
    //             '%${req.query.email}%'
    //         `;
    //         }
    //         if (req.query.phone) {
    //             cond += `
    //             AND phone LIKE
    //             '%${req.query.phone}%'
    //         `;
    //         }
    //         if (req.query.rm_name) {
    //             cond += `
    //             AND rm_name LIKE
    //             '%${req.query.rm_name}%'
    //         `;
    //         }
    //         if (req.query.lead_type) {
    //             cond += `AND lead_type ='${req.query.lead_type}'`;
    //         }
    //         if (req.query.lead_status) {
    //             cond += `AND lead_status ='${req.query.lead_status}'`;
    //         }

    //         cond += `ORDER BY created_at DESC`;
    //         /* ---------------- PAGINATION ---------------- */
    //         if (req.query.pagination) {
    //             page = await paginationQuery(
    //                 query + cond,
    //                 next,
    //                 req.query.current_page,
    //                 req.query.per_page_records
    //             );
    //         }
    //         query += cond + page.pageQuery;
    //         /* ---------------- GET DATA ---------------- */
    //         const prospectData = await getData(query, next);
    //         /* ---------------- RESPONSE ---------------- */
    //         return res.json({
    //             success: true,
    //             message:
    //                 "Partner prospects fetched successfully",
    //             total_records:
    //                 page.total_rec ?? prospectData.length,
    //             number_of_pages:
    //                 page.number_of_pages || 1,
    //             currentPage:
    //                 page.currentPage || 1,
    //             records:
    //                 prospectData.length,
    //             data:
    //                 prospectData
    //         });
    //     } catch (error) {
    //         next(error);
    //     }
    // },
    async getPartnerProspects(req, res, next) {
        try {
            /* ---------------- VALIDATION ---------------- */
            const prospectSchema = Joi.object({
                partner_prospect_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().optional(),
                client_type: Joi.string().optional(),
                search: Joi.string().optional(),
                client_firm_name: Joi.string().optional(),
                gst_number: Joi.string().optional(),
                email: Joi.string().optional(),
                phone: Joi.string().optional(),
                rm_name: Joi.string().optional(),
                lead_type: Joi.string().optional(),
                lead_status: Joi.string().optional(),

                // new filters
                order_type: Joi.string().valid("buy", "sell").optional(),
                date_field: Joi.string().valid("lead_creation_date", "followup_date").optional(),
                from_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
                to_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),

                pagination: Joi.boolean().optional(),
                current_page: Joi.number().integer().optional(),
                per_page_records: Joi.number().integer().optional(),
            });
            const { error } = prospectSchema.validate(req.query);
            if (error) {
                return next(error);
            }

            /* ---------------- SAFE ESCAPE HELPER ---------------- */
            const esc = (v) =>
                String(v)
                    .replace(/\\/g, "\\\\")
                    .replace(/'/g, "\\'")
                    .replace(/"/g, '\\"')
                    .replace(/\0/g, "")
                    .replace(/\n/g, "\\n")
                    .replace(/\r/g, "\\r")
                    .replace(/\x1a/g, "\\Z");

            /* ---------------- BASE QUERY ---------------- */
            let query = `
            SELECT
                pp.*,
                ls.stock_name,
                ls.broker_name,
                ls.buy_sell,
                ls.quantity,
                ls.price,
                ROUND(ls.quantity * ls.price, 2) AS deal_value,
                COALESCE(sc.stock_count, 0) AS stock_count
            FROM partner_prospects pp
            LEFT JOIN (
                SELECT
                    partner_prospect_id,
                    COUNT(*) AS stock_count,
                    MAX(partner_prospect_stock_id) AS latest_stock_id
                FROM partner_prospect_stocks
                GROUP BY partner_prospect_id
            ) sc ON sc.partner_prospect_id = pp.partner_prospect_id
            LEFT JOIN partner_prospect_stocks ls
                ON ls.partner_prospect_stock_id = sc.latest_stock_id
            WHERE pp.is_deleted = 0
        `;

            let cond = "";
            let page = { pageQuery: "" };

            /* ---------------- FILTERS ---------------- */
            if (req.query.partner_prospect_id) {
                cond += ` AND pp.partner_prospect_id = ${Number(req.query.partner_prospect_id)} `;
            }
            if (req.query.user_id) {
                cond += ` AND pp.user_id = ${Number(req.query.user_id)} `;
            }
            if (req.query.client_type) {
                cond += ` AND pp.client_type = '${esc(req.query.client_type)}' `;
            }
            if (req.query.client_firm_name) {
                cond += ` AND pp.client_firm_name LIKE '%${esc(req.query.client_firm_name)}%' `;
            }
            if (req.query.gst_number) {
                cond += ` AND pp.gst_number LIKE '%${esc(req.query.gst_number)}%' `;
            }
            if (req.query.email) {
                cond += ` AND pp.email LIKE '%${esc(req.query.email)}%' `;
            }
            if (req.query.phone) {
                cond += ` AND pp.phone LIKE '%${esc(req.query.phone)}%' `;
            }
            if (req.query.rm_name) {
                cond += ` AND pp.rm_name LIKE '%${esc(req.query.rm_name)}%' `;
            }
            if (req.query.lead_type) {
                cond += ` AND pp.lead_type = '${esc(req.query.lead_type)}' `;
            }
            if (req.query.lead_status) {
                cond += ` AND pp.lead_status = '${esc(req.query.lead_status)}' `;
            }

            /* ---------- UNIVERSAL SEARCH ---------- */
            if (req.query.search && req.query.search.trim()) {
                const s = esc(req.query.search.trim());
                cond += `
                AND (
                    CAST(pp.partner_prospect_id AS CHAR) LIKE '%${s}%'
                    OR pp.client_firm_name LIKE '%${s}%'
                    OR pp.client_type LIKE '%${s}%'
                    OR pp.email LIKE '%${s}%'
                    OR pp.phone LIKE '%${s}%'
                    OR pp.gst_number LIKE '%${s}%'
                    OR pp.note LIKE '%${s}%'
                    OR pp.rm_name LIKE '%${s}%'
                    OR ls.stock_name LIKE '%${s}%'
                    OR ls.broker_name LIKE '%${s}%'
                )
            `;
            }

            /* ---------- ORDER TYPE (latest stock) ---------- */
            if (req.query.order_type) {
                cond += ` AND LOWER(ls.buy_sell) = '${esc(req.query.order_type)}' `;
            }

            /* ---------- DATE FILTER ---------- */
            const dateColumns = {
                lead_creation_date: "pp.lead_creation_date",
                followup_date: "pp.followup_date",
            };
            const dateCol = dateColumns[req.query.date_field] || dateColumns.lead_creation_date;

            if (req.query.from_date) {
                cond += ` AND DATE(${dateCol}) >= '${esc(req.query.from_date)}' `;
            }
            if (req.query.to_date) {
                cond += ` AND DATE(${dateCol}) <= '${esc(req.query.to_date)}' `;
            }

            // if (req.query.order_type) {
            //     cond += ` AND EXISTS (
            //         SELECT 1 FROM partner_prospect_stocks x
            //         WHERE x.partner_prospect_id = pp.partner_prospect_id
            //         AND LOWER(x.buy_sell) = '${esc(req.query.order_type)}'
            //     ) `;
            // }

            cond += ` ORDER BY pp.created_at DESC `;

            /* ---------------- PAGINATION ---------------- */
            if (req.query.pagination) {
                page = await paginationQuery(
                    query + cond,
                    next,
                    req.query.current_page,
                    req.query.per_page_records
                );
            }

            query += cond + page.pageQuery;

            /* ---------------- GET DATA ---------------- */
            const prospectData = await getData(query, next);
            await maskProspectPasswords(prospectData, req.user?._id, next);

            /* ---------------- RESPONSE ---------------- */
            return res.json({
                success: true,
                message: "Partner prospects fetched successfully",
                total_records: page.total_rec ?? prospectData.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: prospectData.length,
                data: prospectData,
            });
        } catch (error) {
            next(error);
        }
    },
    async getPartnerProspectsIndividual(req, res, next) {
        try {
            /* ------------------ Validation ------------------ */
            const schema = Joi.object({
                partner_prospect_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().optional(),
                client_type: Joi.string().optional(),
                pagination: Joi.boolean().optional(),
                current_page: Joi.number().integer().optional(),
                per_page_records: Joi.number().integer().optional(),
            });
            const { error } = schema.validate(req.query);
            if (error) {
                return next(error);
            }
            /* ------------------ Base Query ------------------ */

            let query = `
                SELECT *
                FROM partner_prospects
                WHERE is_deleted = 0
            `;

            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Filters ------------------ */

            if (req.query.partner_prospect_id) {
                cond += `
                AND partner_prospect_id =
                ${req.query.partner_prospect_id}
            `;
            }

            if (req.query.user_id) {
                cond += `
                AND user_id =
                ${req.query.user_id}
            `;
            }

            if (req.query.client_type) {
                cond += `
                AND client_type =
                '${req.query.client_type}'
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

            query += `
                ${cond}
                ORDER BY partner_prospect_id DESC
                ${page.pageQuery}
            `;

            /* ------------------ Get Prospects ------------------ */

            const prospects = await getData(query, next);
            await maskProspectPasswords(prospects, req.user?._id, next);

            /* ------------------ Get Stocks ------------------ */

            for (const prospect of prospects) {

                const stockQuery = `
                SELECT *
                FROM partner_prospect_stocks
                WHERE partner_prospect_id =
                ${prospect.partner_prospect_id}
            `;

                prospect.stocks = await getData(
                    stockQuery,
                    next
                );

            }

            /* ------------------ Response ------------------ */

            return res.json({
                success: true,
                message: 'success',
                total_records:
                    page.total_rec ?? prospects.length,
                number_of_pages:
                    page.number_of_pages || 1,
                currentPage:
                    page.currentPage || 1,
                records:
                    prospects.length,
                data: prospects
            });

        } catch (err) {

            next(err);
        }
    },
    async createPartnerOrder(req, res, next) {
        try {

            const orderSchema = Joi.object({
                partener_order_id: Joi.number().integer().optional(),
                user_id: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required()
                }),

                partner_prospect_id: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required()
                }),

                stock_details_id: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.optional(),
                    otherwise: Joi.required()
                }),

                order_id: Joi.number().integer().optional(),
                addedUserId: Joi.number().integer().optional(),
                created_by: Joi.number().integer().optional(),

                order_type: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.string().valid('Buy', 'Sell').optional(),
                    otherwise: Joi.string().valid('Buy', 'Sell').required()
                }),

                quantity: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.number().optional(),
                    otherwise: Joi.number().required()
                }),

                price: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.number().optional(),
                    otherwise: Joi.number().required()
                }),

                broker_price: Joi.when('partener_order_id', {
                    is: Joi.exist(),
                    then: Joi.number().optional(),
                    otherwise: Joi.number().required()
                }),

                status: Joi.string()
                    .valid('Pending', 'Approved', 'Rejected', 'Completed')
                    .optional()
            });

            const dataObj = { ...req.body };

            const { error } = orderSchema.validate(dataObj);

            if (error) {
                return next(error);
            }

            /* Price vs Partner Price rule (BUY: price >= partner price, SELL: price <= partner
             * price). Checked on create, and on update only when price, broker_price or
             * order_type is sent (status-only updates such as Approve / Reject / Completed are
             * never blocked). Missing values on an update come from the stored row. */
            {
                const touchesPrice = ['price', 'broker_price', 'order_type'].some((k) => dataObj[k] !== undefined);
                if (!dataObj.partener_order_id || touchesPrice) {
                    let eff = { order_type: dataObj.order_type, price: dataObj.price, broker_price: dataObj.broker_price };
                    if (dataObj.partener_order_id) {
                        const cur = await getData(
                            `SELECT order_type, price, broker_price FROM partner_stock_orders WHERE partener_order_id = ${Number(dataObj.partener_order_id)}`,
                            next
                        );
                        if (cur && cur[0]) {
                            eff = {
                                order_type: dataObj.order_type ?? cur[0].order_type,
                                price: dataObj.price ?? cur[0].price,
                                broker_price: dataObj.broker_price ?? cur[0].broker_price,
                            };
                        }
                    }
                    const priceError = partnerPriceError(eff.order_type, eff.price, eff.broker_price);
                    if (priceError) return next(CustomErrorHandler.badRequest(priceError));
                }
            }

            /* Ownership note: whether this lead was created by the partner
             * themselves or by an RM on their behalf is NOT a separate field —
             * it is already derivable from created_by vs user_id (see the
             * comment at RMOrderCreation.jsx:handleSave). created_by is set
             * once at INSERT (defaulted to user_id when the partner creates
             * their own lead) and is deleted on every UPDATE below, so it
             * stays a stable signal without any new column. */

            let query = "";
            if (dataObj.partener_order_id) {
                delete dataObj.created_by;
                query = `UPDATE partner_stock_orders SET ? WHERE partener_order_id = ${dataObj.partener_order_id}`;
                dataObj.updated_at = new Date();
            } else {
                dataObj.created_by = dataObj.created_by || dataObj.user_id;
                query = `INSERT INTO partner_stock_orders SET ?`;
                dataObj.created_at = new Date();
                dataObj.partnerQty = dataObj.quantity;
                dataObj.partnerPrice = dataObj.price;
                dataObj.partnerBrokerPrice = dataObj.broker_price;
            }
            const result = await insertData(query, dataObj, next);
            if (result.insertId) {
                dataObj.partener_order_id = result.insertId;
            }

            return res.json({
                success: true,
                message: dataObj.partener_order_id
                    ? "Order updated successfully"
                    : "Order created successfully",
                order_id: dataObj.partener_order_id || result.insertId,
            });

        } catch (error) {
            next(error);
        }
    },
    async getPartnerOrders(req, res, next) {
        try {
            /* ------------------ Validation ------------------ */
            const schema = Joi.object({
                partener_order_id: Joi.number().integer().optional(),
                user_id: Joi.number().integer().optional(),
                partner_prospect_id: Joi.number().integer().optional(),
                rm_id: Joi.number().integer().optional(),
                stock_details_id: Joi.number().integer().optional(),
                status: Joi.string()
                    .valid('Pending', 'Approved', 'Rejected', 'Completed')
                    .optional(),
                // RM menus: OPEN = Pending + Rejected, APPROVED = Approved + Completed
                status_group: Joi.string().valid('OPEN', 'APPROVED').optional(),
                client_name: Joi.string().optional(),
                partner_name: Joi.string().optional(),
                order_type: Joi.string().valid('Buy', 'Sell').optional(),
                pagination: Joi.boolean().optional(),
                current_page: Joi.number().integer().optional(),
                per_page_records: Joi.number().integer().optional(),
            });

            const { error } = schema.validate(req.query);

            if (error) {
                return next(error);
            }

            /* ------------------ Base Query ------------------ */

            let query = `
            SELECT
                pso.*,
                DATE_FORMAT(
                        CONVERT_TZ(pso.created_at, '+00:00', '+05:30'),
                        '%d-%m-%Y %h:%i %p'
                    ) AS date,
                pso.created_at,
                pp.client_firm_name,
                pp.phone,
                pp.email,
                sd.company_name,

                CONCAT(
                    COALESCE(u.first_name, ''),
                    CASE 
                        WHEN u.middle_name IS NOT NULL AND u.middle_name != '' 
                        THEN CONCAT(' ', u.middle_name) 
                        ELSE '' 
                    END,
                    CASE 
                        WHEN u.last_name IS NOT NULL AND u.last_name != '' 
                        THEN CONCAT(' ', u.last_name) 
                        ELSE '' 
                    END
                ) AS partnerName,
                u.user_custum_id AS partner_userID,
            cu.user_id AS client_userID,
            cu.user_custum_id AS user_custum_id,
            cu.first_name AS client_first_name,
            cu.middle_name AS client_middle_name,
            cu.last_name AS client_last_name


            FROM partner_stock_orders pso

            LEFT JOIN partner_prospects pp
                ON pp.partner_prospect_id = pso.partner_prospect_id

            LEFT JOIN stock_details sd
                ON sd.stock_details_id = pso.stock_details_id
            
            LEFT JOIN users u
                ON u.user_id = pso.user_id
            
            LEFT JOIN users cu
                ON cu.phone_number = pp.phone
                AND cu.user_type = 'user'

            WHERE 1 = 1
        `;

            let cond = '';
            let page = { pageQuery: '' };

            /* ------------------ Filters ------------------ */

            if (req.query.partener_order_id) {
                cond += `
                AND pso.partener_order_id =
                ${req.query.partener_order_id}
            `;
            }

            if (req.query.status) {
                cond += `
                    AND pso.status = '${req.query.status}'
                `;
            }

            // Status group (enforced here as well as in the frontend). Combined with `status`
            // it can only narrow the result, never widen it.
            if (req.query.status_group === 'OPEN') {
                cond += ` AND pso.status IN ('Pending', 'Rejected') `;
            } else if (req.query.status_group === 'APPROVED') {
                cond += ` AND pso.status IN ('Approved', 'Completed') `;
            }

            if (req.query.client_name) {
                cond += `
                    AND pp.client_firm_name LIKE '%${req.query.client_name}%'
                `;
            }

            if (req.query.partner_name) {
                cond += `
                    AND CONCAT(
                        COALESCE(u.first_name, ''),
                        CASE
                            WHEN u.middle_name IS NOT NULL
                            AND u.middle_name != ''
                            THEN CONCAT(' ', u.middle_name)
                            ELSE ''
                        END,
                        CASE
                            WHEN u.last_name IS NOT NULL
                            AND u.last_name != ''
                            THEN CONCAT(' ', u.last_name)
                            ELSE ''
                        END
                    ) LIKE '%${req.query.partner_name}%'
                `;
            }

            if (req.query.user_id) {
                cond += `
                AND pso.user_id =
                ${req.query.user_id}
            `;
            }

            if (req.query.partner_prospect_id) {
                cond += `
                AND pso.partner_prospect_id =
                ${req.query.partner_prospect_id}
            `;
            }

            if (req.query.stock_details_id) {
                cond += `
                AND pso.stock_details_id =
                ${req.query.stock_details_id}
            `;
            }

            if (req.query.order_type) {
                cond += `
                AND pso.order_type =
                '${req.query.order_type}'
            `;
            }

            if (req.query.rm_id) {
                // P4: Partner-menu reads prefer the snapshot taken at order creation
                // (pso.owner_rm_id), then the partner's dedicated partner_rm_id, then the
                // legacy assign_to — so a partner reassignment never moves historical
                // partner orders off the RM who actually brought/owns them.
                cond += `
                    AND COALESCE(pso.owner_rm_id, u.partner_rm_id, u.assign_to) = ${req.query.rm_id}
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

            query += `
                ${cond}
                ORDER BY pso.updated_at DESC
                ${page.pageQuery}
            `;

            /* ------------------ Get Orders ------------------ */

            const orders = await getData(query, next);

            /* ------------------ Response ------------------ */

            return res.json({
                success: true,
                message: "success",
                total_records: page.total_rec ?? orders.length,
                number_of_pages: page.number_of_pages || 1,
                currentPage: page.currentPage || 1,
                records: orders.length,
                data: orders
            });

        } catch (err) {
            next(err);
        }
    },
    async addPartnerCommission(req, res, next) {
        try {
            /* ------------------ ROLE CHECK (AM action; RM is view-only) ------------------ */
            const commissionActor = await refundHelper.getActor(req.user?._id, next);
            if (!commissionActor || !['AM', 'ADMIN'].includes(commissionActor.user_type)) {
                return next(new CustomErrorHandler(403, "Only the Account Manager can add commission payments"));
            }

            const commissionSchema = Joi.object({
                order_id: Joi.number().integer().required(),
                tds: Joi.number().required(),
                gst: Joi.number().required(),
                payment_id: Joi.string().required(),
                // transaction date entered by the AM (date of the commission payment)
                payment_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}/).required(),
                payment_doc: Joi.string().allow('').optional(),
                // ignored: the invoice number is generated with the Share Debit ID, not here
                inv_number: Joi.string().optional(),
            });

            let dataObj = { ...req.body };

            /* ------------------ FILE ------------------ */
            if (req.files?.payment_doc?.length > 0) {
                dataObj.payment_doc =
                    req.files.payment_doc[0].path;
            }

            /* ------------------ VALIDATE ------------------ */
            const { error } = commissionSchema.validate(dataObj);

            if (error) {
                return next(error);
            }

            /* ------------------ TRANSACTION ID VALIDATION (AM's payment_id) ------------------
               payment_id is always required here (no NOT_RECEIVED-style
               carve-out exists for commission payments), so the length check
               always runs. Duplicate check is scoped to partner_commission
               only -- the same value in payment_transactions.transaction_ref
               is a separate, independent uniqueness rule (migration 018),
               by the confirmed decision that the two tables are not linked.
               This is an insert-only endpoint (an existing per-order 409
               check already runs below), so no "exclude own row" case. */
            {
                const refValue = String(dataObj.payment_id).trim();
                if (refValue.length < 12) {
                    return next(CustomErrorHandler.badRequest(
                        "Transaction ID must be at least 12 characters long."
                    ));
                }
                const dupRows = await getData(
                    `SELECT commission_id FROM partner_commission
                      WHERE payment_id = '${refValue.replace(/'/g, "''")}'
                      LIMIT 1`,
                    next
                );
                if (dupRows && dupRows.length) {
                    return next(new CustomErrorHandler(409,
                        "This Transaction ID already exists. Please enter a unique Transaction ID."
                    ));
                }
            }

            /* ------------------ ORDER CHECKS ------------------ */
            // The commission invoice number already exists (created with the Share Debit ID).
            // Add Payment must not create it and must not run twice for one order.
            const orderRows = await getData(
                `SELECT order_id, addedPartnerID, verify, commission_inv_number
                 FROM order_transactions WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`,
                next
            );
            if (!orderRows || orderRows.length === 0) {
                return next(CustomErrorHandler.notFound("Order not found"));
            }
            if (!orderRows[0].addedPartnerID) {
                return next(CustomErrorHandler.badRequest("This is not a partner commission order"));
            }
            if (!orderRows[0].commission_inv_number) {
                return next(CustomErrorHandler.badRequest(
                    "The commission invoice number is not generated yet. It is created when the Share Debit ID is generated."
                ));
            }
            if (Number(orderRows[0].verify) === 0) {
                return next(CustomErrorHandler.badRequest("The partner has not verified this order yet"));
            }
            const existingCommission = await getData(
                `SELECT commission_id FROM partner_commission WHERE order_id = ${Number(dataObj.order_id)} LIMIT 1`,
                next
            );
            if (existingCommission && existingCommission.length > 0) {
                return next(new CustomErrorHandler(409, "Commission payment is already added for this order"));
            }

            /* ------------------ FETCH PARTNER DEFAULT BANK (for snapshot) ------------------ */
            const partnerId = orderRows[0].addedPartnerID;
            const defaultBankRows = await getData(
                `SELECT partner_bank_id, bank_account_name, bank_account_number, account_type, bank_name, neft_code, swift_code, micr_code, bank_branch_address
                 FROM partner_bank_information
                 WHERE user_id = ${Number(partnerId)} AND set_as_default = 'Yes'
                 LIMIT 1`,
                next
            );

            /* ------------------ INSERT COMMISSION WITH BANK SNAPSHOT ------------------ */
            // inv_number is copied from the order by the database trigger
            const commissionData = {
                order_id: dataObj.order_id,
                tds: dataObj.tds,
                gst: dataObj.gst,
                payment_id: dataObj.payment_id,
                payment_date: String(dataObj.payment_date).slice(0, 10),
                payment_doc: dataObj.payment_doc || "",
                // Bank snapshot: capture current default bank details
                snapshot_bank_id: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].partner_bank_id : null,
                snapshot_bank_account_name: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].bank_account_name : null,
                snapshot_bank_account_number: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].bank_account_number : null,
                snapshot_account_type: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].account_type : null,
                snapshot_bank_name: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].bank_name : null,
                snapshot_neft_code: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].neft_code : null,
                snapshot_swift_code: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].swift_code : null,
                snapshot_micr_code: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].micr_code : null,
                snapshot_bank_branch_address: defaultBankRows && defaultBankRows.length > 0 ? defaultBankRows[0].bank_branch_address : null,
            };

            const insertQuery = `
            INSERT INTO partner_commission SET ?
        `;

            // Duplicate-key backstop for a true race, same reasoning as
            // transactionController.addUpdatePayment: migration 018's unique
            // index on payment_id_norm rejects a second simultaneous write
            // at the database, translated here to the same message the
            // pre-check above already returns. Any other DB error is
            // forwarded unchanged, exactly as before this change.
            let dupKeyHit = false;
            const result = await insertData(
                insertQuery,
                commissionData,
                (err) => {
                    if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
                        dupKeyHit = true;
                        return next(new CustomErrorHandler(409,
                            "This Transaction ID already exists. Please enter a unique Transaction ID."
                        ));
                    }
                    return next(err);
                }
            );
            if (dupKeyHit || !result) return;

            /* ------------------ UPDATE VERIFY STATUS ------------------ */
            const updateQuery = `
            UPDATE order_transactions
            SET verify = 2
            WHERE order_id = ${dataObj.order_id}
        `;

            await getData(updateQuery, next);

            /* ------------------ RESPONSE ------------------ */
            return res.json({
                success: true,
                message: "Commission added successfully",
                commission_id: result.insertId,
            });

        } catch (error) {
            next(error);
        }
    },
    async getOrderCommissionPartner(req, res, next) {
        try {

            /* ------------------ Validation ------------------ */
            const schema = Joi.object({
                order_id: Joi.number().integer().required(),
                user_id: Joi.number().integer().required(),
            });

            const { error } = schema.validate(req.query);

            if (error) {
                return next(error);
            }

            /* ------------------ ROLE CHECK (read access) ------------------ */
            // AM / ADMIN: any order. PARTNER: only their own invoice. RM: only orders of clients assigned to them.
            const readActor = await refundHelper.getActor(req.user?._id, next);
            let readAllowed = false;
            if (readActor) {
                if (['AM', 'ADMIN'].includes(readActor.user_type)) {
                    readAllowed = true;
                } else if (readActor.user_type === 'PARTNER') {
                    readAllowed = Number(readActor.user_id) === Number(req.query.user_id);
                } else if (readActor.user_type === 'RM') {
                    // P4: owner-based. Falls back to assign_to for legacy owner-NULL rows.
                    const ownRows = await getData(
                        `SELECT COALESCE(ot.owner_rm_id, u.assign_to) AS effective_owner
                         FROM order_transactions ot
                         JOIN users u ON u.user_id = ot.user_id
                         WHERE ot.order_id = ${Number(req.query.order_id)} LIMIT 1`,
                        next
                    );
                    readAllowed = !!(ownRows && ownRows.length && Number(ownRows[0].effective_owner) === Number(readActor.user_id));
                }
            }
            if (!readAllowed) {
                return next(new CustomErrorHandler(403, "You are not allowed to view this commission invoice"));
            }

            /* ------------------ Query (includes snapshot columns) ------------------ */
            const query = `
            SELECT
                pc.*,
                DATE_FORMAT(pc.payment_date, '%Y-%m-%d') AS payment_date_text,
                ot.commission_inv_number AS order_inv_number,
                DATE_FORMAT(ot.partner_verified_at, '%Y-%m-%d %H:%i:%s') AS partner_verified_text,
                CONCAT_WS(' ', NULLIF(u.first_name, ''), NULLIF(u.middle_name, ''), NULLIF(u.last_name, '')) AS business_name,
                u.address AS address_line_1,
                u.city,
                u.state,
                u.contry AS country,
                u.zipcode AS postcode,
                pfd.pan_number,

                pbi.bank_account_name,
                pbi.bank_account_number,
                pbi.account_type,
                pbi.bank_name,
                pbi.neft_code,
                pbi.swift_code,
                pbi.micr_code,
                pbi.bank_branch_address

            FROM partner_financial_details pfd
            INNER JOIN users u
                ON u.user_id = pfd.user_id
            LEFT JOIN partner_bank_information pbi
                ON pbi.user_id = pfd.user_id
                AND pbi.set_as_default = 'Yes'

            LEFT JOIN partner_commission pc
                ON pc.order_id = ${Number(req.query.order_id)}

            LEFT JOIN order_transactions ot
                ON ot.order_id = ${Number(req.query.order_id)}

            WHERE pfd.user_id = ${Number(req.query.user_id)}
            AND pfd.is_deleted = 0

            ORDER BY pc.commission_id ASC
            LIMIT 1;
        `;

            const data = await getData(query, next);

            const item = data[0];

            /* Determine bank info: use snapshot if available, fallback to current default */
            const bankInfo = {
                bank_account_name: item.snapshot_bank_account_name || item.bank_account_name || "",
                bank_account_number: item.snapshot_bank_account_number || item.bank_account_number || "",
                account_type: item.snapshot_account_type || item.account_type || "",
                bank_name: item.snapshot_bank_name || item.bank_name || "",
                neft_code: item.snapshot_neft_code || item.neft_code || "",
                swift_code: item.snapshot_swift_code || item.swift_code || "",
                micr_code: item.snapshot_micr_code || item.micr_code || "",
                bank_branch_address: item.snapshot_bank_branch_address || item.bank_branch_address || ""
            };

            const response = {
                commission: {
                    commission_id: item.commission_id || "",
                    order_id: item.order_id || "",
                    tds: item.tds || "",
                    gst: item.gst || "",
                    payment_id: item.payment_id || "",
                    payment_doc: item.payment_doc || "",
                    // the number is created with the Share Debit ID and kept on the order; it never changes
                    inv_number: item.inv_number || item.order_inv_number || "",
                    // actual date the partner verified the order (empty for old records)
                    partner_verified_at: item.partner_verified_text || "",
                    // transaction date entered by the AM with the commission payment
                    payment_date: item.payment_date_text || "",
                    created_at: item.created_at || "",
                    updated_at: item.updated_at || ""
                },

                bankinfo: bankInfo,

                addressinfo: {
                    business_name: item.business_name || "",
                    pan_number: item.pan_number || "",
                    address_line_1: item.address_line_1 || "",
                    address_line_2: "",
                    city: item.city || "",
                    state: item.state || "",
                    country: item.country || "",
                    postcode: item.postcode || ""
                }
            };

            return res.json({
                success: true,
                message: "Commission details fetched successfully",
                data: response
            });

        } catch (error) {
            next(error);
        }
    },
    async CountPartnerLeadAndProspects(req, res, next) {
        console.log(req.query)
        try {

            const schema = Joi.object({
                user_id: Joi.number().required()
            });

            const { error } = schema.validate(req.query);

            if (error) {
                return next(error);
            }

            const { user_id } = req.query;

            // Total Prospects
            const prospectsQuery = `
            SELECT COUNT(*) AS totalProspects
            FROM partner_prospects
            WHERE user_id = ${user_id}
            AND lead_type = 'Prospects'
            AND is_deleted = 0
        `;

            // Converted Leads
            const convertedLeadsQuery = `
            SELECT COUNT(*) AS convertedLeads
            FROM order_transactions
            WHERE addedPartnerID = ${user_id}
            AND rm_status = 'COMPLETED'
            AND am_status = 'COMPLETED'
            AND st_status = 'COMPLETED'
        `;

            const prospectsResult = await getData(prospectsQuery, next);
            const convertedResult = await getData(convertedLeadsQuery, next);

            return res.json({
                message: "success",
                data: {
                    totalProspects:
                        Number(prospectsResult?.[0]?.totalProspects || 0),

                    convertedLeads:
                        Number(convertedResult?.[0]?.convertedLeads || 0)
                }
            });

        } catch (err) {
            next(err);
        }
    }
}

export default partnerController;

const KYC_FILES = [
    {
        file: "aadharCard",
        copy: "aadharcard_copy",
        status: "aadhar_status",
        passwordDb: "aadhar_password",
        passwordField: "aadharPassword",
    },
    {
        file: "panCard",
        copy: "pancard_copy",
        status: "pan_status",
        passwordDb: "pan_password",
        passwordField: "panPassword",
    },
    {
        file: "cmr",
        copy: "cmr_copy",
        status: "cmr_status",
        passwordDb: "cmr_password",
        passwordField: "cmrPassword",
    },
    {
        file: "sealSignature",
        copy: "stamp_signature",
        status: "stamp_signature_status",
        passwordDb: "stamp_signature_password",
        passwordField: "sealPassword",
    },
];

/* Builds the KYC columns to save, from uploaded files + body */
const buildKycData = (req, dataObj) => {
    const kyc = {};

    KYC_FILES.forEach(({ file, copy, status, passwordDb, passwordField }) => {
        const uploaded = req.files?.[file]?.[0];
        if (!uploaded) return;

        kyc[copy] = uploaded.path;
        kyc[status] = "Pending";
        // password is optional; a new upload replaces the old password
        kyc[passwordDb] = dataObj[passwordField] || null;
    });

    if (dataObj.aadharNumber !== undefined) {
        kyc.aadhar_number = dataObj.aadharNumber;
    }
    if (dataObj.panNumber !== undefined) {
        kyc.pan_number = dataObj.panNumber;
    }

    return kyc;
};

/* Insert or update the partner_financial_details row */
const saveFinancialDetails = async (userId, data, next) => {
    if (!Object.keys(data).length) return;

    const checkFinancial = await getData(
        `
        SELECT partner_financial_id
        FROM partner_financial_details
        WHERE user_id = '${userId}'
        AND is_deleted = 0
        `,
        next
    );

    if (checkFinancial.length > 0) {
        await insertData(
            `
            UPDATE partner_financial_details
            SET ?
            WHERE user_id = '${userId}'
            AND is_deleted = 0
            `,
            data,
            next
        );
    } else {
        await insertData(
            `
            INSERT INTO partner_financial_details
            SET ?
            `,
            { ...data, user_id: userId },
            next
        );
    }
}