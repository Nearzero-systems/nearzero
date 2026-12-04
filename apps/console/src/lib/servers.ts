import {
  SERVER_STATUS_FILTERS,
  type StatusTone,
  serverIsSetUp,
  serverSignIn,
  serverStatus,
  servicesCount,
} from "@nearzero/shared/browser";
import type { ServerRecord } from "./data/operations-types.ts";

/**
 * What the console shows about a server, from its view (spec 09 9.1, 9.4, 32.1, 32.2). The
 * Servers page renders its cards with these on the server, and the browser repaints them with
 * the same functions when the live state changes (client/server-state.ts), so a card, the
 * dialog's header and its Overview always say the same thing. Browser-safe.
 */

export { SERVER_STATUS_FILTERS };

/** The parts of a server's view these read; the API's `ServerView` has all of them. */
export type ServerLike = Pick<
  ServerRecord,
  | "id"
  | "name"
  | "description"
  | "address"
  | "port"
  | "sshUser"
  | "sshKey"
  | "hostKeyFingerprint"
  | "setup"
  | "readiness"
  | "runner"
  | "services"
>;

export interface ServerCardModel {
  label: string;
  tone: StatusTone;
  /** "ubuntu@203.0.113.50" (with :port when it isn't 22). */
  signIn: string;
  /** The phone card's second line: "203.0.113.50 · 2 services". */
  meta: string;
  /** What the card says on hover. */
  title: string;
  /** The last setup error, while setup has failed. */
  error: string | null;
  /** Run setup again is offered while the server isn't ready (to people who may set it up). */
  offerSetup: boolean;
}

export function serverCardModel(server: ServerLike): ServerCardModel {
  const status = serverStatus(server.readiness);
  const services = servicesCount(server.services);
  return {
    label: status.label,
    tone: status.tone,
    signIn: serverSignIn(server),
    meta: `${server.address} · ${services}`,
    title: [
      serverSignIn(server),
      server.description,
      `${services}${server.sshKey ? ` · Key ${server.sshKey.name}` : ""}`,
    ]
      .filter(Boolean)
      .join("\n"),
    error: server.readiness === "setup_failed" ? (server.setup.error ?? null) : null,
    offerSetup: server.readiness !== "ready",
  };
}

/** A date and time as the browser's locale writes it, or a dash. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

/** The runner as the Overview reads it: Connected, or why it isn't. */
export function runnerWords(runner: ServerLike["runner"]): { state: string; version: string } {
  if (runner.state === "online") {
    return {
      state: runner.message ? `Connected. ${runner.message}` : "Connected",
      version: runner.version ?? "—",
    };
  }
  const fallback = runner.state === "never_connected" ? "Never connected" : "Not connected";
  return { state: runner.message ?? fallback, version: runner.version ?? "—" };
}

export interface OverviewField {
  label: string;
  value: string;
  code?: boolean;
  copy?: boolean;
  wide?: boolean;
}

export interface OverviewGroup {
  id: "connection" | "status" | "description";
  title: string;
  fields: OverviewField[];
}

/** The Overview's fields in titled groups (spec 32.1 "Grouped content"). */
export function overviewGroups(server: ServerLike): OverviewGroup[] {
  const runner = runnerWords(server.runner);
  return [
    {
      id: "connection",
      title: "Connection",
      fields: [
        { label: "Address", value: server.address, code: true, copy: true },
        { label: "Port", value: String(server.port) },
        { label: "User", value: server.sshUser, code: true },
        { label: "SSH key", value: server.sshKey?.name ?? "—" },
        server.hostKeyFingerprint
          ? {
              label: "Host key fingerprint",
              value: server.hostKeyFingerprint,
              code: true,
              copy: true,
              wide: true,
            }
          : {
              label: "Host key fingerprint",
              value: "Recorded on the first connection",
              wide: true,
            },
      ],
    },
    {
      id: "status",
      title: "Setup and runner",
      fields: [
        {
          label: "Setup finished",
          value: serverIsSetUp(server.readiness) ? when(server.setup.finishedAt) : "—",
        },
        { label: "Runner", value: runner.state },
        { label: "Runner version", value: runner.version, code: runner.version !== "—" },
      ],
    },
    {
      id: "description",
      title: "Description",
      fields: [
        {
          label: "Description",
          value: server.description.trim() || "No description.",
          wide: true,
        },
      ],
    },
  ];
}

/** Whether the server moved between "needs setup" and "set up": its app addresses change then. */
export function setUpChanged(before: string | undefined, after: string): boolean {
  return before !== undefined && serverIsSetUp(before) !== serverIsSetUp(after);
}

/** Readiness that is still on its way somewhere: the page keeps watching these servers. */
export function isSettling(readiness: string): boolean {
  return readiness === "setup_running";
}
