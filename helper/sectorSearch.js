// Sector name of a stock as a SQL expression, so stock searches can also match it
// (case-insensitive through the column collation). `stock` is the stock_details table or alias.
export const sectorName = (stock) =>
    `(SELECT ssec.sector_name FROM stock_sector ssec WHERE ssec.sector_id = ${stock}.sector_id)`;

// Sector names of all stocks of a partner prospect.
export const prospectSectorNames = (prospect) =>
    `(SELECT GROUP_CONCAT(ssec.sector_name SEPARATOR ', ') FROM partner_prospect_stocks sps
        JOIN stock_details spd ON spd.stock_details_id = sps.stock_id
        JOIN stock_sector ssec ON ssec.sector_id = spd.sector_id
       WHERE sps.partner_prospect_id = ${prospect}.partner_prospect_id)`;
