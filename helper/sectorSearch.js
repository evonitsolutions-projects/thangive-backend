// Sector name of a stock as a SQL expression, so stock searches can also match it
// (case-insensitive through the column collation). `stock` is the stock_details table or alias.
export const sectorName = (stock) =>
    `(SELECT ssec.sector_name FROM stock_sector ssec WHERE ssec.sector_id = ${stock}.sector_id)`;

// Sector names of all stocks of a partner prospect.
export const prospectSectorNames = (prospect) =>
    `(SELECT GROUP_CONCAT(CONCAT_WS(' | ', ssec.sector_name, sind.industry_name, ssub.sub_industryName) SEPARATOR ', ') FROM partner_prospect_stocks sps
        JOIN stock_details spd ON spd.stock_details_id = sps.stock_id
        LEFT JOIN stock_sector ssec ON ssec.sector_id = spd.sector_id
        LEFT JOIN stock_industry sind ON sind.industry_id = spd.industry_id
        LEFT JOIN stock_subindustry ssub ON ssub.subindustry_id = spd.subindustry_id
       WHERE sps.partner_prospect_id = ${prospect}.partner_prospect_id)`;

// Sector, Industry and Sub-Industry names of a stock in one SQL expression, used by every stock search
// (partial, case-insensitive through the column collation). One scalar subquery per stock: no duplicate rows.
export const stockClass = (stock) =>
    `(SELECT CONCAT_WS(' | ', ssec.sector_name, sind.industry_name, ssub.sub_industryName)
        FROM (SELECT 1) one
        LEFT JOIN stock_sector ssec ON ssec.sector_id = ${stock}.sector_id
        LEFT JOIN stock_industry sind ON sind.industry_id = ${stock}.industry_id
        LEFT JOIN stock_subindustry ssub ON ssub.subindustry_id = ${stock}.subindustry_id)`;
