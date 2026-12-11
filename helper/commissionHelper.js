/*
 * Partner commission rules, used by reportsController.
 *
 * These are PORTS of the frontend rules, not new rules:
 *   commissionPerShare   = thangive-frontend/src/utils/stockCalculations.js  calculateCommissionPerShare
 *   commissionDeductions = thangive-frontend/src/components/modals/commissionPayment.jsx
 *                          (tdsAmount, amountAfterTDS, gstAmount, payableAmount)
 * accountsDashboardController now imports this function (its own copy was removed). If the frontend
 * rule ever changes, both copies must change with it.
 * BUY with an approval-time Website Price uses the client-approved formula (see commissionPerShare).
 *
 * Commission is gross (before TDS / GST). Per share it is rounded to 2 decimals exactly like the
 * frontend (toFixed(2)), then multiplied by the order quantity.
 */

/** A usable price: present, numeric and above zero (null / '' / undefined are "missing", never 0). */
const hasPrice = (v) =>
    v !== null && v !== undefined && String(v).trim() !== '' && Number.isFinite(Number(v)) && Number(v) > 0;

/**
 * Client-approved BUY formula (needs the approval-time Website Price).
 *   PP partner price, WP website price at RM price approval, SP selling price (price_per_share)
 *   BC = PP x 4%   D1 = WP - PP   D3 = SP - PP
 *   Applicable base = min(BC, D1, D3);  extra = D3 - base;  commission = base + extra x 70%
 * Returns null when D1 or D3 is negative (outside the approved rule): the caller then keeps the
 * existing calculation. D2 = SP - WP is not used by the formula.
 */
function buyWithWebsitePrice(pp, wp, sp) {
    const BC = (pp * 4) / 100;
    const D1 = wp - pp;
    const D3 = sp - pp;
    if (!(D1 >= 0 && D3 >= 0)) return null;
    const base = Math.min(BC, D1, D3);
    const extra = D3 - base;
    return base + (extra * 70) / 100;
}

/**
 * Per-share commission. `websitePrice` (order_transactions.rm_approval_website_price) is read only for
 * BUY. Without it (legacy order, SELL, NULL) or when D1 / D3 is negative, the existing formula is used.
 * SELL: BC = PP x 4%, diff = PP - BP; diff <= BC -> diff, else BC + (diff - BC) x 70% (unchanged).
 */
export function commissionPerShare(partnerPrice, stockPrice, transactionType, websitePrice) {
    const websiteOk = hasPrice(websitePrice);
    const wp = Number(websitePrice);
    partnerPrice = Number(partnerPrice);
    stockPrice = Number(stockPrice);

    // Gross Profit 1
    const baseCommission = (partnerPrice * 4) / 100;
    let result;

    const fromWebsite =
        transactionType === 'BUY' && websiteOk ? buyWithWebsitePrice(partnerPrice, wp, stockPrice) : null;

    if (fromWebsite !== null) {
        result = fromWebsite;
    } else if (transactionType === 'BUY') {
        // Buyer P - DP
        const difference = stockPrice - partnerPrice;
        if (difference >= baseCommission) {
            const GP = difference - baseCommission;
            const ExtraProfit = (GP * 70) / 100;
            result = ExtraProfit + baseCommission;
        } else {
            result = difference;
        }
    } else if (transactionType === 'SELL') {
        // Buyer DP - SP
        const difference = partnerPrice - stockPrice;
        if (difference >= baseCommission) {
            const GP = difference - baseCommission;
            const ExtraProfit = (GP * 70) / 100;
            result = ExtraProfit + baseCommission;
        } else {
            result = difference;
        }
    }
    const rounded = Number(Number(result).toFixed(2));
    return Number.isFinite(rounded) ? rounded : 0;
}

const round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

/**
 * Same arithmetic as the commission payment modal: TDS is taken off the gross commission, GST is
 * calculated on the amount after TDS, and the payable amount is what is left after both.
 * tds / gst are the percentages stored on partner_commission.
 */
export function commissionDeductions(totalCommission, tdsPercentage, gstPercentage) {
    const total = Number(totalCommission) || 0;
    const tdsAmount = total * ((Number(tdsPercentage) || 0) / 100);
    const amountAfterTDS = total - tdsAmount;
    const gstAmount = amountAfterTDS * ((Number(gstPercentage) || 0) / 100);
    const payableAmount = amountAfterTDS - gstAmount;
    return {
        tds_amount: round2(tdsAmount),
        gst_amount: round2(gstAmount),
        payable_amount: round2(payableAmount),
    };
}

/**
 * Rates the AM commission payment modal applies when it records a payment
 * (thangive-frontend/src/components/modals/commissionPayment.jsx): TDS a fixed 2%, GST a fixed 18% only for a
 * partner whose partner_financial_details.gst_compliant is 'Yes' (NULL, as stored for individuals, and 'No'
 * give 0), and no deductions at all when the commission is zero or negative. Used ONLY to ESTIMATE the net of a
 * commission that has not been paid yet; paid commissions always use the percentages stored on the row.
 */
export function estimatedDeductionRates(grossCommission, gstCompliant) {
    if (!(Number(grossCommission) > 0)) return { tds: 0, gst: 0 };
    return { tds: 2, gst: gstCompliant === 'Yes' ? 18 : 0 };
}
