/*
 * Price vs Partner Price rule for partner orders (partner_stock_orders.price / broker_price).
 *   BUY : price >= partner price      SELL : price <= partner price      equal is allowed
 * Compared at 4 decimals so decimal prices do not suffer from floating point noise.
 * Returns null when the rule is satisfied or cannot be checked (type unknown, price missing,
 * or no positive partner price).
 */
export const BUY_PRICE_ERROR = 'For BUY orders, Price cannot be less than Partner Price.';
export const SELL_PRICE_ERROR = 'For SELL orders, Price cannot be greater than Partner Price.';

const scaled = (v) => Math.round(Number(v) * 10000);
const isPositive = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0;

export function partnerPriceError(orderType, price, partnerPrice) {
    if (!isPositive(price) || !isPositive(partnerPrice)) return null;
    const type = String(orderType || '').toUpperCase();
    if (type === 'BUY' && scaled(price) < scaled(partnerPrice)) return BUY_PRICE_ERROR;
    if (type === 'SELL' && scaled(price) > scaled(partnerPrice)) return SELL_PRICE_ERROR;
    return null;
}

export default { partnerPriceError, BUY_PRICE_ERROR, SELL_PRICE_ERROR };
