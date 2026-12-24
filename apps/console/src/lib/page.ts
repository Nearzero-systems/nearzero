import type { AstroGlobal } from "astro";
import { isApiError } from "./api-error.ts";
import {
  type ConsoleData,
  consoleData,
  type OnboardingView,
  type OwnerSetupStep,
  type PendingInvitation,
  type SessionInfo,
  type StoppedNotice,
  type Viewer,
  type WorkspaceAccess,
  type WorkspaceSummary,
} from "./data/index.ts";
import {
  onboardingPath,
  secureAccountPath,
  setupPath,
  setupReached,
  signInPath,
} from "./next-step.ts";
import { pathAfterWorkspace } from "./routes.ts";
import { isSecureRequest } from "./secure-cookie.ts";

export interface DashboardContext {
  data: ConsoleData;
  viewer: Viewer;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  canAddWorkspace: boolean;
  access: WorkspaceAccess;
  /** Invitations waiting for the person (the bell). */
  invitations: PendingInvitation[];
  /** Channels and schedules that stopped because their person left (the bell, spec 32.28f). */
  stopped: StoppedNotice[];
}

/** Remembers which invitation this browser was already sent to, so it is shown once. */
export const SEEN_INVITATION_COOKIE = "nz_invitation_seen";

/** The session, or the page to show when the API can't be reached. */
export async function sessionOrUnavailable(astro: AstroGlobal): Promise<SessionInfo | Response> {
  try {
    return await consoleData(astro).session();
  } catch (error) {
    if (isApiError(error) && error.code !== "control_unreachable" && error.status < 500)
      throw error;
    return astro.rewrite("/unavailable");
  }
}

/**
 * Loads what every dashboard page needs (spec 4.1, 4.4):
 * - signed out: to sign-in, coming back here afterwards;
 * - a pending invitation the person hasn't been shown yet: to its page, once;
 * - unfinished onboarding: to its next step;
 * - a workspace whose sign-in rules aren't met yet (spec 49.3): to /secure-account;
 * - a workspace slug that isn't the active workspace's (another one, or an old name): to the
 *   same page under the active workspace's address. It never switches workspaces.
 */
export async function dashboardContext(
  astro: AstroGlobal,
  options: { checkSlug?: boolean } = {},
): Promise<DashboardContext | Response> {
  const data = consoleData(astro);
  const session = await sessionOrUnavailable(astro);
  if (session instanceof Response) return session;
  if (!session.signedIn) return astro.redirect(signInPath(astro.url.pathname + astro.url.search));

  const { next } = session;
  if (next.kind === "invitation") {
    if (astro.cookies.get(SEEN_INVITATION_COOKIE)?.value !== next.invitationId) {
      astro.cookies.set(SEEN_INVITATION_COOKIE, next.invitationId, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureRequest(astro),
        maxAge: 7 * 24 * 60 * 60,
      });
      return astro.redirect(`/invitation?id=${encodeURIComponent(next.invitationId)}`);
    }
  } else if (next.kind === "onboarding") {
    return astro.redirect(onboardingPath(next.step));
  }

  const workspace = session.workspace;
  if (!workspace) return astro.redirect("/no-workspace");
  if (session.securityStep) {
    return astro.redirect(secureAccountPath(astro.url.pathname + astro.url.search));
  }
  if (options.checkSlug !== false && astro.params.workspace !== workspace.slug) {
    const rest = pathAfterWorkspace(astro.url.pathname);
    return astro.redirect(`/${workspace.slug}/dashboard${rest}${astro.url.search}`);
  }

  // The bell's recent deployments (spec 11.5) start loading now, beside the rest; the shell
  // reads the same answer later.
  void data.recent();
  try {
    const [workspaces, access, invitations, stopped] = await Promise.all([
      data.workspaces(),
      data.access(),
      data.pendingInvitations().catch(() => []),
      isManager(workspace.role) ? data.stoppedNotices().catch(() => []) : [],
    ]);
    astro.locals.agentHidden = !access.can.agent;
    return {
      data,
      viewer: session.viewer,
      workspace,
      workspaces: workspaces.list,
      canAddWorkspace: workspaces.canAdd,
      access,
      invitations,
      stopped,
    };
  } catch (error) {
    if (isApiError(error) && error.code === "unauthenticated") {
      return astro.redirect(signInPath(astro.url.pathname + astro.url.search));
    }
    // The rule was turned on between the two reads.
    if (isApiError(error) && error.code === "sign_in_step_required") {
      return astro.redirect(secureAccountPath(astro.url.pathname + astro.url.search));
    }
    return astro.rewrite("/unavailable");
  }
}

/**
 * The form a page was sent. One that arrives cut off or malformed reads as an empty form, so the
 * page asks again instead of failing.
 */
export async function readForm(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch {
    return new FormData();
  }
}

/** Reads one trimmed text field from a submitted form. */
export function formText(form: FormData, name: string, max = 1000): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Reads a password exactly as typed (never trimmed), capped. */
export function formSecret(form: FormData, name: string, max = 1024): string {
  const value = form.get(name);
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** Whether the role reaches everything in its workspace. */
export function isManager(role: WorkspaceSummary["role"]): boolean {
  return role === "owner" || role === "admin";
}

export interface OnboardingContext {
  data: ConsoleData;
  viewer: Viewer;
  workspace: WorkspaceSummary | null;
}

/**
 * An invited member's page opens only on their step (spec 4.3): someone signed out goes to
 * sign-in, someone on another step goes to it, and someone finished goes on to the Agent.
 */
export async function onboardingContext(
  astro: AstroGlobal,
  step: "name",
): Promise<OnboardingContext | Response> {
  const data = consoleData(astro);
  const session = await sessionOrUnavailable(astro);
  if (session instanceof Response) return session;
  if (!session.signedIn) return astro.redirect("/sign-in");
  const current = session.viewer.onboardingStep;
  if (current === step) return { data, viewer: session.viewer, workspace: session.workspace };
  return astro.redirect(current ? onboardingPath(current) : "/");
}

export interface SetupContext extends OnboardingContext {
  /** Where the setup stands; a page opened again is behind it. */
  view: OnboardingView;
  /** This step's place in the setup: "Step 2 of 6". */
  number: number;
  total: number;
}

/**
 * The owner's setup pages (spec 49.9). A step opens once the setup has reached it, and can be
 * opened again until the setup ends; anything further on goes to the current step.
 */
export async function setupContext(
  astro: AstroGlobal,
  step: OwnerSetupStep,
): Promise<SetupContext | Response> {
  const data = consoleData(astro);
  const session = await sessionOrUnavailable(astro);
  if (session instanceof Response) return session;
  if (!session.signedIn) return astro.redirect("/sign-in");
  const current = session.viewer.onboardingStep;
  if (!current) return astro.redirect("/");
  if (!setupReached(current, step)) return astro.redirect(onboardingPath(current));
  let view: OnboardingView;
  try {
    view = await data.onboarding();
  } catch (error) {
    if (!isApiError(error)) throw error;
    return astro.rewrite("/unavailable");
  }
  const place = view.steps.indexOf(step);
  if (place < 0) return astro.redirect(onboardingPath(current));
  const { viewer, workspace } = session;
  return { data, viewer, workspace, view, number: place + 1, total: view.steps.length };
}

/** "Continue" and "Skip for now": moves the setup on and opens the step it reached. */
export async function continueSetup(
  astro: AstroGlobal,
  data: ConsoleData,
  step: OwnerSetupStep,
): Promise<Response> {
  try {
    return astro.redirect(setupPath(await data.continueOnboarding(step)), 303);
  } catch (error) {
    if (!isApiError(error)) throw error;
    if (error.code === "control_unreachable") return astro.rewrite("/unavailable");
    // Ended in another tab.
    return astro.redirect("/", 303);
  }
}
