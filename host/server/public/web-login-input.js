// Pairing codes are 6 chars from ABCDEFGHJKLMNPQRSTUVWXYZ23456789 (Host accepts spaces/hyphens,
// case-insensitive). Admin passwords require 8-128 chars (security.mjs MIN_ADMIN_PASSWORD_LENGTH=8),
// so any 6-char alphanumeric code (or 3-3 hyphenated code, length 7) cannot be a valid admin password.
const PAIRING_CODE_PLAIN = /^[A-Z0-9]{6}$/i;
const PAIRING_CODE_HYPHEN = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/i;

export function buildWebPairCredential(raw) {
  const value = typeof raw === 'string' ? raw : '';
  const compact = value.normalize('NFKC').replace(/\s+/g, '');
  if (!compact) return null;
  if (PAIRING_CODE_PLAIN.test(compact)) {
    return { pairingKey: compact.toUpperCase() };
  }
  if (PAIRING_CODE_HYPHEN.test(compact)) {
    return { pairingKey: compact.replace('-', '').toUpperCase() };
  }
  return { password: value };
}
