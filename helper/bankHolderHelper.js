import Joi from 'joi';

/*
 * Account Holder Name of a customer / employee bank account (user_bank_details.account_holder_name,
 * migration 030). Approved rules (2026-12-08):
 *   - required when a bank is added; on edit it may be omitted by an older API client, and then the
 *     stored value is kept (the key is simply not written). When sent it must not be empty.
 *   - trimmed (inner runs of whitespace collapsed to one space), at most 150 characters;
 *   - letters, digits, spaces, dots, apostrophes, hyphens, ampersands, round brackets, forward
 *     slashes and commas, with at least one letter (slash and comma added 2026-12-08). Nothing is stripped: an invalid value is refused, never "sanitised".
 *   - existing rows stay NULL (no backfill); readers show "-".
 * The frontend has the same rule in thangive-frontend/src/utils/bankHolder.js; keep the two in step.
 */

export const HOLDER_MAX = 150;
export const HOLDER_PATTERN = /^(?=.*[A-Za-z])[A-Za-z0-9 .'&()/,-]+$/;

const MESSAGES = {
    'string.base': 'Account Holder Name must be text.',
    'string.empty': 'Account Holder Name is required.',
    'any.required': 'Account Holder Name is required.',
    'string.max': `Account Holder Name cannot exceed ${HOLDER_MAX} characters.`,
    'string.pattern.base':
        "Account Holder Name may contain letters, digits, spaces and . ' - & ( ) / , only, and must contain a letter.",
};

/** Joi rule for a value that has already been normalised with normalizeHolder. */
export const holderRule = () => Joi.string().max(HOLDER_MAX).pattern(HOLDER_PATTERN).messages(MESSAGES);

/** Trim and collapse inner whitespace. Non-strings are returned unchanged (Joi then refuses them). */
export function normalizeHolder(value) {
    if (typeof value !== 'string') return value;
    return value.trim().replace(/\s+/g, ' ');
}

/**
 * Comparison key for change detection: normalised and case-insensitive; NULL, undefined and ''
 * are all "no name". A case-only edit therefore does not reset bank verification.
 */
export function holderKey(value) {
    if (value === null || value === undefined) return '';
    return String(normalizeHolder(String(value))).toLowerCase();
}

/**
 * true when the request really changes the stored holder name. A request that omits the field
 * (older client) never counts as a change.
 */
export function holderChanged(oldValue, newData) {
    if (!newData || !Object.prototype.hasOwnProperty.call(newData, 'account_holder_name')) return false;
    if (newData.account_holder_name === undefined) return false;
    return holderKey(oldValue) !== holderKey(newData.account_holder_name);
}

export default { HOLDER_MAX, HOLDER_PATTERN, holderRule, normalizeHolder, holderKey, holderChanged };
