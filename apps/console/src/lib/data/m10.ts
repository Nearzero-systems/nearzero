import type {
  AnalyticsStats,
  ChannelSendsFor,
  ChannelType,
  ChannelValue,
  CountryCount,
  NotificationEvent,
  TaskPlace,
  TaskRunStatus,
  TaskShell,
} from "@nearzero/shared/browser";
import { ApiError } from "../api-error.ts";
import { ControlClient } from "../control-client.ts";
import type { DataContext } from "./types.ts";

/**
 * Tasks, Analytics and notification channels from the control plane (spec 12, 13, 15;
 * docs/api/tasks.md, analytics.md, notifications.md). Monitoring loads in the browser
 * (client/monitoring.ts), since it refreshes every few seconds.
 */

export interface TaskView {
  id: string;
  name: string;
  description: string;
  place: TaskPlace;
  placeLabel: string;
  runsOn: {
    label: string;
    service: {
      id: string;
      name: string;
      projectId: string;
      projectName: string;
      environmentId: string;
      environmentName: string;
      innerService: string | null;
    } | null;
    server: { id: string; name: string } | null;
  };
  shell: TaskShell;
  cron: string;
  scheduleText: string;
  timeZone: string;
  enabled: boolean;
  statusLabel: "Enabled" | "Disabled";
  nextRunAt: string | null;
  nextRunText: string | null;
  lastRun: { id: string; status: TaskRunStatus; statusLabel: string; at: string } | null;
  running: boolean;
  createdVia: "console" | "agent";
  createdAt: string;
  updatedAt: string;
}

export interface TaskList {
  tasks: TaskView[];
  total: number;
  page: number;
  pageSize: number;
  can: { create: boolean };
}

export interface TaskPlaces {
  services: {
    id: string;
    name: string;
    kind: string;
    projectName: string;
    environmentName: string;
    label: string;
    innerServices: string[];
  }[];
  servers: { id: string; name: string }[];
  host: boolean;
}

export interface TaskQuery {
  search?: string;
  status?: string;
  place?: string;
  sort?: string;
  order?: string;
  page?: number;
  pageSize?: number;
}

/** A service requests went to (spec 32.33); ids only for services in this workspace. */
export interface AnalyticsServiceView {
  id: string;
  name: string;
  project: string | null;
  environment: string | null;
  projectId: string | null;
  environmentId: string | null;
  /** The project's id for grouping only, also for another workspace's service; never linked. */
  projectKey?: string | null;
}

/** A server whose router answered (spec 37.1): "host" or its id, and its name. */
export interface AnalyticsServerView {
  id: string;
  /** "Another server" for a server the viewer wasn't given. */
  name: string;
}

export interface AnalyticsEntryView {
  id: string;
  at: string;
  method: string;
  host: string;
  path: string;
  status: number;
  durationMs: number;
  client: string;
  /** A two-letter code, "private" or "unknown"; null before countries were saved (32.20). */
  country: string | null;
  /** Null: the request reached no service (spec 32.33). */
  service: AnalyticsServiceView | null;
  /** The server whose router answered (spec 37.1). */
  server: AnalyticsServerView;
  fields: Record<string, unknown>;
}

/**
 * One visitor's requests close together (spec 37.4): an address and a browser, with no gap longer
 * than 30 minutes. A project's Logs show each as one row.
 */
export interface AnalyticsVisitView {
  /** Its first request's id. */
  id: string;
  client: string;
  /** Empty when the browser sent none. */
  userAgent: string;
  country: string | null;
  /** When its first and newest requests came. */
  first: string;
  last: string;
  requests: number;
  clientErrors: number;
  serverErrors: number;
  /** Its newest requests, newest first: at most 50. */
  entries: AnalyticsEntryView[];
}

export interface AnalyticsPageView {
  /** When the log was read for this page: "Last refreshed" (spec 32.33). */
  readAt: string;
  recording: { enabled: boolean; message: string; runnerOnline: boolean };
  settings: {
    enabled: boolean;
    cleanupCron: string;
    cleanupText: string;
    timeZone: string;
    nextCleanupAt: string | null;
    lastCleanupAt: string | null;
    lastCleanupError: string | null;
    appliedAt: string | null;
    applyError: string | null;
  };
  window: { range: string; from: string; to: string };
  stats: AnalyticsStats;
  chart: {
    bucketMs: number;
    label: string;
    buckets: { start: number; requests: number; errors: number }[];
  };
  /** Each with its 4xx and 5xx answers. */
  hosts: { host: string; requests: number; errors: number }[];
  /** The top countries, and every country the filter offers (spec 32.20). */
  countries: CountryCount[];
  countryChoices: CountryCount[];
  /** What the service filter offers (spec 32.33): `value` is the id, or "none". */
  serviceChoices: {
    value: string;
    service: AnalyticsServiceView | null;
    requests: number;
    errors: number;
  }[];
  selectedService: AnalyticsServiceView | null;
  /** What the server filter offers (spec 37.1): `value` is "host" or the server's id. */
  serverChoices: {
    value: string;
    server: AnalyticsServerView;
    requests: number;
    errors: number;
  }[];
  selectedServer: AnalyticsServerView | null;
  countryTable: {
    available: boolean;
    builtAt: string | null;
    sources: { registry: string; name: string; date: string }[];
  };
  table: {
    entries: AnalyticsEntryView[];
    /** "visits" when asked with group=visits: then the page and counts are of visits. */
    group?: "requests" | "visits";
    visits?: AnalyticsVisitView[];
    page: number;
    pages: number;
    pageSize: number;
    total: number;
    rangeText: string;
    sort: "time-desc" | "time-asc";
  };
  /** The log's size is told only to instance administrators (spec 32.13). */
  source: { sizeBytes: number | null; limited: boolean; error: string | null };
  /** The servers whose newest requests couldn't be read (spec 37.1); empty when none. */
  note: string;
  /** Recording, cleanup and "Delete all" are for instance administrators (spec 13, 32.13). */
  can: { manage: boolean };
}

export interface ChannelView {
  id: string;
  name: string;
  type: ChannelType;
  typeLabel: string;
  events: NotificationEvent[];
  eventsText: string;
  settings: Record<string, ChannelValue>;
  secrets: Record<string, { saved: boolean; hint: string | null }>;
  readable: boolean;
  lastDeliveryAt: string | null;
  lastFailure: string | null;
  lastFailureAt: string | null;
  /** Whose sight it sends with (spec 32.28f): the viewer's, someone's by name, or someone who left. */
  sendsFor: ChannelSendsFor;
  /** Whether the viewer may take it over: its person left and they may manage it. */
  canTakeOver: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelList {
  channels: ChannelView[];
  total: number;
  can: { create: boolean; update: boolean; delete: boolean };
  events: NotificationEvent[];
}

export interface M10Data {
  tasks(query: TaskQuery): Promise<TaskList>;
  taskPlaces(): Promise<TaskPlaces>;
  /** Null when the person isn't an instance administrator. */
  analytics(query: URLSearchParams): Promise<AnalyticsPageView | null>;
  /** Null without channel rights. */
  channels(): Promise<ChannelList | null>;
}

function queryString(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function m10Data(ctx: DataContext): M10Data {
  const api = new ControlClient(ctx);
  return {
    tasks: (query) => api.get<TaskList>(`/tasks${queryString({ ...query })}`),
    taskPlaces: async () => (await api.get<{ places: TaskPlaces }>("/tasks/places")).places,
    async analytics(query) {
      const allowed = new URLSearchParams();
      for (const key of [
        "range",
        "from",
        "to",
        "q",
        "status",
        "country",
        "service",
        "services",
        "environment",
        "project",
        "server",
        "host",
        "group",
        "page",
        "sort",
      ]) {
        const value = query.get(key);
        if (value) allowed.set(key, value);
      }
      const text = allowed.toString();
      try {
        return await api.get<AnalyticsPageView>(`/analytics${text ? `?${text}` : ""}`);
      } catch (error) {
        if (error instanceof ApiError && error.code === "forbidden") return null;
        throw error;
      }
    },
    async channels() {
      try {
        return await api.get<ChannelList>("/notification-channels");
      } catch (error) {
        if (error instanceof ApiError && error.code === "forbidden") return null;
        throw error;
      }
    },
  };
}
