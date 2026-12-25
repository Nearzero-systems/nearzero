/**
 * How ready a server is, in the words every place that shows it uses (spec 09 9.1, 32.1, 32.2):
 * the Servers list's cards, the server dialog's header, its tabs and the status filter. One map,
 * so a server that finished setup reads Ready everywhere at once. Browser-safe: no imports.
 */

/** A server's readiness, from its setup state and its runner (the control plane decides). */
export const SERVER_READINESS = [
  "ready",
  "setup_needed",
  "setup_running",
  "setup_failed",
  "inactive",
] as const;
export type ServerReadiness = (typeof SERVER_READINESS)[number];

/** The Agent's and the validation verdict's words for readiness (spec 9.4, 20.9). */
export const SERVER_READINESS_LABELS: Record<ServerReadiness, string> = {
  ready: "Ready",
  setup_needed: "Setup needed",
  setup_running: "Setup running",
  setup_failed: "Setup failed",
  inactive: "Inactive",
};

/** A status badge's tone: the console's pill colors. */
export type StatusTone = "ok" | "run" | "warn" | "fail" | "idle";

/**
 * The one status badge a server shows (spec 32.1): Ready, Setting up, Setup needed, Failed or
 * Not reporting (set up, but its runner isn't connected right now).
 */
export const SERVER_STATUS: Record<ServerReadiness, { label: string; tone: StatusTone }> = {
  ready: { label: "Ready", tone: "ok" },
  setup_running: { label: "Setting up", tone: "run" },
  setup_needed: { label: "Setup needed", tone: "idle" },
  setup_failed: { label: "Failed", tone: "fail" },
  inactive: { label: "Not reporting", tone: "warn" },
};

/** The status filter of the Servers page, in the badge's words. */
export const SERVER_STATUS_FILTERS: { value: "all" | ServerReadiness; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "ready", label: SERVER_STATUS.ready.label },
  { value: "setup_running", label: SERVER_STATUS.setup_running.label },
  { value: "setup_needed", label: SERVER_STATUS.setup_needed.label },
  { value: "setup_failed", label: SERVER_STATUS.setup_failed.label },
  { value: "inactive", label: SERVER_STATUS.inactive.label },
];

export function isServerReadiness(value: unknown): value is ServerReadiness {
  return typeof value === "string" && (SERVER_READINESS as readonly string[]).includes(value);
}

/** The badge for a readiness; anything unknown reads Setup needed. */
export function serverStatus(readiness: string): { label: string; tone: StatusTone } {
  return isServerReadiness(readiness) ? SERVER_STATUS[readiness] : SERVER_STATUS.setup_needed;
}

/**
 * Whether setup has finished on the server: Ready, or Not reporting (set up, runner away). Its
 * apps can get addresses only then (spec 32.3).
 */
export function serverIsSetUp(readiness: string): boolean {
  return readiness === "ready" || readiness === "inactive";
}

/** The server dialog's tabs, in order (spec 32.1). */
export const SERVER_DIALOG_TABS = [
  { id: "overview", label: "Overview" },
  { id: "monitoring", label: "Monitoring" },
  { id: "checks", label: "Checks" },
  { id: "security", label: "Security" },
  { id: "dns", label: "DNS" },
  { id: "setup", label: "Setup" },
] as const;
export type ServerDialogTab = (typeof SERVER_DIALOG_TABS)[number]["id"];

/** A server that needs setup opens on Setup; any other opens on Overview (spec 32.1). */
export function openingTab(readiness: string): ServerDialogTab {
  return serverIsSetUp(readiness) ? "overview" : "setup";
}

/** The header's "user@address" line, with the port only when it isn't 22. */
export function serverSignIn(server: { sshUser: string; address: string; port: number }): string {
  const port = server.port && server.port !== 22 ? `:${server.port}` : "";
  return `${server.sshUser}@${server.address}${port}`;
}

/** "1 service", "3 services". */
export function servicesCount(count: number): string {
  return `${count} ${count === 1 ? "service" : "services"}`;
}
