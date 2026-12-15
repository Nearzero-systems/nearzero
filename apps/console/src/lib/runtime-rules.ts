import {
  absolutePathProblem,
  DEFAULT_KEEP_VERSIONS,
  formatBytes,
  MAX_KEEP_VERSIONS,
  MIN_KEEP_VERSIONS,
  type MountRow,
  mountRows,
  volumeNameProblem,
} from "@nearzero/shared/browser";

// The Mounts editor's rows are the shared package's, which the Agent saves through too (32.23a).
export { type MountRow, mountRows };

/**
 * Small rules for an application's runtime screens (spec 6.3, 6.6, 6.7, 6.8): reading the
 * public settings the API returns, the Logs tab's stream address, and the Ports and Mounts
 * editors' rows. Pure, so the unit tests cover them without a browser.
 */

export interface PortRow {
  containerPort: number;
  publishedPort: number;
  protocol: "tcp" | "udp";
  mode: "routed" | "host";
}

export interface DeploySettings {
  autodeploy: boolean;
  cleanCache: boolean;
  stabilitySeconds: number;
  /** "Versions kept for rollback" (spec 33.2a), 1–20. */
  keepVersions: number;
}

export interface AppSourceView {
  type: "git" | "image" | "upload" | "provider" | null;
  image: string | null;
  registry: { address: string; username: string; passwordSet: boolean } | null;
  url: string | null;
  branch: string | null;
  buildPath: string;
  sshKeyId: string | null;
  watchPaths: string[];
  submodules: boolean;
  trigger: "push" | "tag";
  upload: { id: string; fileName: string; sizeBytes: number; uploadedAt: string } | null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The application's source as its Overview shows it (settings.source from the API). */
export function appSource(settings: Record<string, unknown>): AppSourceView {
  const raw = (settings.source ?? null) as Record<string, unknown> | null;
  const type = raw ? (text(raw.type) as AppSourceView["type"]) : null;
  const registry = raw?.registry as AppSourceView["registry"] | undefined;
  const upload = raw?.upload as AppSourceView["upload"] | undefined;
  return {
    type,
    image: raw ? text(raw.image) : null,
    registry: registry && typeof registry === "object" ? registry : null,
    url: raw ? text(raw.url) : null,
    branch: raw ? text(raw.branch) : null,
    buildPath: (raw && text(raw.buildPath)) || "",
    sshKeyId: raw ? text(raw.sshKeyId) : null,
    watchPaths: Array.isArray(raw?.watchPaths) ? (raw.watchPaths as string[]) : [],
    submodules: raw?.submodules === true,
    trigger: raw?.trigger === "tag" ? "tag" : "push",
    upload: upload && typeof upload === "object" ? upload : null,
  };
}

export function deploySettings(settings: Record<string, unknown>): DeploySettings {
  const raw = (settings.deploy ?? {}) as Record<string, unknown>;
  return {
    autodeploy: raw.autodeploy === true,
    cleanCache: raw.cleanCache === true,
    stabilitySeconds: typeof raw.stabilitySeconds === "number" ? raw.stabilitySeconds : 10,
    keepVersions: keepVersionsOf(raw.keepVersions),
  };
}

/**
 * A saved "Versions kept for rollback" as the control plane reads it (spec 33.2a): within 1–20,
 * and 5 when it isn't a number (a Compose service saved before 33.2 has none).
 */
export function keepVersionsOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_KEEP_VERSIONS;
  return Math.min(MAX_KEEP_VERSIONS, Math.max(MIN_KEEP_VERSIONS, Math.round(value)));
}

export function portRows(settings: Record<string, unknown>): PortRow[] {
  const raw = Array.isArray(settings.ports) ? (settings.ports as Record<string, unknown>[]) : [];
  return raw.flatMap((item) =>
    typeof item.containerPort === "number" && typeof item.publishedPort === "number"
      ? [
          {
            containerPort: item.containerPort,
            publishedPort: item.publishedPort,
            protocol: item.protocol === "udp" ? "udp" : "tcp",
            mode: item.mode === "host" ? "host" : "routed",
          } satisfies PortRow,
        ]
      : [],
  );
}

function portNumber(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw.trim())) return null;
  const value = Number(raw);
  return value >= 1 && value <= 65535 ? value : null;
}

/** Checks the editor's rows; problems name the row ("Row 2: …"), as the form shows them. */
export function checkPortRows(
  rows: { containerPort: string; publishedPort: string; protocol: string; mode: string }[],
): { ports: PortRow[] } | { problem: string; row: number } {
  const ports: PortRow[] = [];
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const container = portNumber(row.containerPort);
    const published = portNumber(row.publishedPort);
    if (container === null || published === null) {
      return { problem: "Enter ports from 1 to 65535.", row: index + 1 };
    }
    const protocol = row.protocol === "udp" ? "udp" : "tcp";
    const key = `${published}/${protocol}`;
    if (seen.has(key)) {
      return {
        problem: `Port ${published}/${protocol.toUpperCase()} is listed twice. Keep one.`,
        row: index + 1,
      };
    }
    seen.add(key);
    ports.push({
      containerPort: container,
      publishedPort: published,
      protocol,
      mode: row.mode === "host" ? "host" : "routed",
    });
  }
  return { ports };
}

export function checkMountRows(
  rows: {
    type: string;
    id: string;
    name: string;
    hostPath: string;
    containerPath: string;
    readOnly: boolean;
    content: string;
    /** For a volume of another app: that app's id (31b G2-08). */
    of?: string;
  }[],
): { mounts: MountRow[] } | { problem: string; row: number } {
  const mounts: MountRow[] = [];
  for (const [index, row] of rows.entries()) {
    const at = index + 1;
    const pathProblem = absolutePathProblem(row.containerPath.trim(), "container path");
    if (pathProblem) return { problem: pathProblem, row: at };
    const id = row.id || undefined;
    if (row.type === "volume") {
      const problem = volumeNameProblem(row.name.trim());
      if (problem) return { problem, row: at };
      mounts.push({
        type: "volume",
        id,
        name: row.name.trim(),
        containerPath: row.containerPath.trim(),
        ...(row.of ? { of: row.of } : {}),
      });
    } else if (row.type === "bind") {
      const problem = absolutePathProblem(row.hostPath.trim(), "host path");
      if (problem) return { problem, row: at };
      mounts.push({
        type: "bind",
        id,
        hostPath: row.hostPath.trim(),
        containerPath: row.containerPath.trim(),
        readOnly: row.readOnly,
      });
    } else {
      if (!id && row.content === "") {
        return { problem: "Enter the file's content.", row: at };
      }
      // A saved file mount keeps its content when the box is left empty.
      mounts.push(
        row.content === "" && id
          ? { type: "file", id, containerPath: row.containerPath.trim() }
          : {
              type: "file",
              ...(id ? { id } : {}),
              containerPath: row.containerPath.trim(),
              content: row.content,
            },
      );
    }
  }
  return { mounts };
}

/**
 * The Logs toolbar's Show menu (spec 38.3): the last lines, or everything in a recent window.
 * One menu takes the place of the line count and the "Since" date.
 */
export const LOG_WINDOWS = [
  { value: "100", label: "Last 100 lines" },
  { value: "500", label: "Last 500 lines" },
  { value: "1000", label: "Last 1,000 lines" },
  { value: "15m", label: "Last 15 minutes" },
  { value: "1h", label: "Last hour" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "all", label: "Everything since it started" },
] as const;

const WINDOW_MS: Record<string, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

/** A Show choice as the stream's line count and start; anything unknown is the last 100 lines. */
export function logsWindow(show: string, now = Date.now()): { tail: string; since: string } {
  if (show === "100" || show === "500" || show === "1000") return { tail: show, since: "" };
  if (show === "all") return { tail: "all", since: "" };
  const span = WINDOW_MS[show];
  if (span === undefined) return { tail: "100", since: "" };
  return { tail: "all", since: new Date(now - span).toISOString() };
}

/** The Logs tab's stream address from its controls. */
export function logsUrl(
  serviceId: string,
  choice: { tail: string; since: string; search: string; follow: boolean; container: string },
): string {
  const params = new URLSearchParams();
  params.set("tail", ["100", "500", "1000", "all"].includes(choice.tail) ? choice.tail : "100");
  if (choice.since) {
    const date = new Date(choice.since);
    if (!Number.isNaN(date.getTime())) params.set("since", date.toISOString());
  }
  if (choice.search.trim()) params.set("search", choice.search.trim());
  params.set("follow", choice.follow ? "1" : "0");
  if (choice.container) params.set("container", choice.container);
  return `/api/v1/services/${encodeURIComponent(serviceId)}/logs?${params.toString()}`;
}

/** "12.4 MB" for upload sizes. */
export function sizeLabel(bytes: number): string {
  return formatBytes(bytes, { largest: "MB" });
}
