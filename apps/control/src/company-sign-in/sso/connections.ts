import {
  AppError,
  customRoleIdField,
  mailDomainProblem,
  normalizeMailDomain,
  SSO_DOMAINS_MAX,
  SSO_NAME_MAX,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { recordAudit } from "../../audit/audit.ts";
import type { Db } from "../../db/database.ts";
import type { SsoKind } from "../../db/schema.ts";
import { auditActor, type WorkspaceActor } from "../../http/actor.ts";
import { httpsConsoleAddress } from "../../identity/console-address.ts";
import { checkPolicyIds } from "../../members/invitations.ts";
import { checkCustomRole } from "../../members/roles.ts";
import type { ControlServices } from "../../services.ts";
import { domainOf } from "./facts.ts";
import { confirmIssuer, OidcError, providerAddress, readIssuer } from "./oidc.ts";
import { readIdpMetadata, type ServiceProvider } from "./saml.ts";
import { XmlError } from "./xml.ts";
import { readCertificate } from "./xml-signature.ts";

/**
 * A workspace's connection to an identity provider (spec 49.4): saving it, turning it on and off,
 * requiring it, and what the settings page shows. Its secrets never leave the control plane.
 */

export interface ConnectionRow {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  kind: SsoKind;
  name: string;
  enabled: boolean;
  oidc: { issuer: string; clientId: string; secretSealed: string } | null;
  saml: { entityId: string; signInUrl: string; certificates: string[] } | null;
  domains: string[];
  addPeople: boolean;
  newRole: "admin" | "member";
  /** One of the workspace's own roles, when new people join with one (spec 51.9). */
  newCustomRole: { id: string; name: string } | null;
  createdBy: string | null;
}

export async function findConnection(
  db: Db,
  by: { id: string } | { workspaceId: string },
): Promise<ConnectionRow | null> {
  const row = await db
    .selectFrom("sso_connection as c")
    .innerJoin("workspace as w", "w.id", "c.workspace_id")
    .leftJoin("workspace_role as r", "r.id", "c.new_custom_role_id")
    .selectAll("c")
    .select([
      "r.name as new_custom_role_name",
      "w.name as workspace_name",
      "w.slug as workspace_slug",
      sql<
        string[]
      >`array(select d.domain from sso_domain d where d.connection_id = c.id order by d.domain)`.as(
        "domains",
      ),
    ])
    .$if("id" in by, (query) =>
      query.where(sql<boolean>`c.id::text = ${(by as { id: string }).id}`),
    )
    .$if("workspaceId" in by, (query) =>
      query.where(
        sql<boolean>`c.workspace_id::text = ${(by as { workspaceId: string }).workspaceId}`,
      ),
    )
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    workspaceSlug: row.workspace_slug,
    kind: row.kind,
    name: row.name,
    enabled: row.enabled,
    oidc:
      row.oidc_issuer && row.oidc_client_id && row.oidc_secret_sealed
        ? {
            issuer: row.oidc_issuer,
            clientId: row.oidc_client_id,
            secretSealed: row.oidc_secret_sealed,
          }
        : null,
    saml:
      row.saml_entity_id && row.saml_sign_in_url && row.saml_certificates
        ? {
            entityId: row.saml_entity_id,
            signInUrl: row.saml_sign_in_url,
            certificates: row.saml_certificates,
          }
        : null,
    domains: row.domains,
    addPeople: row.add_people,
    newRole: row.new_role,
    newCustomRole:
      row.new_custom_role_id && row.new_custom_role_name
        ? { id: row.new_custom_role_id, name: row.new_custom_role_name }
        : null,
    createdBy: row.created_by,
  };
}

// ---- Addresses

/**
 * The one address identity providers send people back to: the console's https address, or this
 * machine's own while developing. Null when neither exists yet.
 */
export async function signInAddress(services: ControlServices): Promise<string | null> {
  const secure = await httpsConsoleAddress(services);
  if (secure) return secure;
  const configured = services.consoleUrl();
  return (configured && providerAddress(configured)?.origin) || null;
}

export const NO_SIGN_IN_ADDRESS =
  "Give Nearzero its own address first, in Settings → Domain. Identity providers only send people back to an https address.";

export async function requireSignInAddress(services: ControlServices): Promise<string> {
  const address = await signInAddress(services);
  if (!address) throw new AppError("conflict", NO_SIGN_IN_ADDRESS);
  return address;
}

export function oidcRedirectUri(address: string): string {
  return `${address}/api/v1/sso/oidc/callback`;
}

/**
 * Named after the workspace, not the connection, so the provider can be set up before the
 * connection is saved and keeps working when it is made again.
 */
export function samlProvider(address: string, workspaceId: string): ServiceProvider {
  const base = `${address}/api/v1/sso/saml/${workspaceId}`;
  return { entityId: `${base}/metadata`, acsUrl: `${base}/acs` };
}

/** Where SCIM requests go (spec 49.6), after the console's address. */
export const SCIM_PATH = "/api/v1/scim/v2";

export function startUrl(address: string, connectionId: string): string {
  return `${address}/api/v1/sso/start?connection=${connectionId}`;
}

/**
 * The workspace's own single sign-on for an address, when it is turned on and the address is at
 * one of its domains: what an invitation to that workspace can be accepted with.
 */
export async function signOnFor(
  services: ControlServices,
  workspaceId: string,
  email: string,
): Promise<{ name: string; url: string } | null> {
  const [connection, address] = await Promise.all([
    findConnection(services.db, { workspaceId }),
    signInAddress(services),
  ]);
  if (!connection?.enabled || !address || !connection.domains.includes(domainOf(email)))
    return null;
  return {
    name: connection.name,
    url: `${startUrl(address, connection.id)}&email=${encodeURIComponent(email)}`,
  };
}

// ---- Saving

const line = (max: number, message: string) =>
  z.string({ error: message }).trim().min(1, message).max(max, `Use at most ${max} characters.`);

export const connectionSchema = z
  .object({
    kind: z.enum(["oidc", "saml"], { error: "Choose OpenID Connect or SAML." }),
    name: line(SSO_NAME_MAX, "Enter a name, like Okta."),
    domains: z
      .array(z.string().max(300), { error: "Enter at least one email domain." })
      .max(SSO_DOMAINS_MAX, `Use at most ${SSO_DOMAINS_MAX} domains.`),
    issuer: z.string().trim().max(500).optional(),
    clientId: z.string().trim().max(500).optional(),
    /** Left out to keep the saved one. */
    clientSecret: z.string().trim().max(2000).optional(),
    /** The identity provider's metadata, or the three fields after it. */
    metadata: z.string().max(400_000, "The metadata is too long.").optional(),
    entityId: z.string().trim().max(1000).optional(),
    signInUrl: z.string().trim().max(2000).optional(),
    certificates: z.string().max(60_000).optional(),
    addPeople: z.boolean().default(true),
    newRole: z.enum(["admin", "member"], { error: "Choose a role." }).default("member"),
    newCustomRoleId: customRoleIdField,
    policyIds: z.array(z.string().max(60)).max(100).default([]),
  })
  .strict();

export type ConnectionInput = z.output<typeof connectionSchema>;

function refuse(field: string, message: string): never {
  throw new AppError("invalid_request", message, { fields: { [field]: message } });
}

function readDomains(values: readonly string[]): string[] {
  const domains = [...new Set(values.map(normalizeMailDomain).filter(Boolean))];
  if (domains.length === 0) refuse("domains", "Enter at least one email domain.");
  for (const domain of domains) {
    const problem = mailDomainProblem(domain);
    if (problem) refuse("domains", problem);
  }
  return domains;
}

/** Certificates pasted one after another, as PEM or bare base64. */
function readCertificates(text: string): string[] {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [
    text,
  ];
  return [...new Set(blocks.map((block) => readCertificate(block).raw.toString("base64")))];
}

type Provider =
  | { kind: "oidc"; issuer: string; clientId: string; secretSealed: string }
  | { kind: "saml"; entityId: string; signInUrl: string; certificates: string[] };

const secretContext = (workspaceId: string): string => `workspace:${workspaceId}:sso-client-secret`;

export function openClientSecret(services: ControlServices, connection: ConnectionRow): string {
  const opened = connection.oidc
    ? services.secrets.open(connection.oidc.secretSealed, secretContext(connection.workspaceId))
    : null;
  if (!opened?.ok) {
    throw new OidcError(
      "The saved client secret can't be read any more. Add it again in Settings → Sign-in & security.",
    );
  }
  return opened.value;
}

async function readOidc(
  services: ControlServices,
  workspaceId: string,
  input: ConnectionInput,
  saved: ConnectionRow | null,
): Promise<Provider> {
  const typed = readIssuer(input.issuer ?? "");
  if (!providerAddress(typed)) {
    refuse("issuer", "Enter the issuer's https address, like https://example.okta.com.");
  }
  const clientId = input.clientId || refuse("clientId", "Enter the client ID.");
  let issuer: string;
  try {
    issuer = await confirmIssuer(services, typed);
  } catch (error) {
    if (error instanceof OidcError) refuse("issuer", error.message);
    throw error;
  }
  // A saved secret is only ever sent to the provider it was given for.
  const kept = saved?.oidc && sameIssuer(saved.oidc.issuer, issuer) ? saved.oidc : null;
  const secretSealed = input.clientSecret
    ? services.secrets.seal(input.clientSecret, secretContext(workspaceId))
    : (kept?.secretSealed ?? refuse("clientSecret", "Enter the client secret."));
  return { kind: "oidc", issuer, clientId, secretSealed };
}

function readSaml(input: ConnectionInput, saved: ConnectionRow | null): Provider {
  const pasted = Boolean(input.metadata?.trim());
  // Nothing about the provider was sent, so the saved one stays: a new name or domain doesn't
  // ask for its metadata again.
  const typed = input.entityId || input.signInUrl || input.certificates?.trim();
  if (!pasted && !typed) {
    if (saved?.saml) return { kind: "saml", ...saved.saml };
    refuse("metadata", "Paste the provider's metadata, or type its three values.");
  }
  try {
    if (pasted) {
      const found = readIdpMetadata(input.metadata as string);
      if (!providerAddress(found.signInUrl)) {
        refuse("metadata", "The sign-in address in the metadata isn't an https address.");
      }
      return { kind: "saml", ...found };
    }
  } catch (error) {
    if (error instanceof XmlError) refuse("metadata", error.message);
    throw error;
  }
  const entityId = input.entityId || refuse("entityId", "Enter the identity provider's entity ID.");
  const signInUrl = input.signInUrl ?? "";
  if (!providerAddress(signInUrl)) {
    refuse("signInUrl", "Enter the identity provider's https sign-in address.");
  }
  if (!input.certificates?.trim()) refuse("certificates", "Paste the signing certificate.");
  try {
    const certificates = readCertificates(input.certificates as string);
    return { kind: "saml", entityId, signInUrl, certificates };
  } catch (error) {
    if (error instanceof XmlError) refuse("certificates", error.message);
    throw error;
  }
}

const sameIssuer = (a: string, b: string): boolean => readIssuer(a) === readIssuer(b);

/** True when the last test no longer says anything: it ran with other values. */
function needsNewTest(saved: ConnectionRow, provider: Provider): boolean {
  if (provider.kind === "oidc") {
    return (
      saved.oidc?.clientId !== provider.clientId ||
      saved.oidc.secretSealed !== provider.secretSealed
    );
  }
  return (
    saved.saml?.signInUrl !== provider.signInUrl ||
    saved.saml.certificates.join() !== provider.certificates.join()
  );
}

/** True when the people behind the connection may be others: another provider altogether. */
function isOtherProvider(saved: ConnectionRow, provider: Provider): boolean {
  if (saved.kind !== provider.kind) return true;
  return provider.kind === "oidc"
    ? !saved.oidc || !sameIssuer(saved.oidc.issuer, provider.issuer)
    : saved.saml?.entityId !== provider.entityId;
}

export async function saveConnection(
  services: ControlServices,
  actor: WorkspaceActor,
  input: ConnectionInput,
): Promise<{ turnedOff: boolean }> {
  await actor.access.require("sso.manage");
  await requireSignInAddress(services);
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const domains = readDomains(input.domains);
  const policyIds = await checkPolicyIds(
    db,
    workspaceId,
    input.newRole,
    input.newRole === "member" ? input.policyIds : [],
  );
  const before = await findConnection(db, { workspaceId });
  const provider =
    input.kind === "oidc"
      ? await readOidc(services, workspaceId, input, before)
      : readSaml(input, before);
  const replaced = before !== null && isOtherProvider(before, provider);
  const untested = before !== null && (replaced || needsNewTest(before, provider));

  await db.transaction().execute(async (trx) => {
    const customRole = await checkCustomRole(
      trx,
      workspaceId,
      input.newRole === "member" ? input.newCustomRoleId : null,
    );
    const values = {
      kind: provider.kind,
      name: input.name,
      oidc_issuer: provider.kind === "oidc" ? provider.issuer : null,
      oidc_client_id: provider.kind === "oidc" ? provider.clientId : null,
      oidc_secret_sealed: provider.kind === "oidc" ? provider.secretSealed : null,
      saml_entity_id: provider.kind === "saml" ? provider.entityId : null,
      saml_sign_in_url: provider.kind === "saml" ? provider.signInUrl : null,
      saml_certificates: provider.kind === "saml" ? provider.certificates : null,
      add_people: input.addPeople,
      new_role: input.newRole,
      new_custom_role_id: customRole?.id ?? null,
      last_problem: null,
      last_problem_at: null,
      ...(untested ? { last_test: null } : {}),
      test_started_at: null,
      updated_at: new Date(),
    };
    const { id } = await trx
      .insertInto("sso_connection")
      .values({ workspace_id: workspaceId, created_by: actor.personId, ...values })
      .onConflict((conflict) => conflict.column("workspace_id").doUpdateSet(values))
      .returning("id")
      .executeTakeFirstOrThrow();
    if (replaced) {
      // Another provider's subjects are other people, so nobody stays linked by them.
      await turnOff(trx, workspaceId, id);
      await trx.deleteFrom("sso_identity").where("connection_id", "=", id).execute();
      await trx.deleteFrom("sso_flow").where("connection_id", "=", id).execute();
      await trx.deleteFrom("scim_token").where("connection_id", "=", id).execute();
      await trx.deleteFrom("scim_user").where("connection_id", "=", id).execute();
      await trx
        .updateTable("person_session")
        .set({ sso_connection_id: null })
        .where("sso_connection_id", "=", id)
        .execute();
    }
    await trx.deleteFrom("sso_domain").where("connection_id", "=", id).execute();
    const added = await trx
      .insertInto("sso_domain")
      .values(domains.map((domain) => ({ domain, connection_id: id })))
      .onConflict((conflict) => conflict.column("domain").doNothing())
      .returning("domain")
      .execute();
    const taken = domains.filter((domain) => !added.some((row) => row.domain === domain));
    if (taken.length > 0) {
      const message = `${taken.join(" and ")} is already used by another workspace's single sign-on.`;
      throw new AppError("conflict", message, { fields: { domains: message } });
    }
    await trx.deleteFrom("sso_connection_policy").where("connection_id", "=", id).execute();
    if (policyIds.length > 0) {
      await trx
        .insertInto("sso_connection_policy")
        .values(
          policyIds.map((policyId) => ({
            connection_id: id,
            workspace_id: workspaceId,
            policy_id: policyId,
          })),
        )
        .execute();
    }
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "sso.saved",
    workspaceId,
    details: { name: input.name, kind: input.kind, domains, addPeople: input.addPeople },
  });
  return { turnedOff: replaced && before.enabled };
}

// ---- On, off, required, removed

/** Off also means not required, or nobody but the owner could get in. */
async function turnOff(trx: Db, workspaceId: string, connectionId: string): Promise<void> {
  await trx
    .updateTable("sso_connection")
    .set({ enabled: false, updated_at: new Date() })
    .where("id", "=", connectionId)
    .execute();
  await trx
    .updateTable("workspace")
    .set({ require_sso: false })
    .where("id", "=", workspaceId)
    .execute();
}

export async function requireConnection(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<ConnectionRow> {
  await actor.access.require("sso.manage");
  const connection = await findConnection(services.db, { workspaceId: actor.workspace.id });
  if (!connection) throw new AppError("not_found", "There is no single sign-on connection yet.");
  return connection;
}

export async function setConnectionEnabled(
  services: ControlServices,
  actor: WorkspaceActor,
  enabled: boolean,
): Promise<ConnectionRow> {
  const connection = await requireConnection(services, actor);
  if (enabled) await requireSignInAddress(services);
  if (connection.enabled === enabled) return connection;
  await services.db.transaction().execute(async (trx) => {
    if (!enabled) return turnOff(trx, connection.workspaceId, connection.id);
    await trx
      .updateTable("sso_connection")
      .set({ enabled: true, updated_at: new Date() })
      .where("id", "=", connection.id)
      .execute();
  });
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: enabled ? "sso.turned-on" : "sso.turned-off",
    workspaceId: connection.workspaceId,
    details: { name: connection.name },
  });
  return { ...connection, enabled };
}

export async function removeConnection(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<ConnectionRow> {
  const connection = await requireConnection(services, actor);
  await services.db.transaction().execute(async (trx) => {
    await turnOff(trx, connection.workspaceId, connection.id);
    await trx.deleteFrom("sso_connection").where("id", "=", connection.id).execute();
  });
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "sso.removed",
    workspaceId: connection.workspaceId,
    details: { name: connection.name },
  });
  return connection;
}

export async function setSsoRequired(
  services: ControlServices,
  actor: WorkspaceActor,
  required: boolean,
  /** The connection this session came through. */
  cameThrough: string | null,
): Promise<void> {
  const connection = await requireConnection(services, actor);
  if (required && !connection.enabled) {
    throw new AppError("conflict", "Turn single sign-on on first.");
  }
  // Coming in through it is the proof that it works.
  if (required && cameThrough !== connection.id) {
    throw new AppError(
      "conflict",
      `Sign in with ${connection.name} yourself first. Then require it for everyone.`,
    );
  }
  const changed = await services.db
    .updateTable("workspace")
    .set({ require_sso: required })
    .where("id", "=", connection.workspaceId)
    .where("require_sso", "=", !required)
    .executeTakeFirst();
  if (Number(changed.numUpdatedRows) === 0) return;
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: required ? "security.sso-required" : "security.sso-optional",
    workspaceId: connection.workspaceId,
  });
}

// ---- What the page shows

export interface TestResult {
  ok: boolean;
  at: string;
  /** Who the provider said signed in, or why it failed. */
  message: string;
}

export interface SsoView {
  canChange: boolean;
  /** Null until the console has an address providers accept. */
  address: string | null;
  redirectUrl: string | null;
  acsUrl: string | null;
  entityId: string | null;
  /** Where the identity provider sends SCIM requests. */
  scimUrl: string | null;
  required: boolean;
  /** Whether this session came through the connection, which requiring it needs. */
  youCameThroughIt: boolean;
  connection: {
    id: string;
    kind: SsoKind;
    name: string;
    enabled: boolean;
    domains: string[];
    issuer: string | null;
    clientId: string | null;
    idpEntityId: string | null;
    signInUrl: string | null;
    certificates: { subject: string; validTo: string; expired: boolean; fingerprint: string }[];
    addPeople: boolean;
    newRole: "admin" | "member";
    newCustomRole: { id: string; name: string } | null;
    policies: { id: string; name: string }[];
    lastTest: TestResult | null;
    /** When a test was begun that hasn't come back, or null. */
    testStartedAt: string | null;
    lastProblem: { message: string; at: string } | null;
    /** Accounts linked to it, and those of them that have no password to fall back on. */
    people: number;
    withoutPassword: number;
    scim: { on: boolean; createdAt: string | null; lastUsedAt: string | null; people: number };
  } | null;
}

export async function ssoView(
  services: ControlServices,
  actor: WorkspaceActor,
  cameThrough: string | null,
): Promise<SsoView> {
  await actor.access.require("security.manage");
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const [address, connection, workspace] = await Promise.all([
    signInAddress(services),
    findConnection(db, { workspaceId }),
    db
      .selectFrom("workspace")
      .select("require_sso")
      .where("id", "=", workspaceId)
      .executeTakeFirstOrThrow(),
  ]);
  const provider = address ? samlProvider(address, workspaceId) : null;
  const view: SsoView = {
    canChange: actor.access.can("sso.manage"),
    address,
    redirectUrl: address ? oidcRedirectUri(address) : null,
    acsUrl: provider?.acsUrl ?? null,
    entityId: provider?.entityId ?? null,
    scimUrl: address ? `${address}${SCIM_PATH}` : null,
    required: workspace.require_sso,
    youCameThroughIt: connection !== null && cameThrough === connection.id,
    connection: null,
  };
  if (!connection) return view;
  const [state, policies, people, scim] = await Promise.all([
    db
      .selectFrom("sso_connection")
      .select(["last_test", "test_started_at", "last_problem", "last_problem_at"])
      .where("id", "=", connection.id)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("sso_connection_policy as s")
      .innerJoin("access_policy as p", "p.id", "s.policy_id")
      .select(["p.id", "p.name"])
      .where("s.connection_id", "=", connection.id)
      .orderBy("p.name")
      .execute(),
    db
      .selectFrom("sso_identity as i")
      .innerJoin("person as p", "p.id", "i.person_id")
      .select([
        sql<number>`count(*)`.as("people"),
        sql<number>`count(*) filter (where p.password_hash is null)`.as("without_password"),
      ])
      .where("i.connection_id", "=", connection.id)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("scim_token as t")
      .select([
        "t.created_at",
        "t.last_used_at",
        sql<number>`(select count(*) from scim_user u where u.connection_id = t.connection_id)`.as(
          "people",
        ),
      ])
      .where("t.connection_id", "=", connection.id)
      .executeTakeFirst(),
  ]);
  const now = services.now();
  view.connection = {
    id: connection.id,
    kind: connection.kind,
    name: connection.name,
    enabled: connection.enabled,
    domains: connection.domains,
    issuer: connection.oidc?.issuer ?? null,
    clientId: connection.oidc?.clientId ?? null,
    idpEntityId: connection.saml?.entityId ?? null,
    signInUrl: connection.saml?.signInUrl ?? null,
    certificates: (connection.saml?.certificates ?? []).map((item) => {
      const certificate = readCertificate(item);
      const validTo = new Date(certificate.validTo);
      return {
        subject: certificate.subject?.split("\n").at(-1) ?? "",
        validTo: validTo.toISOString(),
        expired: validTo.getTime() < now,
        fingerprint: certificate.fingerprint256,
      };
    }),
    addPeople: connection.addPeople,
    newRole: connection.newRole,
    newCustomRole: connection.newCustomRole,
    policies,
    lastTest: (state.last_test as TestResult | null) ?? null,
    testStartedAt: state.test_started_at?.toISOString() ?? null,
    lastProblem:
      state.last_problem && state.last_problem_at
        ? { message: state.last_problem, at: state.last_problem_at.toISOString() }
        : null,
    people: Number(people.people),
    withoutPassword: Number(people.without_password),
    scim: {
      on: scim !== undefined,
      createdAt: scim?.created_at.toISOString() ?? null,
      lastUsedAt: scim?.last_used_at?.toISOString() ?? null,
      people: Number(scim?.people ?? 0),
    },
  };
  return view;
}
