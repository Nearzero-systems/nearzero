import { constants, createHash, createPublicKey, type JsonWebKeyInput, verify } from "node:crypto";
import { checkOutboundHost, OutboundRefused } from "../../security/outbound.ts";
import type { ControlServices } from "../../services.ts";
import { domainOf, readEmail, readNames, type SignInIdentity, SsoRefused } from "./facts.ts";

/**
 * OpenID Connect as a relying party (spec 49.4): authorization code with PKCE, and an ID token
 * whose signature, issuer, audience, times and nonce are all checked. Only an instance
 * administrator chooses the provider, so it may be on a private network, but never over plain
 * HTTP unless it runs on this machine.
 */

const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 512 * 1024;
const CLOCK_SKEW_SECONDS = 180;
const KEYS_KEPT_MS = 60 * 60 * 1000;
/** Keys are read again for an unknown key at most this often. */
const KEYS_RETRY_MS = 30 * 1000;
const GOOGLE_ISSUER = "https://accounts.google.com";
/** Microsoft's sign-in hosts, where a user name is an address the organization gives out. */
const MICROSOFT_HOSTS = [
  "login.microsoftonline.com",
  "login.microsoftonline.us",
  "login.partner.microsoftonline.cn",
];

/** A problem with the provider's settings or answers, in the administrator's words. */
export class OidcError extends Error {
  /** The provider couldn't be reached or failed, so trying again may help. */
  readonly unavailable: boolean;
  /** The issuer the provider named instead of the one it was asked for. */
  readonly named: string | null;
  constructor(message: string, unavailable = false, named: string | null = null) {
    super(message);
    this.name = "OidcError";
    this.unavailable = unavailable;
    this.named = named;
  }
}

export interface OidcMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  /** How the client secret is sent. */
  tokenAuth: "basic" | "post";
}

type Json = Record<string, unknown>;

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** The address when it is https, or http on this machine; null otherwise. */
export function providerAddress(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLocalHost(url.hostname) ? url : null;
}

const TENANT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * The issuer in what an administrator pastes: an address without https://, the page the
 * configuration is read from, Okta's admin address, or a Microsoft directory (tenant) ID with or
 * without the address around it. Anything else stays as it was typed.
 */
export function readIssuer(typed: string): string {
  const value = typed.trim();
  if (TENANT_ID.test(value)) return `https://${MICROSOFT_HOSTS[0]}/${value.toLowerCase()}/v2.0`;
  if (value === "") return "";
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return value;
  }
  if (!url.hostname.includes(".") && !isLocalHost(url.hostname)) return value;
  const host = url.hostname.replace(/-admin(?=\.(?:okta|oktapreview|okta-emea)\.com$)/, "");
  if (host !== url.hostname) return `https://${host}`;
  const path = url.pathname.replace(/\/\.well-known\/.*$/, "").replace(/\/+$/, "");
  const microsoft = host === "sts.windows.net" ? MICROSOFT_HOSTS[0] : host;
  const [, tenant] = path.split("/");
  if (tenant && microsoft && MICROSOFT_HOSTS.includes(microsoft)) {
    return `https://${microsoft}/${tenant.toLowerCase()}/v2.0`;
  }
  return `${url.origin}${path}`;
}

async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new OidcError("The identity provider's answer is too large.");
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function call(
  services: ControlServices,
  address: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; type: string; text: string }> {
  const url = providerAddress(address);
  if (!url) throw new OidcError(`${address} isn't an https address.`);
  try {
    await checkOutboundHost(url.hostname, services.resolveHost, true);
    const response = await services.http(url.toString(), {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new OidcError(`${url.host} redirects to another address. Use the final address.`);
    }
    return {
      status: response.status,
      type: response.headers.get("content-type") ?? "",
      text: await readLimited(response),
    };
  } catch (error) {
    if (error instanceof OidcError) throw error;
    if (error instanceof OutboundRefused) {
      throw new OidcError(`Nearzero couldn't find ${url.hostname}. Check the address.`, true);
    }
    throw new OidcError(`Nearzero couldn't reach ${url.host}.`, true);
  }
}

function asObject(text: string, what: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
  } catch {
    // Told below.
  }
  throw new OidcError(`${what} isn't valid JSON.`);
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** Reads the provider's configuration, which must name the same issuer. */
export async function discover(services: ControlServices, issuer: string): Promise<OidcMetadata> {
  const answer = await call(
    services,
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  );
  if (answer.status !== 200) {
    throw new OidcError(
      `${new URL(issuer).host} answered ${answer.status} for its OpenID configuration. Check the issuer address.`,
      answer.status >= 500,
    );
  }
  const found = asObject(answer.text, "The provider's OpenID configuration");
  const named = text(found.issuer);
  if (!named || named.replace(/\/+$/, "") !== issuer.replace(/\/+$/, "")) {
    throw new OidcError(
      named?.includes("{tenantid}")
        ? "This Microsoft address is for every organization. Paste your own Directory (tenant) ID instead."
        : `The provider calls itself ${named ?? "nothing"}, not ${issuer}. Use that issuer address.`,
      false,
      named,
    );
  }
  const authorizationEndpoint = providerAddress(found.authorization_endpoint)?.toString();
  const tokenEndpoint = providerAddress(found.token_endpoint)?.toString();
  const jwksUri = providerAddress(found.jwks_uri)?.toString();
  if (!authorizationEndpoint || !tokenEndpoint || !jwksUri) {
    throw new OidcError("The provider's OpenID configuration has no usable https addresses.");
  }
  const methods = strings(found.token_endpoint_auth_methods_supported);
  return {
    // As the provider writes it: tokens carry exactly this.
    issuer: named,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    userinfoEndpoint: providerAddress(found.userinfo_endpoint)?.toString() ?? null,
    tokenAuth: methods.length === 0 || methods.includes("client_secret_basic") ? "basic" : "post",
  };
}

/**
 * The issuer an administrator means. An address whose configuration names another issuer on the
 * same host (a Microsoft domain name instead of its ID) becomes that one, once it says the same.
 */
export async function confirmIssuer(services: ControlServices, issuer: string): Promise<string> {
  try {
    await discover(services, issuer);
    return issuer;
  } catch (error) {
    const named = error instanceof OidcError ? error.named : null;
    const host = providerAddress(named)?.host;
    if (!named || named.includes("{") || host !== new URL(issuer).host) throw error;
    const found = readIssuer(named);
    await discover(services, found);
    return found;
  }
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function authorizationUrl(
  metadata: OidcMetadata,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    nonce: string;
    verifier: string;
    loginHint?: string | null;
  },
): string {
  const url = new URL(metadata.authorizationEndpoint);
  const set = (name: string, value: string) => url.searchParams.set(name, value);
  set("response_type", "code");
  set("client_id", input.clientId);
  set("redirect_uri", input.redirectUri);
  set("scope", "openid email profile");
  set("state", input.state);
  set("nonce", input.nonce);
  set("code_challenge", pkceChallenge(input.verifier));
  set("code_challenge_method", "S256");
  if (input.loginHint) set("login_hint", input.loginHint);
  return url.toString();
}

export async function exchangeCode(
  services: ControlServices,
  metadata: OidcMetadata,
  input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    verifier: string;
  },
): Promise<{ idToken: string; accessToken: string | null }> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (metadata.tokenAuth === "basic") {
    // Each part is form-encoded before it is joined (RFC 6749, 2.3.1).
    const part = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    const pair = `${part(input.clientId)}:${part(input.clientSecret)}`;
    headers.authorization = `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
  } else {
    form.set("client_id", input.clientId);
    form.set("client_secret", input.clientSecret);
  }
  const answer = await call(services, metadata.tokenEndpoint, {
    method: "POST",
    headers,
    body: form.toString(),
  });
  if (answer.status !== 200) {
    let said = "";
    try {
      const body = asObject(answer.text, "The answer");
      said = text(body.error_description) ?? text(body.error) ?? "";
    } catch {
      // Only the status is known.
    }
    const word = said.slice(0, 200) || `it answered ${answer.status}`;
    throw new OidcError(
      /invalid_client|client secret|unauthorized/i.test(answer.text)
        ? `The provider refused the client ID or secret: ${word}`
        : `The provider refused the sign-in code: ${word}`,
      answer.status >= 500,
    );
  }
  const body = asObject(answer.text, "The provider's token answer");
  const idToken = text(body.id_token);
  if (!idToken) throw new OidcError("The provider sent no ID token.");
  return { idToken, accessToken: text(body.access_token) };
}

// ---- The ID token

const ALGORITHMS: Record<string, { hash: string; type: "rsa" | "ec"; curve?: string; pss?: true }> =
  {
    RS256: { hash: "sha256", type: "rsa" },
    RS384: { hash: "sha384", type: "rsa" },
    RS512: { hash: "sha512", type: "rsa" },
    PS256: { hash: "sha256", type: "rsa", pss: true },
    ES256: { hash: "sha256", type: "ec", curve: "P-256" },
    ES384: { hash: "sha384", type: "ec", curve: "P-384" },
  };

type Jwk = Record<string, unknown> & { kid?: unknown; use?: unknown; alg?: unknown };

/** The providers' signing keys, kept an hour. */
export class ProviderKeys {
  readonly #kept = new Map<string, { keys: Jwk[]; at: number }>();

  async read(services: ControlServices, uri: string, fresh = false): Promise<Jwk[]> {
    const now = services.now();
    const kept = this.#kept.get(uri);
    if (kept && now - kept.at < (fresh ? KEYS_RETRY_MS : KEYS_KEPT_MS)) return kept.keys;
    const answer = await call(services, uri);
    if (answer.status !== 200) {
      throw new OidcError(`The provider's signing keys answered ${answer.status}.`, true);
    }
    const found = asObject(answer.text, "The provider's list of signing keys").keys;
    const keys = (Array.isArray(found) ? found : []).filter(
      (key): key is Jwk => !!key && typeof key === "object",
    );
    if (this.#kept.size > 100) this.#kept.clear();
    this.#kept.set(uri, { keys, at: now });
    return keys;
  }
}

function part(value: string, what: string): Json {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new OidcError("The ID token isn't well formed.");
  return asObject(Buffer.from(value, "base64url").toString("utf8"), `The ID token's ${what}`);
}

export async function verifyIdToken(
  services: ControlServices,
  keys: ProviderKeys,
  metadata: OidcMetadata,
  token: string,
  expected: { clientId: string; nonce: string },
): Promise<Json> {
  const [rawHeader, rawClaims, rawSignature, ...rest] = token.split(".");
  if (!rawHeader || !rawClaims || !rawSignature || rest.length > 0) {
    throw new OidcError("The ID token isn't well formed.");
  }
  const header = part(rawHeader, "header");
  const algorithm = Object.hasOwn(ALGORITHMS, String(header.alg))
    ? ALGORITHMS[String(header.alg)]
    : undefined;
  if (!algorithm) {
    throw new OidcError(
      `The ID token is signed with ${text(header.alg) ?? "nothing"}. Set RS256 at your identity provider.`,
    );
  }
  if (header.crit !== undefined) throw new OidcError("The ID token asks for an unknown extension.");

  const fits = (key: Jwk): boolean =>
    key.kty === (algorithm.type === "rsa" ? "RSA" : "EC") &&
    (algorithm.curve === undefined || key.crv === algorithm.curve) &&
    (key.use === undefined || key.use === "sig") &&
    (key.alg === undefined || key.alg === header.alg) &&
    (header.kid === undefined || key.kid === header.kid);
  let candidates = (await keys.read(services, metadata.jwksUri)).filter(fits);
  if (candidates.length === 0) {
    candidates = (await keys.read(services, metadata.jwksUri, true)).filter(fits);
  }
  const data = Buffer.from(`${rawHeader}.${rawClaims}`, "ascii");
  const signature = Buffer.from(rawSignature, "base64url");
  const genuine = candidates.some((jwk) => {
    try {
      const key = createPublicKey({ key: jwk, format: "jwk" } as JsonWebKeyInput);
      if (algorithm.type === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
        return false;
      }
      return verify(
        algorithm.hash,
        data,
        algorithm.type === "ec"
          ? { key, dsaEncoding: "ieee-p1363" }
          : algorithm.pss
            ? {
                key,
                padding: constants.RSA_PKCS1_PSS_PADDING,
                saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
              }
            : { key, padding: constants.RSA_PKCS1_PADDING },
        signature,
      );
    } catch {
      return false;
    }
  });
  if (!genuine) throw new OidcError("The ID token's signature doesn't match the provider's keys.");

  const claims = part(rawClaims, "contents");
  if (claims.iss !== metadata.issuer) {
    throw new OidcError(`The ID token comes from ${text(claims.iss) ?? "nobody"}.`);
  }
  const audience = typeof claims.aud === "string" ? [claims.aud] : strings(claims.aud);
  if (!audience.includes(expected.clientId)) {
    throw new OidcError("The ID token is for another application.");
  }
  if ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== expected.clientId) {
    throw new OidcError("The ID token was given to another application.");
  }
  const now = services.now() / 1000;
  if (typeof claims.exp !== "number" || now - CLOCK_SKEW_SECONDS >= claims.exp) {
    throw new OidcError("The ID token has expired. Check this server's clock.");
  }
  if (typeof claims.iat !== "number" || claims.iat > now + CLOCK_SKEW_SECONDS) {
    throw new OidcError("The ID token is from the future. Check this server's clock.");
  }
  if (typeof claims.nbf === "number" && claims.nbf > now + CLOCK_SKEW_SECONDS) {
    throw new OidcError("The ID token isn't valid yet. Check this server's clock.");
  }
  if (claims.nonce !== expected.nonce) {
    throw new OidcError("The ID token belongs to another sign-in.");
  }
  return claims;
}

/** Who the claims are, with the address read from the userinfo endpoint when it is missing. */
export async function identityFrom(
  services: ControlServices,
  metadata: OidcMetadata,
  claims: Json,
  accessToken: string | null,
  domains: readonly string[],
): Promise<SignInIdentity> {
  const subject = text(claims.sub);
  if (!subject || subject.length > 1024) throw new OidcError("The ID token names nobody.");
  let known = claims;
  if (!readEmail(claims.email) && metadata.userinfoEndpoint && accessToken) {
    const answer = await call(services, metadata.userinfoEndpoint, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (answer.status === 200 && /^application\/json\b/i.test(answer.type)) {
      const more = asObject(answer.text, "The provider's answer about the person");
      if (more.sub !== subject) {
        throw new OidcError("The provider's answer about the person is about someone else.");
      }
      known = { ...more, ...claims };
    }
  }
  const microsoft = MICROSOFT_HOSTS.includes(new URL(metadata.issuer).hostname);
  const email = readEmail(known.email) ?? (microsoft ? readEmail(known.preferred_username) : null);
  if (!email) {
    throw new OidcError(
      "The provider sent no email address. Allow the email scope for this application, and give the person an address.",
    );
  }
  if (known.email_verified === false || known.email_verified === "false") {
    throw new OidcError(`The provider says ${email} isn't confirmed.`);
  }
  if (metadata.issuer === GOOGLE_ISSUER) {
    // Any Google account can use a Google client, so the organization must be ours.
    const organization = text(claims.hd)?.toLowerCase();
    if (!organization || !domains.includes(organization)) {
      throw new SsoRefused(
        "domain",
        `${email} isn't an account of ${domains.join(" or ")} at Google (it belongs to ${organization ?? "no organization"}).`,
      );
    }
    if (domainOf(email) !== organization && !domains.includes(domainOf(email))) {
      throw new SsoRefused("domain", `${email} isn't at ${domains.join(" or ")}.`);
    }
  }
  return {
    subject,
    email,
    ...readNames({ first: known.given_name, last: known.family_name, full: known.name }),
  };
}

/** The provider's error on the way back, as a reason. */
export function describeProviderError(error: string, description: string | null): string {
  const detail = (description ?? error).replace(/\p{Cc}/gu, " ").slice(0, 300);
  return error === "access_denied"
    ? `The identity provider didn't let the person in: ${detail}`
    : `The identity provider answered with an error: ${detail}`;
}
