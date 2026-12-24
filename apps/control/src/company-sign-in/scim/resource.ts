import { readEmail, readNames } from "../sso/facts.ts";

/**
 * What SCIM requests say (RFC 7643, RFC 7644), read into the few things Nearzero keeps about a
 * person. Attributes it doesn't keep are ignored, as identity providers expect.
 */

export const SCHEMAS = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  list: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patch: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
  provider: "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
  resourceType: "urn:ietf:params:scim:schemas:core:2.0:ResourceType",
  schema: "urn:ietf:params:scim:schemas:core:2.0:Schema",
} as const;

export type ScimType =
  | "invalidFilter"
  | "invalidSyntax"
  | "invalidPath"
  | "invalidValue"
  | "uniqueness"
  | "mutability";

export class ScimError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 415 | 501;
  readonly scimType: ScimType | null;
  constructor(status: ScimError["status"], detail: string, scimType: ScimType | null = null) {
    super(detail);
    this.name = "ScimError";
    this.status = status;
    this.scimType = scimType;
  }
}

const bad = (detail: string, type: ScimType) => new ScimError(400, detail, type);

/** What a request sets. What it doesn't mention stays undefined. */
export interface UserChange {
  userName?: string;
  /** Addresses in the order they are tried. */
  emails?: string[];
  externalId?: string | null;
  firstName?: string;
  lastName?: string | null;
  /** A whole name, used when the parts aren't sent. */
  fullName?: string;
  active?: boolean;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** SCIM attribute names don't depend on case (RFC 7643, 2.1). */
function lowerKeys(value: Json): Json {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toLowerCase(), item]));
}

function readActive(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  // Microsoft Entra sends "True" and "False".
  if (typeof value === "string" && /^(true|false)$/i.test(value)) return /^true$/i.test(value);
  throw bad("active must be true or false.", "invalidValue");
}

function readEmails(value: unknown): string[] {
  const items = (Array.isArray(value) ? value : [value])
    .map((item): Json => (isObject(item) ? lowerKeys(item) : { value: item }))
    .map((item) => ({
      email: readEmail(item.value),
      first: item.primary === true || /^true$/i.test(String(item.primary)) ? 0 : 1,
      work: String(item.type).toLowerCase() === "work" ? 0 : 1,
    }))
    .filter((item): item is typeof item & { email: string } => item.email !== null)
    .sort((a, b) => a.first - b.first || a.work - b.work);
  return items.map((item) => item.email);
}

function setAttribute(change: UserChange, name: string, value: unknown): void {
  switch (name) {
    case "username": {
      if (typeof value !== "string" || !value.trim() || value.trim().length > 320) {
        throw bad("userName must be 1 to 320 characters.", "invalidValue");
      }
      change.userName = value.trim();
      return;
    }
    case "externalid": {
      if (value !== null && (typeof value !== "string" || value.length > 1024)) {
        throw bad("externalId must be at most 1024 characters.", "invalidValue");
      }
      change.externalId = value || null;
      return;
    }
    case "active":
      change.active = readActive(value);
      return;
    case "emails":
    case "emails.value":
      change.emails = readEmails(value);
      return;
    case "name":
      if (isObject(value)) {
        for (const [part, item] of Object.entries(value)) {
          setAttribute(change, `name.${part.toLowerCase()}`, item);
        }
      }
      return;
    case "name.givenname": {
      const { firstName } = readNames({ first: value });
      if (firstName) change.firstName = firstName;
      return;
    }
    case "name.familyname":
      change.lastName = readNames({ last: value }).lastName;
      return;
    case "name.formatted":
      if (typeof value === "string") change.fullName = value;
      return;
    case "displayname":
      if (typeof value === "string") change.fullName ??= value;
      return;
    default:
  }
}

function setAll(change: UserChange, value: Json): void {
  for (const [name, item] of Object.entries(value)) setAttribute(change, attributeName(name), item);
}

/** A name without its schema prefix, in lower case. */
function attributeName(path: string): string {
  const prefix = `${SCHEMAS.user.toLowerCase()}:`;
  const name = path.trim().toLowerCase();
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** A whole user, for create and replace. */
export function readUser(body: unknown): UserChange & { userName: string } {
  if (!isObject(body)) throw bad("Send a SCIM user as a JSON object.", "invalidSyntax");
  const change: UserChange = {};
  setAll(change, body);
  if (!change.userName) throw bad("userName is required.", "invalidValue");
  return { ...change, userName: change.userName };
}

/** The operations of a PATCH, put together in order. */
export function readPatch(body: unknown): UserChange {
  const operations = isObject(body) ? lowerKeys(body).operations : undefined;
  if (!Array.isArray(operations) || operations.length === 0 || operations.length > 100) {
    throw bad("Send a PatchOp with 1 to 100 Operations.", "invalidSyntax");
  }
  const change: UserChange = {};
  for (const item of operations) {
    const operation = isObject(item) ? lowerKeys(item) : {};
    const op = String(operation.op).toLowerCase();
    if (!["add", "replace", "remove"].includes(op)) {
      throw bad("op must be add, replace or remove.", "invalidSyntax");
    }
    const path = operation.path;
    if (path === undefined || path === null || path === "") {
      if (op === "remove") throw bad("remove needs a path.", "invalidPath");
      if (!isObject(operation.value)) throw bad("value must be an object.", "invalidValue");
      setAll(change, operation.value);
      continue;
    }
    if (typeof path !== "string") throw bad("path must be text.", "invalidPath");
    // emails[type eq "work"].value names one address; there is only one here.
    const name = attributeName(path).replace(/\[[^\]]*\]/, "");
    if (op === "remove") {
      // The rest is what an account is made of, and stays.
      if (name === "externalid") change.externalId = null;
      if (name === "name.familyname") change.lastName = null;
      continue;
    }
    setAttribute(change, name, operation.value);
  }
  return change;
}

export interface UserFilter {
  by: "id" | "userName" | "externalId" | "email";
  value: string;
}

const FILTER_NAMES: Record<string, UserFilter["by"]> = {
  id: "id",
  username: "userName",
  externalid: "externalId",
  emails: "email",
  "emails.value": "email",
};

/** The one kind of filter identity providers send: an attribute that equals a text. */
export function readFilter(text: string | undefined): UserFilter | null {
  if (!text?.trim()) return null;
  // emails[type eq "work"].value eq "x" and emails[value eq "x"] ask the same thing.
  const plain = text
    .trim()
    .replace(/^emails\[\s*type\s+eq\s+"[^"]*"\s*\]/i, "emails")
    .replace(/^emails\[\s*value\s+(eq\s+"(?:[^"\\]|\\.)*")\s*\]$/i, "emails.value $1");
  const match = /^([\w:.]+)\s+eq\s+("(?:[^"\\]|\\.)*")$/i.exec(plain);
  const by = match ? FILTER_NAMES[attributeName(match[1] as string)] : undefined;
  let value: unknown;
  try {
    value = match ? JSON.parse(match[2] as string) : undefined;
  } catch {
    value = undefined;
  }
  if (!by || typeof value !== "string") {
    throw bad(
      "Only userName, externalId, emails.value and id can be filtered, with eq.",
      "invalidFilter",
    );
  }
  return { by, value };
}

/** startIndex counts from 1; anything lower means 1 (RFC 7644, 3.4.2.4). */
export function readPage(startIndex: string | undefined, count: string | undefined) {
  const number = (text: string | undefined, fallback: number) => {
    const value = Number.parseInt(text ?? "", 10);
    return Number.isNaN(value) ? fallback : value;
  };
  return {
    startIndex: Math.min(Math.max(number(startIndex, 1), 1), 1_000_000),
    count: Math.min(Math.max(number(count, 100), 0), 200),
  };
}
