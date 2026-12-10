/*
 * Text-case standardization (2026-12-10). Same rules as thangive-frontend/src/utils/textCase.js.
 *
 *   usernameCase  first character upper case, the rest unchanged (login and uniqueness are case-insensitive:
 *                 every text column is utf8mb4_general_ci)
 *   nameCase      every word: first letter upper case, the rest lower case (First / Middle / Last Name)
 *   upperCase     everything upper case (bank, account, CMR, broker fields)
 *   sameText      case- and spacing-insensitive equality, used by the verification change detection
 *
 * All helpers trim, collapse inner whitespace and leave non-strings (undefined, null, numbers, files) unchanged.
 * Never use them for passwords, document passwords, emails, file names, paths, URLs or status codes.
 */
const clean = (v) => v.trim().replace(/\s+/g, ' ');

export const usernameCase = (v) => {
    if (typeof v !== 'string') return v;
    const s = v.trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
};

export const nameCase = (v) => {
    if (typeof v !== 'string') return v;
    return clean(v).split(' ').map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w)).join(' ');
};

export const upperCase = (v) => (typeof v === 'string' ? clean(v).toUpperCase() : v);

/** Case- and spacing-insensitive comparison; null, undefined and '' are all "no value". */
export const sameText = (a, b) => {
    const k = (x) => (x === null || x === undefined ? '' : String(x).trim().replace(/\s+/g, ' ').toUpperCase());
    return k(a) === k(b);
};

/** Apply a formatter to the listed keys of an object (only keys that are present), in place. */
export function applyCase(obj, fmt, keys) {
    if (!obj) return obj;
    for (const k of keys) if (obj[k] !== undefined) obj[k] = fmt(obj[k]);
    return obj;
}

export const NAME_KEYS = ['first_name', 'middle_name', 'last_name'];
export const BANK_KEYS = ['bank_name', 'account_type', 'branch', 'account_status', 'account_holder_name'];
export const CMR_KEYS = ['broker_name', 'broker_custom_id', 'client_id', 'client_name'];
export const PARTNER_BANK_KEYS = ['bank_account_name', 'account_type', 'bank_name', 'bank_branch_address'];
export const BROKER_KEYS = ['broker_name', 'broker_custom_id', 'client_id', 'client_name'];

/** Users: username first-letter capital, names proper case. Only keys present are touched. */
export function normalizeUserNames(obj) {
    if (obj && obj.username !== undefined) obj.username = usernameCase(obj.username);
    return applyCase(obj, nameCase, NAME_KEYS);
}
export const normalizeBank = (obj) => applyCase(obj, upperCase, BANK_KEYS);
export const normalizeCmr = (obj) => applyCase(obj, upperCase, CMR_KEYS);
export const normalizePartnerBank = (obj) => applyCase(obj, upperCase, PARTNER_BANK_KEYS);
export const normalizeBroker = (obj) => applyCase(obj, upperCase, BROKER_KEYS);

export default { usernameCase, nameCase, upperCase, sameText, applyCase, normalizeUserNames, normalizeBank, normalizeCmr, normalizePartnerBank, normalizeBroker };
