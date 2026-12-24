import { isEmailAddress, NAME_MAX, normalizeEmail } from "@nearzero/shared";

/** What an identity provider said about the person who signed in, once it is checked. */
export interface SignInIdentity {
  /** The provider's own name for the person, which never changes with their address. */
  subject: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
}

/** What people read on the sign-in page (spec 49.5); the full reason goes to the audit log. */
export type SsoProblem =
  | "expired"
  | "not-confirmed"
  | "not-member"
  | "domain"
  | "turned-off"
  | "other-account"
  | "full"
  | "unavailable"
  | "off";

/** A sign-in that stops: a word for the person, a reason for the administrator. */
export class SsoRefused extends Error {
  readonly problem: SsoProblem;
  readonly reason: string;
  constructor(problem: SsoProblem, reason: string) {
    super(reason);
    this.name = "SsoRefused";
    this.problem = problem;
    this.reason = reason;
  }
}

export function readEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = normalizeEmail(value);
  return isEmailAddress(email) ? email : null;
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, NAME_MAX) : null;
}

/** First and last names, from their own fields or else from a full name. */
export function readNames(input: {
  first?: unknown;
  last?: unknown;
  full?: unknown;
}): Pick<SignInIdentity, "firstName" | "lastName"> {
  const first = cleanName(input.first);
  const last = cleanName(input.last);
  if (first) return { firstName: first, lastName: last };
  const full = cleanName(input.full);
  // Some providers send the address as the name.
  if (!full || full.includes("@")) return { firstName: null, lastName: last };
  const [given, ...rest] = full.split(" ");
  return { firstName: given ?? null, lastName: rest.join(" ") || last };
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}
