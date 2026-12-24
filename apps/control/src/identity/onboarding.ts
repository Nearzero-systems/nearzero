import {
  AppError,
  isEmailAddress,
  modelProvider,
  normalizeEmail,
  ONBOARDING_INVITE_MAX,
  type OnboardingStep,
  OWNER_SETUP_STEPS,
  type OwnerSetupStep,
} from "@nearzero/shared";
import { sql } from "kysely";
import { activeModelKey } from "../agent/provider/route.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { consoleHostname } from "../domains/addresses.ts";
import { instanceRoute, workspaceRoute } from "../email/transport.ts";
import { type Actor, auditActor, type WorkspaceActor } from "../http/actor.ts";
import { createInvitation, sendWelcome } from "../members/invitations.ts";
import type { ControlServices } from "../services.ts";
import { firstWorkspaceId, isInstanceAdmin, renameWorkspace } from "../workspaces/workspaces.ts";
import { isRealName, splitFullName } from "./names.ts";
import { twoFactorStatus } from "./two-factor.ts";

/**
 * First sign-in (spec 04 4.3, 49.9). The owner goes through the guided setup: their workspace,
 * then email, their team, the Agent, two-factor and the console's address, each of which can be
 * skipped, and a last page that says what is set up. An invited member gives their name, unless
 * the account already has a real one. The step is kept on the account, so closing the browser
 * goes on where it stopped, and a step that was passed can be opened again until the setup ends.
 */

export interface OnboardingView {
  step: OnboardingStep | null;
  /** The owner's steps on this server, in order; empty for everyone else. */
  steps: OwnerSetupStep[];
  /** "<First>'s workspace" when a real first name is known; the field's starting value. */
  suggestedWorkspaceName: string | null;
  /** What is set up so far; null unless the owner's workspace has its name. */
  done: SetupDone | null;
}

export interface SetupDone {
  /** Whether this server can send the workspace's email. */
  email: boolean;
  /** People in the workspace besides the owner, and invitations still open. */
  team: number;
  /** The Agent's model provider, by name. */
  agent: string | null;
  twoFactor: boolean;
  /** The console's own hostname. */
  address: string | null;
}

const isOwnerStep = (step: OnboardingStep | null): step is OwnerSetupStep =>
  step !== null && step !== "name";

/** Whether the setup is at this step or past it, so the step may be opened and sent. */
const reached = (at: OwnerSetupStep, step: OwnerSetupStep): boolean =>
  OWNER_SETUP_STEPS.indexOf(at) >= OWNER_SETUP_STEPS.indexOf(step);

/**
 * The steps this person can use, in order. Email is left out when the server already has email
 * settings; the address when the console has one, or isn't theirs to set (spec 45.2). The step
 * they are on always stays, so the count never changes under them.
 */
async function ownerSteps(
  services: ControlServices,
  personId: string,
  at: OwnerSetupStep,
): Promise<OwnerSetupStep[]> {
  const [admin, hostname] = await Promise.all([
    isInstanceAdmin(services.db, personId),
    consoleHostname(services),
  ]);
  // A console the install gave an https:// address already has one (NEARZERO_CONSOLE_URL).
  const httpsAlready = services.consoleUrl()?.startsWith("https:") === true;
  const addressOpen = hostname === null || at === "address" || at === "ready";
  return OWNER_SETUP_STEPS.filter((step) => {
    if (step === at) return true;
    if (step === "email") return instanceRoute(services) === null;
    if (step === "address") return admin && !httpsAlready && addressOpen;
    return true;
  });
}

async function setupDone(
  services: ControlServices,
  personId: string,
  workspaceId: string,
): Promise<SetupDone> {
  const { db } = services;
  const [route, people, invitations, key, twoFactor, address] = await Promise.all([
    workspaceRoute(services, workspaceId),
    db
      .selectFrom("membership")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("workspace_id", "=", workspaceId)
      .where("person_id", "!=", personId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("invitation")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("workspace_id", "=", workspaceId)
      .where("status", "=", "pending")
      .where("expires_at", ">", sql<Date>`now()`)
      .executeTakeFirstOrThrow(),
    activeModelKey(services, workspaceId),
    twoFactorStatus(db, personId),
    consoleHostname(services),
  ]);
  return {
    email: route !== null || instanceRoute(services) !== null,
    team: Number(people.count) + Number(invitations.count),
    agent: key?.value ? modelProvider(key.provider).name : null,
    twoFactor: twoFactor.enabled,
    address,
  };
}

export async function onboardingView(
  services: ControlServices,
  actor: Actor,
): Promise<OnboardingView> {
  const { db } = services;
  const person = await db
    .selectFrom("person")
    .select(["onboarding_step", "first_name"])
    .where("id", "=", actor.personId)
    .executeTakeFirstOrThrow();
  const step = person.onboarding_step;
  const workspaceId =
    isOwnerStep(step) && step !== "workspace" ? await activeWorkspaceOf(db, actor) : null;
  return {
    step,
    steps: isOwnerStep(step) ? await ownerSteps(services, actor.personId, step) : [],
    suggestedWorkspaceName: isRealName(person.first_name)
      ? `${person.first_name}'s workspace`
      : null,
    done: workspaceId ? await setupDone(services, actor.personId, workspaceId) : null,
  };
}

async function currentStep(db: Db, personId: string): Promise<OnboardingStep | null> {
  const person = await db
    .selectFrom("person")
    .select("onboarding_step")
    .where("id", "=", personId)
    .executeTakeFirstOrThrow();
  return person.onboarding_step;
}

function wrongStep(at: OnboardingStep | null): AppError {
  return new AppError(
    "conflict",
    at === null
      ? "Onboarding is already finished."
      : "This onboarding step isn't the current one. Reload the page to continue.",
  );
}

/** The owner's step now, when the setup has reached `step`. */
async function requireReached(
  db: Db,
  personId: string,
  step: OwnerSetupStep,
): Promise<OwnerSetupStep> {
  const at = await currentStep(db, personId);
  if (!isOwnerStep(at) || !reached(at, step)) throw wrongStep(at);
  return at;
}

async function finish(db: Db, personId: string): Promise<void> {
  await db
    .updateTable("person")
    .set({
      onboarding_step: null,
      onboarding_completed_at: sql<Date>`now()`,
      updated_at: new Date(),
    })
    .where("id", "=", personId)
    .execute();
}

/** The step after this one for this person: never null, since "ready" is always last. */
async function stepAfter(
  services: ControlServices,
  personId: string,
  step: Exclude<OwnerSetupStep, "ready">,
): Promise<OwnerSetupStep> {
  const steps = await ownerSteps(services, personId, step);
  return steps[steps.indexOf(step) + 1] ?? "ready";
}

/** Moves on from `step`, unless another tab already did. */
async function moveOn(
  services: ControlServices,
  personId: string,
  step: Exclude<OwnerSetupStep, "ready">,
): Promise<void> {
  await services.db
    .updateTable("person")
    .set({ onboarding_step: await stepAfter(services, personId, step), updated_at: new Date() })
    .where("id", "=", personId)
    .where("onboarding_step", "=", step)
    .execute();
}

/**
 * Done with a step, or skipping it. A step that was passed before changes nothing, so a page
 * opened again or a second click goes back to where the setup stands.
 */
export async function continueSetup(
  services: ControlServices,
  actor: Actor,
  step: OwnerSetupStep,
): Promise<void> {
  const at = await requireReached(services.db, actor.personId, step);
  if (at !== step) return;
  if (step === "workspace") {
    throw new AppError("conflict", "Name yourself and your workspace first.");
  }
  if (step === "ready") return finishSetup(services, actor);
  await moveOn(services, actor.personId, step);
}

/** Ends the owner's setup from any step once the workspace has its name. */
export async function finishSetup(services: ControlServices, actor: Actor): Promise<void> {
  await requireReached(services.db, actor.personId, "email");
  await finish(services.db, actor.personId);
  const workspaceId = await activeWorkspaceOf(services.db, actor);
  if (workspaceId) void sendWelcome(services, { personId: actor.personId, workspaceId });
}

/**
 * Step 1 for the owner: their name and their workspace's name. The workspace gets a matching web
 * address. The workspace named is the install's first one when they own it, else their own.
 */
export async function saveOwnerWorkspace(
  services: ControlServices,
  actor: Actor,
  input: { name: string; workspaceName: string },
): Promise<{ workspace: { id: string; name: string; slug: string } }> {
  const { db } = services;
  const at = await requireReached(db, actor.personId, "workspace");
  const first = await firstWorkspaceId(db);
  const owned = await db
    .selectFrom("membership as m")
    .innerJoin("workspace as w", "w.id", "m.workspace_id")
    .select(["w.id", "w.is_personal"])
    .where("m.person_id", "=", actor.personId)
    .where("m.role", "=", "owner")
    .execute();
  const target = owned.find((w) => w.id === first) ?? owned.find((w) => w.is_personal) ?? owned[0];
  if (!target) {
    throw new AppError(
      "conflict",
      "You don't own a workspace to name. Ask an administrator for help.",
    );
  }
  const { firstName, lastName } = splitFullName(input.name);
  const next = at === "workspace" ? await stepAfter(services, actor.personId, at) : at;
  const result = await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("person")
      .set({
        first_name: firstName,
        last_name: lastName || null,
        onboarding_step: next,
        updated_at: new Date(),
      })
      .where("id", "=", actor.personId)
      .execute();
    const renamed = await renameWorkspace(trx, target.id, input.workspaceName);
    await trx
      .updateTable("person_session")
      .set({ active_workspace_id: target.id })
      .where("id", "=", actor.sessionId)
      .execute();
    return renamed;
  });
  await recordAudit(db, services.log, auditActor(actor), {
    action: "workspace.renamed",
    workspaceId: target.id,
    target: { kind: "workspace", id: target.id },
    details: { name: input.workspaceName, slug: result.slug, onboarding: true },
  });
  return { workspace: { id: target.id, name: input.workspaceName, slug: result.slug } };
}

export interface OnboardingInviteResult {
  email: string;
  emailed: boolean;
  /** Present when it wasn't emailed or wasn't created. */
  message?: string;
  link?: string;
}

/** The team step: invites up to 10 teammates as members, then moves on. */
export async function sendOnboardingInvites(
  services: ControlServices,
  actor: WorkspaceActor,
  emails: string[],
): Promise<OnboardingInviteResult[]> {
  await requireReached(services.db, actor.personId, "invite");
  const unique = [...new Set(emails.map(normalizeEmail))];
  const invalid = unique.filter((email) => !isEmailAddress(email));
  if (invalid.length > 0) {
    const message = `${invalid.map((email) => `"${email}"`).join(", ")} ${invalid.length === 1 ? "is not a valid email address" : "are not valid email addresses"}. Fix ${invalid.length === 1 ? "it" : "them"} or remove ${invalid.length === 1 ? "it" : "them"}.`;
    throw new AppError("invalid_request", message, { fields: { emails: message } });
  }
  if (unique.length > ONBOARDING_INVITE_MAX) {
    const message = `Invite up to ${ONBOARDING_INVITE_MAX} people here. You can invite more from Settings → Members & access.`;
    throw new AppError("invalid_request", message, { fields: { emails: message } });
  }
  const results: OnboardingInviteResult[] = [];
  for (const email of unique) {
    if (email === actor.email) continue;
    try {
      const { delivery } = await createInvitation(services, actor, {
        email,
        role: "member",
        policyIds: [],
      });
      results.push(
        delivery.emailed
          ? { email, emailed: true }
          : {
              email,
              emailed: false,
              message: delivery.reason ?? "Not emailed.",
              link: delivery.link,
            },
      );
    } catch (error) {
      if (!(error instanceof AppError) || error.status >= 500) throw error;
      results.push({ email, emailed: false, message: error.message });
    }
  }
  await moveOn(services, actor.personId, "invite");
  return results;
}

/** The workspace the person is in: the session's, else the one their next sign-in opens. */
async function activeWorkspaceOf(db: Db, actor: Actor): Promise<string | null> {
  const row = await db
    .selectFrom("person_session as s")
    .innerJoin("person as p", "p.id", "s.person_id")
    .select(["s.active_workspace_id", "p.last_workspace_id"])
    .where("s.id", "=", actor.sessionId)
    .executeTakeFirst();
  return row?.active_workspace_id ?? row?.last_workspace_id ?? null;
}

/** The invited member's step: their name. */
export async function saveMemberName(
  services: ControlServices,
  actor: Actor,
  name: string,
): Promise<void> {
  const at = await currentStep(services.db, actor.personId);
  if (at !== "name") throw wrongStep(at);
  const { firstName, lastName } = splitFullName(name);
  await services.db
    .updateTable("person")
    .set({
      first_name: firstName,
      last_name: lastName || null,
      onboarding_step: null,
      onboarding_completed_at: sql<Date>`now()`,
      updated_at: new Date(),
    })
    .where("id", "=", actor.personId)
    .execute();
  // The member's welcome waits for this step, so it can greet them by name (30a R1-05).
  const workspaceId = await activeWorkspaceOf(services.db, actor);
  if (workspaceId) void sendWelcome(services, { personId: actor.personId, workspaceId });
}
