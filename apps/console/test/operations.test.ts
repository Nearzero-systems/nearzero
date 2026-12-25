import { describe, expect, test } from "bun:test";
import type {
  DeploymentPage,
  DeploymentQuery,
  HostnameEntry,
} from "../src/lib/data/operations-types.ts";
import {
  countText,
  deploymentsQuery,
  environmentChoices,
  loadDeployments,
  pageHref,
} from "../src/lib/deployments-page.ts";
import {
  bellStatus,
  confirmText,
  deploymentPill,
  durationLabel,
  hasPendingChanges,
  hasRunningVersion,
  headerActions,
  liveAtFromLog,
  liveUrl,
} from "../src/lib/deploys.ts";
import {
  addressAbout,
  addressSummary,
  addressTone,
  byAttention,
  canvasHostname,
  checkedAtLabel,
  chooseDomainsTab,
  chooseHostnameView,
  dnsPill,
  domainCheckedText,
  HOSTNAME_VIEWS,
  hostnameViewCounts,
  hostnameViewOf,
  httpsPill,
  httpsStepMessage,
  ownDomainCheck,
  parseHostnameFilter,
  parseHostnameView,
  serviceLine,
  splitHostnames,
  visibleTabs,
  WIZARD_HTTPS_TRIES,
  wizardDnsLabel,
} from "../src/lib/domains.ts";
import {
  appSource,
  checkMountRows,
  checkPortRows,
  deploySettings,
  LOG_WINDOWS,
  logsUrl,
  logsWindow,
  mountRows,
  portRows,
  sizeLabel,
} from "../src/lib/runtime-rules.ts";
import { bridgedPath, upstreamHeaders, upstreamUrl } from "../src/lib/socket-bridge.ts";

const app = (status: string, extra: Partial<Parameters<typeof headerActions>[0]> = {}) => ({
  kind: "application",
  status,
  can: { deploy: true },
  ...extra,
});

describe("the service header's actions (spec 6.2, 7.2, 8.2)", () => {
  test("apps: Deploy first, then Redeploy; Reload and Stop while running; Start when stopped", () => {
    const plain = { redeploy: false, busy: false };
    expect(headerActions(app("idle"))).toEqual({
      primary: "deploy",
      runtime: [],
      terminal: false,
      ...plain,
    });
    expect(headerActions(app("running"))).toEqual({
      primary: "redeploy",
      runtime: ["reload", "stop"],
      terminal: true,
      ...plain,
    });
    expect(headerActions(app("stopped"))).toEqual({
      primary: "redeploy",
      runtime: ["start"],
      terminal: false,
      ...plain,
    });
    expect(headerActions(app("failed")).runtime).toEqual(["stop"]);
  });

  test("nothing but Cancel while deploying, and nothing without deploy rights", () => {
    expect(headerActions(app("deploying"))).toEqual({
      primary: null,
      runtime: [],
      terminal: false,
      redeploy: false,
      busy: false,
    });
    expect(
      headerActions(
        app("running", {
          deploy: {
            inProgress: {
              id: "d",
              status: "queued",
              title: "Fix",
              branch: null,
              since: "2026-01-01T00:00:00.000Z",
            },
          },
        }),
      ).primary,
    ).toBeNull();
    expect(headerActions(app("running", { can: { deploy: false } }))).toEqual({
      primary: null,
      runtime: [],
      terminal: false,
      redeploy: false,
      busy: false,
    });
  });

  test("databases: Deploy only when stopped, failed or never deployed; Stop and Terminal when running; Reload is for apps (B3-22)", () => {
    // A running database shows no Deploy: one click would stop it first (spec 8.2).
    expect(headerActions({ kind: "postgres", status: "running", can: { deploy: true } })).toEqual({
      primary: null,
      runtime: ["stop"],
      terminal: true,
      redeploy: false,
      busy: false,
    });
    for (const status of ["failed", "stopped", "idle"]) {
      expect(headerActions({ kind: "postgres", status, can: { deploy: true } }).primary).toBe(
        "deploy",
      );
    }
    expect(
      headerActions({ kind: "postgres", status: "stopped", can: { deploy: true } }).runtime,
    ).toEqual(["start"]);
    expect(
      headerActions({ kind: "compose", status: "running", can: { deploy: true } }).runtime,
    ).toEqual(["stop"]);
  });

  test("changes waiting: a running database offers Deploy again, as a redeploy (spec 32.27c)", () => {
    const waiting = { groups: ["variables"], reloadApplies: false };
    expect(
      headerActions({
        kind: "postgres",
        status: "running",
        can: { deploy: true },
        pendingChanges: waiting,
      }),
    ).toEqual({
      primary: "redeploy",
      runtime: ["stop"],
      terminal: true,
      redeploy: false,
      busy: false,
    });
    expect(
      headerActions({
        kind: "postgres",
        status: "running",
        can: { deploy: true },
        pendingChanges: { groups: [] },
      }).primary,
    ).toBeNull();
    // Without deploy rights, or while a deploy runs, still nothing.
    expect(
      headerActions({
        kind: "postgres",
        status: "running",
        can: { deploy: false },
        pendingChanges: waiting,
      }).primary,
    ).toBeNull();
    expect(
      headerActions({
        kind: "postgres",
        status: "deploying",
        can: { deploy: true },
        pendingChanges: waiting,
      }).primary,
    ).toBeNull();
    // An app's main action is Redeploy either way.
    expect(headerActions(app("running", { pendingChanges: waiting })).primary).toBe("redeploy");
    expect(hasPendingChanges({ pendingChanges: waiting })).toBe(true);
    expect(hasPendingChanges({ pendingChanges: null })).toBe(false);
    expect(hasPendingChanges({})).toBe(false);
  });

  test("a running version: running or stopped, or deploying over one that succeeded (spec 32.27c)", () => {
    expect(hasRunningVersion({ status: "running" })).toBe(true);
    expect(hasRunningVersion({ status: "stopped" })).toBe(true);
    expect(hasRunningVersion({ status: "idle" })).toBe(false);
    expect(hasRunningVersion({ status: "deploying", deploy: { last: null } })).toBe(false);
    expect(hasRunningVersion({ status: "deploying", deploy: { last: { succeeded: true } } })).toBe(
      true,
    );
    expect(hasRunningVersion({ status: "deploying", deploy: { last: { succeeded: false } } })).toBe(
      false,
    );
  });

  test("Compose: Deploy and Reload (redeploy), disabled while deploying; Stacks have no Start (spec 7.2)", () => {
    const compose = (status: string, format: "compose" | "stack" = "compose", inProgress = false) =>
      headerActions({
        kind: "compose",
        status,
        format,
        can: { deploy: true },
        deploy: { inProgress: inProgress ? { id: "d" } : null },
      });
    expect(compose("idle")).toMatchObject({ primary: "deploy", redeploy: false, busy: false });
    expect(compose("running")).toEqual({
      primary: "deploy",
      runtime: ["stop"],
      terminal: true,
      redeploy: true,
      busy: false,
    });
    expect(compose("stopped").runtime).toEqual(["start"]);
    expect(compose("stopped", "stack").runtime).toEqual([]);
    expect(compose("running", "compose", true)).toEqual({
      primary: "deploy",
      runtime: [],
      terminal: false,
      redeploy: true,
      busy: true,
    });
  });

  test("a database's Redeploy says it stops first", () => {
    expect(confirmText("redeploy", { name: "db", kind: "postgres" }, "production")).toBe(
      "Redeploy db in production? It stops for a moment while the new container starts on the same data.",
    );
    expect(confirmText("redeploy", { name: "stack", kind: "compose" }, "production")).toBe(
      "Redeploy stack in production?",
    );
  });

  test("every action asks first, in the spec's words for a rebuild", () => {
    expect(confirmText("redeploy", { name: "web", kind: "application" }, "production")).toBe(
      "Rebuild application",
    );
    expect(confirmText("deploy", { name: "db", kind: "postgres" }, "staging")).toBe(
      "Deploy db in staging?",
    );
    expect(confirmText("cancel", { name: "web", kind: "application" }, "x")).toContain(
      "keeps serving",
    );
  });
});

describe("deployments (spec 11)", () => {
  test('durations, with "so far" while building', () => {
    expect(durationLabel(4_200, false)).toBe("4s");
    expect(durationLabel(72_000, true)).toBe("1m 12s so far");
    expect(durationLabel(3_725_000, false)).toBe("1h 2m");
    expect(durationLabel(null, false)).toBe("—");
  });

  test("pills: Failed everywhere, and what the bell says after a service's name", () => {
    expect(deploymentPill("failed")).toBe("fail");
    expect(deploymentPill("active")).toBe("ok");
    expect(deploymentPill("building")).toBe("run");
    expect(bellStatus("failed")).toEqual({ pill: "fail", text: "failed to deploy" });
    expect(bellStatus("queued").text).toBe("is waiting to deploy");
    expect(bellStatus("building")).toEqual({ pill: "run", text: "is deploying" });
    expect(bellStatus("previous")).toEqual({ pill: "ok", text: "was deployed" });
    expect(bellStatus("cancelled")).toEqual({ pill: "idle", text: "deploy was cancelled" });
  });

  test("the address keeps the filters, leaving defaults out", () => {
    const query = deploymentsQuery(
      new URLSearchParams("q=web&status=failed&type=nope&pageSize=7&page=3"),
    );
    expect(query).toEqual({ search: "web", status: "failed", type: "all", pageSize: 50, page: 3 });
    expect(pageHref("/a/dashboard/deployments", query, 4)).toBe(
      "/a/dashboard/deployments?q=web&status=failed&page=4",
    );
    expect(pageHref("/a/dashboard/deployments", { pageSize: 25 }, 1)).toBe(
      "/a/dashboard/deployments?pageSize=25",
    );
  });

  test("a project and an environment filter come from the address and stay in it", () => {
    const query = deploymentsQuery(
      new URLSearchParams("project=p-1&environment=production&status=all&page=2"),
    );
    expect(query).toEqual({
      search: undefined,
      status: "all",
      type: "all",
      pageSize: 50,
      page: 2,
      project: "p-1",
      environment: "production",
    });
    expect(pageHref("/a/dashboard/deployments", query, 1)).toBe(
      "/a/dashboard/deployments?project=p-1&environment=production",
    );
    // "all" and malformed ids are no filter.
    const plain = deploymentsQuery(new URLSearchParams("project=a%20b&environment=all"));
    expect(plain.project).toBeUndefined();
    expect(plain.environment).toBeUndefined();
  });

  test("project and environment filters read the newest matches and page them here", async () => {
    const row = (id: number, project: string, environment: string) =>
      ({
        id: `d${id}`,
        project: { id: project, name: project.toUpperCase() },
        environment: { id: `${project}-${environment}`, name: environment },
      }) as unknown as DeploymentPage["deployments"][number];
    const all = Array.from({ length: 230 }, (_, index) =>
      row(index, index % 2 === 0 ? "shop" : "blog", index % 3 === 0 ? "production" : "staging"),
    );
    const asked: DeploymentQuery[] = [];
    const load = async (query: DeploymentQuery): Promise<DeploymentPage> => {
      asked.push(query);
      const size = query.pageSize ?? 50;
      const at = query.page ?? 1;
      return {
        deployments: all.slice((at - 1) * size, at * size),
        total: all.length,
        page: at,
        pageSize: size,
      };
    };
    // No project or environment: one request, the API's own page.
    const plain = await loadDeployments(load, { pageSize: 10, page: 2 });
    expect(plain.deployments.map((item) => item.id)).toEqual(all.slice(10, 20).map((i) => i.id));
    expect(asked).toHaveLength(1);
    asked.length = 0;
    const shop = await loadDeployments(load, {
      project: "shop",
      environment: "production",
      pageSize: 10,
      page: 2,
    });
    // The API is asked with the environment's name as the search (never the project's: a renamed
    // project's older deployments keep their old name), 100 at a time, until it runs out.
    expect(asked.map((query) => [query.search, query.page, query.pageSize])).toEqual([
      ["production", 1, 100],
      ["production", 2, 100],
      ["production", 3, 100],
    ]);
    const matching = all.filter(
      (item) => item.project.id === "shop" && item.environment.name === "production",
    );
    expect(shop.total).toBe(matching.length);
    expect(shop.deployments.map((item) => item.id)).toEqual(
      matching.slice(10, 20).map((item) => item.id),
    );
    expect(shop.capped).toBe(false);
    // A project alone asks with no search; the person's own search is passed as it is.
    asked.length = 0;
    await loadDeployments(load, { project: "shop", search: "pricing" });
    await loadDeployments(load, { project: "blog" });
    expect(asked.map((query) => query.search)).toEqual([
      ...["pricing", "pricing", "pricing"],
      ...[undefined, undefined, undefined],
    ]);
  });

  test("the footer counts what the page shows", () => {
    expect(countText({ total: 12, page: 1, pageSize: 50 }, 12)).toBe("12 total");
    expect(countText({ total: 214, page: 2, pageSize: 50 }, 50)).toBe("51–100 of 214");
    expect(countText({ total: 11, page: 2, pageSize: 10 }, 1)).toBe("11 of 11");
  });

  test("the environment filter offers every name in use, production ones first", () => {
    expect(
      environmentChoices([
        {
          environments: [
            { name: "staging", isProduction: false },
            { name: "production", isProduction: true },
          ],
        },
        { environments: [{ name: "development", isProduction: false }] },
        { environments: [{ name: "staging", isProduction: false }] },
      ]),
    ).toEqual(["production", "development", "staging"]);
  });

  test("the live address comes from the closing log line, else the first connected hostname", () => {
    expect(
      liveAtFromLog(
        "…\nDeployment complete. It's live at: https://a.example.com, https://b.example.com\n",
      ),
    ).toBe("https://a.example.com");
    expect(liveAtFromLog("Deployment complete. This app has no domain yet")).toBeNull();
    const at = (
      url: string,
      source: string,
      status = "points_here",
      service: object | null = {},
    ) => ({
      url,
      service,
      source,
      dns: { status },
    });
    expect(
      liveUrl([at("https://x", "own", "points_here", null), at("https://y", "platform")]),
    ).toBe("https://y");
    // The person's own domain comes before the automatic one, once it reaches the app (51.4).
    const auto = at("https://auto", "platform");
    expect(liveUrl([auto, at("https://own", "own")])).toBe("https://own");
    expect(liveUrl([auto, at("https://own", "own", "no_record")])).toBe("https://auto");
  });
});

describe("runtime settings (spec 6.3, 6.6, 6.8)", () => {
  test("sources and deploy settings read from the API's public settings", () => {
    const source = appSource({
      source: {
        type: "image",
        image: "nginx:alpine",
        registry: { address: "ghcr.io", username: "me", passwordSet: true },
      },
    });
    expect(source.type).toBe("image");
    expect(source.registry?.passwordSet).toBe(true);
    expect(appSource({ source: null }).type).toBeNull();
    expect(
      appSource({
        source: { type: "git", url: "https://h/o/r", branch: "main", watchPaths: ["src/**"] },
      }).watchPaths,
    ).toEqual(["src/**"]);
    expect(
      deploySettings({ deploy: { autodeploy: true, cleanCache: false, stabilitySeconds: 3 } }),
    ).toEqual({
      autodeploy: true,
      cleanCache: false,
      stabilitySeconds: 3,
      keepVersions: 5,
    });
  });

  test("ports: numbers from 1 to 65535, each published port once per protocol", () => {
    expect(
      portRows({
        ports: [{ containerPort: 53, publishedPort: 5353, protocol: "udp", mode: "host" }],
      }),
    ).toEqual([{ containerPort: 53, publishedPort: 5353, protocol: "udp", mode: "host" }]);
    expect(
      checkPortRows([
        { containerPort: "8080", publishedPort: "0", protocol: "tcp", mode: "routed" },
      ]),
    ).toEqual({
      problem: "Enter ports from 1 to 65535.",
      row: 1,
    });
    expect(
      checkPortRows([
        { containerPort: "1", publishedPort: "9000", protocol: "tcp", mode: "routed" },
        { containerPort: "2", publishedPort: "9000", protocol: "tcp", mode: "routed" },
      ]),
    ).toEqual({ problem: "Port 9000/TCP is listed twice. Keep one.", row: 2 });
    expect(
      checkPortRows([
        { containerPort: "1", publishedPort: "9000", protocol: "tcp", mode: "routed" },
        { containerPort: "2", publishedPort: "9000", protocol: "udp", mode: "host" },
      ]),
    ).toEqual({
      ports: [
        { containerPort: 1, publishedPort: 9000, protocol: "tcp", mode: "routed" },
        { containerPort: 2, publishedPort: 9000, protocol: "udp", mode: "host" },
      ],
    });
  });

  test("mounts: paths, volume names, and a saved file mount keeps its content when left empty", () => {
    expect(
      mountRows({ mounts: [{ type: "file", id: "m1", containerPath: "/etc/app.conf" }] }),
    ).toEqual([{ type: "file", id: "m1", containerPath: "/etc/app.conf" }]);
    const row = {
      id: "",
      name: "",
      hostPath: "",
      containerPath: "/data",
      readOnly: false,
      content: "",
    };
    expect(checkMountRows([{ ...row, type: "volume", name: "Data!" }])).toMatchObject({ row: 1 });
    expect(
      checkMountRows([{ ...row, type: "volume", containerPath: "data", name: "data" }]),
    ).toMatchObject({ row: 1 });
    expect(checkMountRows([{ ...row, type: "bind", hostPath: "/srv/../etc" }])).toMatchObject({
      row: 1,
    });
    expect(checkMountRows([{ ...row, type: "file" }])).toEqual({
      problem: "Enter the file's content.",
      row: 1,
    });
    expect(checkMountRows([{ ...row, type: "file", id: "m1" }])).toEqual({
      mounts: [{ type: "file", id: "m1", containerPath: "/data" }],
    });
    expect(checkMountRows([{ ...row, type: "volume", name: "data" }])).toEqual({
      mounts: [{ type: "volume", id: undefined, name: "data", containerPath: "/data" }],
    });
  });

  test("the Logs tab's stream address", () => {
    expect(
      logsUrl("s 1", { tail: "500", since: "", search: " error ", follow: false, container: "c1" }),
    ).toBe("/api/v1/services/s%201/logs?tail=500&search=error&follow=0&container=c1");
    expect(
      logsUrl("s", { tail: "9999", since: "not a date", search: "", follow: true, container: "" }),
    ).toBe("/api/v1/services/s/logs?tail=100&follow=1");
    expect(sizeLabel(12_582_912)).toBe("12.0 MB");
  });

  test("the Logs toolbar's Show menu: the last lines, or everything in a recent window", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    expect(logsWindow("500", now)).toEqual({ tail: "500", since: "" });
    expect(logsWindow("all", now)).toEqual({ tail: "all", since: "" });
    expect(logsWindow("15m", now)).toEqual({ tail: "all", since: "2026-12-15T11:45:00.000Z" });
    expect(logsWindow("1h", now)).toEqual({ tail: "all", since: "2026-12-15T11:00:00.000Z" });
    expect(logsWindow("7d", now)).toEqual({ tail: "all", since: "2026-12-08T12:00:00.000Z" });
    expect(logsWindow("forever", now)).toEqual({ tail: "100", since: "" });
    expect(LOG_WINDOWS[0]).toEqual({ value: "100", label: "Last 100 lines" });
    expect(
      logsUrl("s", { ...logsWindow("1h", now), search: "", follow: true, container: "" }),
    ).toBe("/api/v1/services/s/logs?tail=all&since=2026-12-15T11%3A00%3A00.000Z&follow=1");
  });
});

const entry = (patch: Partial<HostnameEntry>): HostnameEntry =>
  ({
    id: "h1",
    hostname: "app.example.com",
    url: "https://app.example.com",
    source: "own",
    sourceLabel: "Your DNS provider",
    zone: null,
    automatic: false,
    service: {
      id: "s",
      name: "web",
      kind: "application",
      projectId: "p",
      projectName: "shop",
      environmentId: "e",
      environmentName: "production",
      composeService: null,
      port: 3000,
      path: "/",
    },
    target: { id: "host", name: "Nearzero host", host: true, address: "203.0.113.10" },
    dns: {
      status: "no_record",
      label: "No record",
      note: "",
      addresses: [],
      checkedAt: null,
      managed: false,
      record: {
        type: "A",
        name: "app",
        value: "203.0.113.10",
        ttl: "Auto or 300",
        proxy: "DNS only",
      },
    },
    https: {
      state: "waiting_for_dns",
      label: "Waiting for DNS",
      note: "…",
      until: null,
      lastError: null,
      retryRefusal: null,
      certificate: null,
    },
    needsAttention: false,
    waiting: true,
    can: { manage: true, move: true, retry: false },
    createdAt: "2026-11-25T00:00:00.000Z",
    ...patch,
  }) as HostnameEntry;

describe("domains (spec 10)", () => {
  test("tabs: hidden ones stay reachable by address", () => {
    expect(chooseDomainsTab("dns-zones")).toBe("dns-zones");
    expect(chooseDomainsTab("nope")).toBe("hostnames");
    const tabs = [
      { id: "hostnames" as const, label: "Hostnames", count: 1, shown: true },
      { id: "dns-zones" as const, label: "DNS zones", count: 0, shown: false },
    ];
    expect(visibleTabs(tabs, "hostnames").map((tab) => tab.id)).toEqual(["hostnames"]);
    expect(visibleTabs(tabs, "dns-zones").map((tab) => tab.id)).toEqual(["hostnames", "dns-zones"]);
    expect(parseHostnameFilter("attention")).toBe("attention");
    expect(parseHostnameFilter("x")).toBe("all");
  });

  test("the Hostnames tab's two parts: which rows go where, by DNS source (spec 32.26)", () => {
    const zone = { id: "z", name: "shop.test" };
    const list = [
      entry({ id: "own", source: "own", sourceLabel: "Your DNS provider" }),
      entry({ id: "host", source: "platform", sourceLabel: "Automatic hostname", automatic: true }),
      entry({ id: "zone", source: "zone", sourceLabel: "Nearzero DNS · shop.test", zone }),
      entry({ id: "server", source: "server", sourceLabel: "Automatic hostname", automatic: true }),
      // Named by a zone's environment default, so automatic, but on a domain the workspace owns.
      entry({ id: "zone-auto", source: "zone", zone, automatic: true }),
    ];
    expect(list.map((item) => hostnameViewOf(item))).toEqual([
      "custom",
      "automatic",
      "custom",
      "automatic",
      "custom",
    ]);
    const parts = splitHostnames(list);
    expect(parts.custom.map((item) => item.id)).toEqual(["own", "zone", "zone-auto"]);
    expect(parts.automatic.map((item) => item.id)).toEqual(["host", "server"]);
    expect(hostnameViewCounts(list)).toEqual({ custom: 3, automatic: 2 });
    expect(hostnameViewCounts([])).toEqual({ custom: 0, automatic: 0 });
    expect(HOSTNAME_VIEWS.map((part) => part.label)).toEqual([
      "Custom domains",
      "Automatic hostnames",
    ]);
  });

  test("the part that opens: the address's, else Custom domains when there is one (spec 32.26)", () => {
    expect(parseHostnameView("custom")).toBe("custom");
    expect(parseHostnameView("automatic")).toBe("automatic");
    expect(parseHostnameView("Automatic")).toBeNull();
    expect(parseHostnameView("")).toBeNull();
    expect(parseHostnameView(null)).toBeNull();
    // No choice in the address.
    expect(chooseHostnameView(null, { custom: 1, automatic: 4 })).toBe("custom");
    expect(chooseHostnameView(null, { custom: 0, automatic: 4 })).toBe("automatic");
    expect(chooseHostnameView(null, { custom: 0, automatic: 0 })).toBe("automatic");
    expect(chooseHostnameView("nonsense", { custom: 2, automatic: 0 })).toBe("custom");
    // The address wins, even for an empty part.
    expect(chooseHostnameView("automatic", { custom: 3, automatic: 0 })).toBe("automatic");
    expect(chooseHostnameView("custom", { custom: 0, automatic: 3 })).toBe("custom");
  });

  test("an empty part says so in one line (spec 32.26)", () => {
    const empty = Object.fromEntries(HOSTNAME_VIEWS.map((part) => [part.id, part.empty]));
    expect(empty).toEqual({
      custom: "No custom domains yet. Use Add domain to connect one you own.",
      automatic: "No app has an automatic hostname yet.",
    });
  });

  test("pills and the Service column", () => {
    expect(dnsPill("points_here")).toBe("ok");
    expect(dnsPill("points_elsewhere")).toBe("fail");
    expect(httpsPill("valid")).toBe("ok");
    expect(httpsPill("paused")).toBe("warn");
    expect(addressTone("ready")).toBe("ok");
    expect(addressTone("waiting_dns")).toBe("warn");
    expect(addressTone("points_elsewhere")).toBe("fail");
    expect(addressTone("not_set_up")).toBe("idle");
    expect(serviceLine(entry({}))).toBe("shop / production · Nearzero host");
    expect(serviceLine(entry({ service: null }))).toBe("Not connected");
    expect(checkedAtLabel(null)).toBe("Not checked yet");
    expect(checkedAtLabel("2026-11-25T09:05:00.000Z")).toBe("Checked at 9:05 AM");
  });

  test("the servers' DNS reads at a glance, what needs something first (spec 39)", () => {
    expect(addressSummary([])).toEqual({ text: "", tone: "idle" });
    expect(addressSummary(["ready"])).toEqual({ text: "Ready", tone: "ok" });
    expect(addressSummary(["ready", "ready", "ready"])).toEqual({
      text: "All 3 ready",
      tone: "ok",
    });
    expect(addressSummary(["ready", "waiting_dns", "ready", "ready"])).toEqual({
      text: "1 waiting for DNS · 3 ready",
      tone: "warn",
    });
    expect(
      addressSummary(["not_set_up", "ready", "points_elsewhere", "couldnt_check", "waiting_dns"]),
    ).toEqual({
      text: "1 pointing elsewhere · 1 waiting for DNS · 1 couldn't be checked · 1 not set up · 1 ready",
      tone: "fail",
    });
    expect(addressSummary(["not_set_up", "ready"]).tone).toBe("idle");

    const row = (id: string, status: Parameters<typeof addressTone>[0] | null) => ({
      id,
      address: status ? { status } : null,
    });
    expect(
      byAttention([
        row("host", "ready"),
        row("a", "ready"),
        row("b", "not_set_up"),
        row("c", "waiting_dns"),
        row("d", null),
        row("e", "points_elsewhere"),
        row("f", "waiting_dns"),
      ]).map((each) => each.id),
    ).toEqual(["e", "c", "f", "b", "host", "a", "d"]);

    expect(addressAbout({ hostname: "*.edge.example.com", status: "ready" })).toBe(
      "Apps on this server get addresses like web.edge.example.com, with HTTPS. This one DNS record covers all of them.",
    );
    expect(addressAbout({ hostname: "*.edge.example.com", status: "waiting_dns" })).toBe(
      "Once its DNS record points to the server, apps on it get addresses like web.edge.example.com, with HTTPS. One record covers all of them.",
    );
    expect(addressAbout({ hostname: "*.edge.example.com", status: "not_set_up" })).toContain(
      "Once the server is set up",
    );
  });

  test("the canvas's domain card names the record while DNS isn't ready", () => {
    expect(canvasHostname(entry({}))).toEqual({
      host: "app.example.com",
      state: "needs-dns",
      record: { name: "app", value: "203.0.113.10" },
    });
    // An address not known yet stays empty, so the card writes it out in words, not as code.
    const unknown = entry({});
    const record = unknown.dns.record ? { ...unknown.dns.record, value: null } : null;
    expect(canvasHostname({ ...unknown, dns: { ...unknown.dns, record } }).record).toEqual({
      name: "app",
      value: null,
    });
    expect(canvasHostname(entry({ dns: { ...entry({}).dns, status: "points_here" } })).state).toBe(
      "live",
    );
    expect(canvasHostname(entry({ dns: { ...entry({}).dns, status: "unknown" } })).state).toBe(
      "checking",
    );
    // A server the reader wasn't given: no record to add, only why it waits (32.28c).
    const note = "It loads once another server has its DNS record.";
    expect(
      canvasHostname(
        entry({
          dns: {
            ...entry({}).dns,
            status: "waiting",
            label: "Waiting for another server's DNS record",
            note,
            record: null,
          },
        }),
      ),
    ).toEqual({ host: "app.example.com", state: "needs-dns", note });
  });

  test("the wizard's DNS and HTTPS words", () => {
    expect(wizardDnsLabel("proxied", "Cloudflare")).toBe("Proxied by Cloudflare");
    expect(wizardDnsLabel("lookup_failed")).toBe("Couldn't look up DNS");
    expect(wizardDnsLabel("no_record", null, false)).toBe("Server address unknown");
    expect(httpsStepMessage(entry({ service: null }), 1).message).toContain("Connect a service");
    const valid = entry({ https: { ...entry({}).https, state: "valid", label: "Valid" } });
    expect(httpsStepMessage(valid, 1)).toEqual({
      done: true,
      message: "HTTPS is ready. Open https://app.example.com",
    });
    expect(httpsStepMessage(entry({}), WIZARD_HTTPS_TRIES).message).toContain(
      "Still working on it.",
    );
    expect(httpsStepMessage(entry({}), 2).done).toBe(false);
  });
});

describe("terminals through the console (spec 6.7)", () => {
  test("only API paths are bridged, never the runner's own link", () => {
    expect(bridgedPath("/api/v1/services/s/terminal?shell=sh")).toBe(true);
    expect(bridgedPath("/api/v1/runner/connect")).toBe(false);
    expect(bridgedPath("/_vite/hmr")).toBe(false);
    expect(bridgedPath(undefined)).toBe(false);
  });

  test("the control plane's fixed address, as ws:// or wss://", () => {
    expect(
      upstreamUrl("/api/v1/services/s/terminal?cols=80", new URL("http://127.0.0.1:3000")),
    ).toBe("ws://127.0.0.1:3000/api/v1/services/s/terminal?cols=80");
    expect(upstreamUrl("/api/v1/x", new URL("https://control.internal"))).toBe(
      "wss://control.internal/api/v1/x",
    );
  });

  test("cookies pass; forwarded headers from the browser are replaced by the console's own", () => {
    const headers = upstreamHeaders({
      headers: { cookie: "nz_session=abc", "x-forwarded-for": "6.6.6.6", host: "console" },
      peer: "198.51.100.7",
      encrypted: false,
    });
    expect(headers.cookie).toBe("nz_session=abc");
    expect(headers["x-forwarded-for"]).toBe("198.51.100.7");
    expect(headers["x-forwarded-proto"]).toBe("http");
    expect(headers.host).toBeUndefined();
    expect(headers["x-request-id"]).toMatch(/^req_/);
  });
});

describe("Add domain's record check (spec 32.35)", () => {
  const base = {
    name: "app.example.com",
    message: "app.example.com points at this server (203.0.113.10).",
    canAdd: false,
    addressKnown: true,
  };

  test("a pill and plain words for each answer, and why Add domain is still off", () => {
    expect(ownDomainCheck({ ...base, status: "points_here", canAdd: true })).toEqual({
      label: "Points here",
      tone: "ok",
      text: "app.example.com points at this server (203.0.113.10). You can add it now.",
    });
    expect(ownDomainCheck({ ...base, status: "no_record" })).toEqual({
      label: "Not found yet",
      tone: "warn",
      text: "No A record for app.example.com yet. Add the record above at your DNS provider; new records usually show up within a few minutes. Add domain turns on once it points here.",
    });
    const elsewhere = ownDomainCheck({
      ...base,
      status: "points_elsewhere",
      message:
        "app.example.com points at 198.51.100.7, not 203.0.113.10. Change its A record to 203.0.113.10.",
    });
    expect(elsewhere.label).toBe("Points somewhere else");
    expect(elsewhere.tone).toBe("fail");
    expect(elsewhere.text).toEndWith("Add domain turns on once it points here.");
    expect(
      ownDomainCheck({
        ...base,
        status: "proxied",
        proxiedBy: "Cloudflare",
        message: "Turn off the proxy.",
      }),
    ).toMatchObject({ label: "Proxied by Cloudflare", tone: "warn" });
    // A zone Nearzero runs: it may be added before DNS answers, in the API's words.
    expect(
      ownDomainCheck({
        ...base,
        status: "no_record",
        canAdd: true,
        message: "DNS doesn't point to this server yet. Nearzero keeps checking.",
      }).text,
    ).toBe("DNS doesn't point to this server yet. Nearzero keeps checking.");
    expect(ownDomainCheck({ ...base, status: "no_record", addressKnown: false }).label).toBe(
      "Server address unknown",
    );
  });

  test("when it was checked, in the browser's clock, and that it checks again by itself", () => {
    const at = new Date(2026, 11, 11, 16, 12, 3).toISOString();
    expect(domainCheckedText(at, true)).toBe(
      "Checked 16:12:03 · checks again by itself every 15 seconds",
    );
    expect(domainCheckedText(at, false)).toBe("Checked 16:12:03");
    expect(domainCheckedText(null, true)).toBe("Checks by itself every 15 seconds");
    expect(domainCheckedText(null, false)).toBe("");
  });
});
