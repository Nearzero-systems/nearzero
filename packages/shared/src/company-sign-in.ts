/**
 * Words and choices for Settings → Sign-in & security and Audit log (spec 49), shared by the
 * control plane and the console.
 */

export const AUDIT_RETENTION_CHOICES = [
  { days: 90, label: "90 days" },
  { days: 180, label: "180 days" },
  { days: 365, label: "1 year" },
  { days: 730, label: "2 years" },
] as const;

export const SESSION_LENGTH_CHOICES = [
  { hours: 12, label: "12 hours" },
  { hours: 24, label: "1 day" },
  { hours: 168, label: "7 days" },
  { hours: 720, label: "30 days" },
] as const;

export const SSO_NAME_MAX = 40;
export const SSO_DOMAINS_MAX = 20;

/** Mail providers anyone can have an address at, which a company's sign-in can't claim. */
export const PUBLIC_MAIL_DOMAINS: readonly string[] = [
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.net",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mac.com",
  "mail.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "pm.me",
  "proton.me",
  "protonmail.com",
  "qq.com",
  "rediffmail.com",
  "yahoo.com",
  "yandex.com",
  "yandex.ru",
  "ymail.com",
  "zoho.com",
  "163.com",
];

/** "Example.com", "@example.com" and "https://example.com/" are all example.com. */
export function normalizeMailDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^.*@/, "")
    .replace(/[/.]+$/, "");
}

/** What is wrong with an email domain for single sign-on, or null. */
export function mailDomainProblem(domain: string): string | null {
  const label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
  if (domain.length > 253 || !new RegExp(`^(${label}\\.)+${label}$`).test(domain)) {
    return `${domain || "This"} isn't an email domain. Write it like example.com.`;
  }
  if (PUBLIC_MAIL_DOMAINS.includes(domain)) {
    return `Anyone can have an address at ${domain}, so it can't be used for single sign-on. Use your company's own domain.`;
  }
  return null;
}
