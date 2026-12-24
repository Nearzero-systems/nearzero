import { AppError } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../../audit/audit.ts";
import type { AttemptLimit } from "../../identity/attempts.ts";
import { createSession } from "../../identity/sessions.ts";
import { sendWelcome } from "../../members/invitations.ts";
import { hashToken, randomToken } from "../../security/tokens.ts";
import type { ControlServices } from "../../services.ts";
import {
  type ConnectionRow,
  findConnection,
  oidcRedirectUri,
  openClientSecret,
  samlProvider,
  type TestResult,
} from "./connections.ts";
import { type SignInIdentity, type SsoProblem, SsoRefused } from "./facts.ts";
import {
  authorizationUrl,
  describeProviderError,
  discover,
  exchangeCode,
  identityFrom,
  OidcError,
  ProviderKeys,
  verifyIdToken,
} from "./oidc.ts";
import { checkDomain, resolvePerson } from "./people.ts";
import { checkSamlResponse, claimedRequestId, readSamlMessage, requestUrl } from "./saml.ts";
import { type XmlElement, XmlError } from "./xml.ts";
import { readCertificate } from "./xml-signature.ts";

/**
 * One single sign-on from the button to a session (spec 49.4). Each has a row in sso_flow for 10
 * minutes: what was asked, which browser asked (by a cookie), and that it was answered once. A
 * test runs the same way for an administrator and only says what came back.
 */

export const FLOW_SECONDS = 10 * 60;
/** How long a checked SAML answer waits for the browser that began. */
const TICKET_SECONDS = 2 * 60;

/** Sign-ins begun from one client address: a whole office behind one address still fits. */
export const SSO_START_LIMIT: AttemptLimit = {
  bucket: "sso-start",
  max: 200,
  windowSeconds: 15 * 60,
};

const keys = new WeakMap<ControlServices, ProviderKeys>();
function providerKeys(services: ControlServices): ProviderKeys {
  let found = keys.get(services);
  if (!found) {
    found = new ProviderKeys();
    keys.set(services, found);
  }
  return found;
}

// ---- Beginning

export interface BeginInput {
  connection: ConnectionRow;
  purpose: "sign-in" | "test";
  /** The administrator testing it. */
  personId?: string;
  address: string;
  nextPath?: string | null;
  loginHint?: string | null;
  /** The cookie already in this browser, kept so two tabs can sign in at once. */
  browserToken?: string | null;
}

export async function beginSignOn(
  services: ControlServices,
  input: BeginInput,
): Promise<{ url: string; browserToken: string }> {
  const { connection, address } = input;
  const browserToken =
    input.browserToken && /^[\w-]{43}$/.test(input.browserToken)
      ? input.browserToken
      : randomToken(32);
  const state = randomToken(32);
  const flow = {
    connection_id: connection.id,
    purpose: input.purpose,
    person_id: input.personId ?? null,
    state_hash: hashToken(state),
    browser_hash: hashToken(browserToken),
    address,
    next_path: input.nextPath ?? null,
    expires_at: sql<Date>`now() + make_interval(secs => ${FLOW_SECONDS})`,
  };
  if (connection.oidc) {
    const metadata = await discover(services, connection.oidc.issuer);
    const nonce = randomToken(32);
    const verifier = randomToken(48);
    await services.db
      .insertInto("sso_flow")
      .values({ ...flow, oidc_nonce: nonce, oidc_verifier: verifier })
      .execute();
    const url = authorizationUrl(metadata, {
      clientId: connection.oidc.clientId,
      redirectUri: oidcRedirectUri(address),
      state,
      nonce,
      verifier,
      loginHint: input.loginHint ?? null,
    });
    return { url, browserToken };
  }
  if (!connection.saml) throw new Error("The connection has no provider settings.");
  // An XML ID can't start with a digit.
  const requestId = `_${randomToken(24)}`;
  await services.db
    .insertInto("sso_flow")
    .values({ ...flow, saml_request_id: requestId })
    .execute();
  const url = requestUrl({
    requestId,
    signInUrl: connection.saml.signInUrl,
    provider: samlProvider(address, connection.workspaceId),
    now: services.now(),
  });
  return { url, browserToken };
}

/**
 * Whether this browser has an unanswered sign-in at the connection. A provider that answers
 * without naming the request it answers would otherwise send people round in circles.
 */
export async function hasOpenFlow(
  services: ControlServices,
  connectionId: string,
  browserToken: string | null,
): Promise<boolean> {
  if (!browserToken) return false;
  const row = await services.db
    .selectFrom("sso_flow")
    .select("id")
    .where("connection_id", "=", connectionId)
    .where("browser_hash", "=", hashToken(browserToken))
    .where("answered_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`)
    .executeTakeFirst();
  return row !== undefined;
}

// ---- Answers

export interface FlowRow {
  id: string;
  purpose: "sign-in" | "test";
  personId: string | null;
  address: string;
  nextPath: string | null;
  nonce: string | null;
  verifier: string | null;
  requestId: string | null;
  facts: SignInIdentity | null;
  connection: ConnectionRow;
}

export interface SignOnContext {
  client: { address: string };
  userAgent: string | null;
}

export type SignOnOutcome =
  | { kind: "signed-in"; token: string; nextPath: string | null }
  | { kind: "tested"; workspaceSlug: string };

/** A sign-in that stopped, with whose it was when that is known. */
export class SignOnFailed extends Error {
  constructor(
    readonly problem: SsoProblem,
    readonly flow: FlowRow | null,
  ) {
    super(problem);
    this.name = "SignOnFailed";
  }
}

const flowColumns = [
  "id",
  "connection_id",
  "purpose",
  "person_id",
  "address",
  "next_path",
  "oidc_nonce",
  "oidc_verifier",
  "saml_request_id",
  "facts",
] as const;

type RawFlow = {
  id: string;
  connection_id: string;
  purpose: "sign-in" | "test";
  person_id: string | null;
  address: string;
  next_path: string | null;
  oidc_nonce: string | null;
  oidc_verifier: string | null;
  saml_request_id: string | null;
  facts: unknown;
};

async function withConnection(services: ControlServices, row: RawFlow): Promise<FlowRow> {
  const connection = await findConnection(services.db, { id: row.connection_id });
  if (!connection) throw new SignOnFailed("off", null);
  return {
    id: row.id,
    purpose: row.purpose,
    personId: row.person_id,
    address: row.address,
    nextPath: row.next_path,
    nonce: row.oidc_nonce,
    verifier: row.oidc_verifier,
    requestId: row.saml_request_id,
    facts: (row.facts as SignInIdentity | null) ?? null,
    connection,
  };
}

/** The provider's way back with a code (OpenID Connect), for the browser that began. */
export async function answerOidc(
  services: ControlServices,
  input: {
    state: string | null;
    code: string | null;
    error: string | null;
    errorDescription: string | null;
    /** The issuer the answer names (RFC 9207), when it does. */
    issuer: string | null;
    browserToken: string | null;
  },
  context: SignOnContext,
): Promise<SignOnOutcome> {
  if (!input.state || !input.browserToken) throw new SignOnFailed("expired", null);
  // Claimed in one statement, so a code is only ever tried once.
  const row = await services.db
    .updateTable("sso_flow")
    .set({ answered_at: sql<Date>`now()` })
    .where("state_hash", "=", hashToken(input.state))
    .where("browser_hash", "=", hashToken(input.browserToken))
    .where("answered_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`)
    .where("oidc_nonce", "is not", null)
    .returning(flowColumns)
    .executeTakeFirst();
  if (!row) throw new SignOnFailed("expired", null);
  const flow = await withConnection(services, row);
  return finish(services, flow, context, async () => {
    const { oidc } = flow.connection;
    if (!oidc || !flow.nonce || !flow.verifier) {
      throw new OidcError("The connection was changed during this sign-in.");
    }
    if (input.error) {
      throw new OidcError(describeProviderError(input.error, input.errorDescription));
    }
    if (!input.code) throw new OidcError("The identity provider sent no code.");
    const metadata = await discover(services, oidc.issuer);
    if (input.issuer !== null && input.issuer !== metadata.issuer) {
      throw new OidcError(`The answer comes from ${input.issuer}, not ${metadata.issuer}.`);
    }
    const tokens = await exchangeCode(services, metadata, {
      code: input.code,
      clientId: oidc.clientId,
      clientSecret: openClientSecret(services, flow.connection),
      redirectUri: oidcRedirectUri(flow.address),
      verifier: flow.verifier,
    });
    const claims = await verifyIdToken(services, providerKeys(services), metadata, tokens.idToken, {
      clientId: oidc.clientId,
      nonce: flow.nonce,
    });
    return identityFrom(services, metadata, claims, tokens.accessToken, flow.connection.domains);
  });
}

export type SamlArrival =
  /** The browser that began collects the checked answer with this ticket. */
  | { kind: "ticket"; ticket: string; address: string }
  /** Nothing of ours was answered: begin a sign-in for the connection. */
  | { kind: "unasked"; connection: ConnectionRow };

/**
 * The provider's POST with a SAML answer. It comes from another site and carries no cookie, so
 * it signs nobody in: the checked facts wait for the browser that began.
 */
export async function receiveSaml(
  services: ControlServices,
  workspaceId: string,
  encoded: string,
  context: SignOnContext,
): Promise<SamlArrival> {
  const connection = await findConnection(services.db, { workspaceId });
  if (!connection?.saml) throw new SignOnFailed("off", null);
  let root: XmlElement;
  try {
    root = readSamlMessage(encoded);
  } catch (error) {
    // Anyone can post here, so what can't be tied to a sign-in isn't recorded.
    if (error instanceof XmlError) throw new SignOnFailed("not-confirmed", null);
    throw error;
  }
  const requestId = claimedRequestId(root);
  if (!requestId) return { kind: "unasked", connection };
  const row = await services.db
    .selectFrom("sso_flow")
    .select(flowColumns)
    .where("saml_request_id", "=", requestId)
    .where("connection_id", "=", connection.id)
    .where("answered_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`)
    .executeTakeFirst();
  if (!row) throw new SignOnFailed("expired", null);
  const flow = await withConnection(services, row);
  let facts: SignInIdentity;
  try {
    facts = checkSamlResponse(root, {
      idpEntityId: connection.saml.entityId,
      certificates: connection.saml.certificates.map(readCertificate),
      provider: samlProvider(flow.address, connection.workspaceId),
      requestId,
      now: services.now(),
    }).identity;
  } catch (error) {
    return stop(services, flow, context, error);
  }
  const ticket = randomToken(32);
  const claimed = await services.db
    .updateTable("sso_flow")
    .set({
      answered_at: sql<Date>`now()`,
      ticket_hash: hashToken(ticket),
      facts: JSON.stringify(facts),
      expires_at: sql<Date>`now() + make_interval(secs => ${TICKET_SECONDS})`,
    })
    .where("id", "=", flow.id)
    .where("answered_at", "is", null)
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1) throw new SignOnFailed("expired", null);
  return { kind: "ticket", ticket, address: flow.address };
}

/** The browser's return after its provider's SAML answer was checked. */
export async function collectSaml(
  services: ControlServices,
  input: { ticket: string | null; browserToken: string | null },
  context: SignOnContext,
): Promise<SignOnOutcome> {
  if (!input.ticket || !input.browserToken) throw new SignOnFailed("expired", null);
  const row = await services.db
    .updateTable("sso_flow")
    .set({ finished_at: sql<Date>`now()`, ticket_hash: null })
    .where("ticket_hash", "=", hashToken(input.ticket))
    .where("browser_hash", "=", hashToken(input.browserToken))
    .where("finished_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`)
    .returning(flowColumns)
    .executeTakeFirst();
  if (!row) throw new SignOnFailed("expired", null);
  const flow = await withConnection(services, row);
  return finish(services, flow, context, async () => {
    if (!flow.facts) throw new XmlError("The checked answer is gone.");
    return flow.facts;
  });
}

// ---- The end of it

async function finish(
  services: ControlServices,
  flow: FlowRow,
  context: SignOnContext,
  identify: () => Promise<SignInIdentity>,
): Promise<SignOnOutcome> {
  const { connection } = flow;
  try {
    if (flow.purpose === "sign-in" && !connection.enabled) {
      throw new SsoRefused("off", "Single sign-on is turned off.");
    }
    const identity = await identify();
    if (flow.purpose === "test") {
      checkDomain(connection, identity.email);
      const name = [identity.firstName, identity.lastName].filter(Boolean).join(" ");
      await recordTest(services, flow, context, {
        ok: true,
        message: name ? `${name}, ${identity.email}` : identity.email,
      });
      return { kind: "tested", workspaceSlug: connection.workspaceSlug };
    }
    const admitted = await services.db
      .transaction()
      .execute((trx) => resolvePerson(trx, connection, identity));
    const session = await createSession(services.db, {
      personId: admitted.personId,
      clientAddress: context.client.address,
      userAgent: context.userAgent,
      activeWorkspaceId: connection.workspaceId,
      ssoConnectionId: connection.id,
    });
    const actor = {
      kind: "person" as const,
      personId: admitted.personId,
      label: identity.email,
      clientAddress: context.client.address,
    };
    if (admitted.joinedAs) {
      await recordAudit(services.db, services.log, actor, {
        action: "member.joined",
        workspaceId: connection.workspaceId,
        target: { kind: "person", id: admitted.personId },
        details: { role: admitted.joinedAs, connection: connection.name },
      });
      if (!admitted.created || identity.firstName) {
        void sendWelcome(services, {
          personId: admitted.personId,
          workspaceId: connection.workspaceId,
        });
      }
    }
    await recordAudit(services.db, services.log, actor, {
      action: "auth.sign-in",
      workspaceId: connection.workspaceId,
      details: { connection: connection.name },
    });
    return { kind: "signed-in", token: session.token, nextPath: flow.nextPath };
  } catch (error) {
    return stop(services, flow, context, error);
  }
}

function problemOf(error: unknown): { problem: SsoProblem; reason: string } | null {
  if (error instanceof SsoRefused) return { problem: error.problem, reason: error.reason };
  if (error instanceof XmlError) return { problem: "not-confirmed", reason: error.message };
  if (error instanceof OidcError) {
    return { problem: error.unavailable ? "unavailable" : "not-confirmed", reason: error.message };
  }
  return null;
}

/** Tells the administrator why, and the person in a few words. */
async function stop(
  services: ControlServices,
  flow: FlowRow,
  context: SignOnContext,
  error: unknown,
): Promise<never> {
  const found = problemOf(error);
  if (!found) throw error;
  if (flow.purpose === "test") {
    await recordTest(services, flow, context, { ok: false, message: found.reason });
  } else {
    await recordProblem(services, flow.connection, context, found.reason);
  }
  throw new SignOnFailed(found.problem, flow);
}

export async function recordProblem(
  services: ControlServices,
  connection: ConnectionRow,
  context: SignOnContext,
  reason: string,
): Promise<void> {
  await services.db
    .updateTable("sso_connection")
    .set({ last_problem: reason.slice(0, 1000), last_problem_at: new Date(services.now()) })
    .where("id", "=", connection.id)
    .execute();
  await recordAudit(
    services.db,
    services.log,
    { kind: "person", personId: null, clientAddress: context.client.address },
    {
      action: "auth.sso-refused",
      workspaceId: connection.workspaceId,
      details: { connection: connection.name, reason },
    },
  );
}

async function recordTest(
  services: ControlServices,
  flow: FlowRow,
  context: SignOnContext,
  result: Pick<TestResult, "ok" | "message">,
): Promise<void> {
  const test: TestResult = { ...result, at: new Date(services.now()).toISOString() };
  await services.db
    .updateTable("sso_connection")
    .set({ last_test: JSON.stringify(test), test_started_at: null })
    .where("id", "=", flow.connection.id)
    .execute();
  await recordAudit(
    services.db,
    services.log,
    { kind: "person", personId: flow.personId, clientAddress: context.client.address },
    {
      action: "sso.tested",
      workspaceId: flow.connection.workspaceId,
      details: {
        name: flow.connection.name,
        ok: result.ok,
        ...(result.ok ? {} : { reason: result.message }),
      },
    },
  );
}

/** A provider that can't be asked right now, for a request that isn't under way yet. */
export function asAppError(error: unknown): never {
  if (error instanceof OidcError) {
    throw new AppError(error.unavailable ? "unavailable" : "conflict", error.message);
  }
  throw error;
}
