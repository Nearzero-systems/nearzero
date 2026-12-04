/**
 * What counts as an email address (spec 04 4.1, 4.5, 32.6). The control plane checks every
 * address with these, and the console checks fields with the same rule before anything is sent,
 * so a field never accepts what the server then refuses. Browser-safe: no imports.
 */

export const EMAIL_MAX = 320;

// A pragmatic address check: something@something.tld, no spaces, no angle brackets, and a domain
// of dot-separated labels, none of them empty ("a@b..cc" and "a@.b.cc" are refused, spec 32.23c).
const EMAIL_PATTERN = /^[^\s@<>()[\],;:"]+@(?:[^\s@<>()[\],;:".]+\.)+[^\s@<>()[\],;:".]{2,}$/;

export function isEmailAddress(value: string): boolean {
  return value.length <= EMAIL_MAX && EMAIL_PATTERN.test(value);
}

/** Emails are compared and stored lowercase and trimmed. */
export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}
