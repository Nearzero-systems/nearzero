import {
  restartProblem,
  SECURITY_UPDATES_TEXT,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesView,
} from "@nearzero/shared/browser";

/**
 * Where a server's security updates stand, as the Security tab's block says it (spec 46.3): what
 * is wrong first, then what goes on now, then what waits for the person, each with the one button
 * that helps. "Up to date" stands alone. Browser-safe.
 */

export type UpdateTone = "ok" | "warn" | "fail" | "run" | "idle";
export type UpdateIcon = "ok" | "alert" | "restart" | "update" | "info" | "busy";
export type UpdateAction = "update" | "restart" | "retry";

export interface UpdateState {
  /** One per kind, so a repaint keeps the line that is there. */
  id: string;
  tone: UpdateTone;
  icon: UpdateIcon;
  title: string;
  detail: string | null;
  action: UpdateAction | null;
}

export interface UpdateStatesInput {
  name: string;
  setUp: boolean;
  /** Ready, so it can be restarted from here. */
  ready: boolean;
  canManage: boolean;
  view: SecurityUpdatesView | null;
  /** Why the view couldn't be read. */
  failed: string | null;
}

const PACKAGES_SHOWN = 6;

export function packagesLine(names: readonly string[], total: number): string {
  const shown = names.slice(0, PACKAGES_SHOWN).join(", ");
  const more = total - Math.min(names.length, PACKAGES_SHOWN);
  return more > 0 ? `${shown} ${SECURITY_UPDATES_TEXT.andMore(more)}` : shown;
}

/** A reason as a sentence of its own: "its runner isn't connected" reads "Its runner isn't connected." */
export function sentence(reason: string): string {
  const text = reason.trim();
  if (!text) return "";
  const whole = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(whole) ? whole : `${whole}.`;
}

/** "Automatic updates aren't available on Alpine yet. Install…" as its first sentence and the rest. */
function split(text: string): { title: string; detail: string | null } {
  const at = text.indexOf(". ");
  return at < 0
    ? { title: text.replace(/\.$/, ""), detail: null }
    : { title: text.slice(0, at), detail: text.slice(at + 2) };
}

export function updateStates(input: UpdateStatesInput): UpdateState[] {
  const { name, view, failed, canManage } = input;
  if (failed !== null) {
    return [
      {
        id: "unread",
        tone: "fail",
        icon: "alert",
        title: SECURITY_UPDATES_TEXT.loadFailed(name),
        detail: sentence(failed),
        action: "retry",
      },
    ];
  }
  const one = (state: Omit<UpdateState, "detail" | "action"> & Partial<UpdateState>) => ({
    detail: null,
    action: null,
    ...state,
  });
  if (!view) {
    return [one({ id: "busy", tone: "idle", icon: "busy", title: SECURITY_UPDATES_TEXT.loading })];
  }
  const { check, lastRestart: last, lastRun: run } = view;
  const states: UpdateState[] = [];

  // What went wrong.
  const problem = restartProblem(name, last);
  if (problem) states.push(one({ id: "restarted", tone: "fail", icon: "alert", title: problem }));
  else if (last?.error) {
    states.push(
      one({
        id: "restarted",
        tone: "fail",
        icon: "alert",
        title: SERVER_RESTART_TEXT.failedTitle(name),
        detail: sentence(last.error),
      }),
    );
  }
  if (run?.error && run.finishedAt && !view.installing) {
    states.push(
      one({
        id: "run",
        tone: "fail",
        icon: "alert",
        title: SECURITY_UPDATES_TEXT.runFailedTitle(name),
        detail: sentence(run.error),
      }),
    );
  }
  if (view.checkError && !view.checking) {
    states.push(
      one({
        id: "check",
        tone: "fail",
        icon: "alert",
        title: SECURITY_UPDATES_TEXT.checkFailedTitle(name),
        detail: sentence(view.checkError.message),
      }),
    );
  }

  // What goes on now.
  if (last?.state === "restarting") {
    states.push(
      one({
        id: "restart",
        tone: "run",
        icon: "busy",
        title: SERVER_RESTART_TEXT.step(name, last.step),
      }),
    );
    return states;
  }
  if (view.installing) {
    states.push(
      one({ id: "updates", tone: "run", icon: "busy", title: SECURITY_UPDATES_TEXT.installing }),
    );
  }

  // What waits for the person.
  if (check?.unsupported) {
    states.push(one({ id: "updates", tone: "idle", icon: "info", ...split(check.unsupported) }));
  } else if (check) {
    if (check.restart) {
      states.push(
        one({
          id: "restart",
          tone: "warn",
          icon: "restart",
          title: SECURITY_UPDATES_TEXT.restartNeeded,
          action: canManage && input.ready ? "restart" : null,
        }),
      );
    }
    if (check.waiting > 0 && !view.installing) {
      states.push(
        one({
          id: "updates",
          tone: "warn",
          icon: "update",
          title: SECURITY_UPDATES_TEXT.waiting(check.waiting),
          detail: packagesLine(check.waitingPackages, check.waiting) || null,
          action: canManage && input.setUp ? "update" : null,
        }),
      );
    }
    if (states.length === 0) {
      states.push(
        one({ id: "updates", tone: "ok", icon: "ok", title: SECURITY_UPDATES_TEXT.upToDate }),
      );
    }
  } else if (states.length === 0) {
    states.push(
      view.checking
        ? one({ id: "updates", tone: "run", icon: "busy", title: SECURITY_UPDATES_TEXT.checking })
        : one({
            id: "updates",
            tone: "idle",
            icon: "info",
            title: input.setUp
              ? SECURITY_UPDATES_TEXT.notChecked
              : SECURITY_UPDATES_TEXT.notSetUpLine.replace(/\.$/, ""),
          }),
    );
  }
  return states;
}
