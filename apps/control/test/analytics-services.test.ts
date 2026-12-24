import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { ANALYTICS_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { readerFor } from "../src/analytics/reader.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
import { defaultObjects } from "../src/services.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Analytics by service (spec 32.33) against the database and a fake host runner whose request
 * log is a string: each request names the service its route belongs to, from the router's
 * names; requests no route matched are "No service"; the service filter and what it offers; a
 * service that is gone; an unknown filter value; and someone who isn't an instance
 * administrator sees only their own services, by name (32.13).
 */

setDefaultTimeout(120_000);

let h: Harness;
let runner: FakeRunner;
let owner: Browser;
let log = "";
let workspaceId = "";
let web = "";
let api = "";
let projectId = "";
let environmentId = "";

const START = Date.now() - 10 * 60_000;
const GONE = "0f1d5845-68aa-4c2e-9b1a-2f3c4d5e6f70";

function line(
  host: string,
  path: string,
  offsetSeconds: number,
  serviceId: string | null,
  status = 200,
): string {
  return JSON.stringify({
    ClientHost: "192.0.2.7",
    DownstreamStatus: status,
    Duration: 3_000_000,
    RequestHost: host,
    RequestMethod: "GET",
    RequestPath: path,
    StartUTC: new Date(START + offsetSeconds * 1000).toISOString(),
    ...(serviceId
      ? {
          RouterName: `nz-s-${serviceId}-1a2b3c4d-https@file`,
          ServiceName: `nz-s-${serviceId}-1a2b3c4d@file`,
        }
      : {}),
  });
}

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  runner.extraHandlers.set("access-log.configure", async (params) => ({
    enabled: params.enabled === true,
    changed: false,
  }));
  runner.extraHandlers.set("access-log.read", async (params) => {
    const bytes = new TextEncoder().encode(log);
    const asked = params.fromOffset === null ? null : Number(params.fromOffset);
    const from = asked === null || asked > bytes.length ? 0 : asked;
    const slice = bytes.subarray(from, Math.min(bytes.length, from + Number(params.maxBytes)));
    const last = slice.lastIndexOf(10);
    const piece = last < 0 ? slice.subarray(0, 0) : slice.subarray(0, last + 1);
    return {
      exists: true,
      size: bytes.length,
      fileId: "1:1",
      start: from,
      end: from + piece.length,
      data: Buffer.from(piece).toString("base64"),
    };
  });
}, 300_000);

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
}, 300_000);

beforeEach(async () => {
  await h.reset();
  readerFor(HOST_TARGET).reset();
  if (!h.services.runners.isOnline(HOST_TARGET)) await runner.reconnect();
  owner = await setUpNamedOwner(h);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  const project = await makeProject(owner, "storefront", ["production"]);
  projectId = project.projectId;
  environmentId = project.environments.production as string;
  web = (await makeService(owner, environmentId, { kind: "redis", name: "web" })).service.id;
  api = (await makeService(owner, environmentId, { kind: "redis", name: "api-internal" })).service
    .id;
  for (const [service, host] of [
    [web, "web.example.org"],
    [api, "api.example.org"],
  ] as const) {
    await h.test.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host,
        source: "own",
        service_id: service,
        target: "host",
        dns: null as never,
      })
      .execute();
  }
  log = `${[
    line("web.example.org", "/", 0, web),
    line("web.example.org", "/cart", 1, web, 500),
    line("api.example.org", "/v1", 2, api),
    line("nobody.example.org", "/", 3, null, 404),
    line("nobody.example.org", "/Bin/ScreenConnect.ClientSetup.msi", 4, null, 404),
    line("old.example.org", "/", 5, GONE),
  ].join("\n")}\n`;
});

describe("which service each request went to (spec 32.33)", () => {
  test("the table names each request's service; requests no route matched have none", async () => {
    const reply = await owner.get("/analytics?range=24h");
    expect(reply.status).toBe(200);
    const body = reply.body;
    expect(Date.parse(body.readAt)).toBeGreaterThan(Date.now() - 60_000);
    const byPath = new Map<string, unknown>(
      body.table.entries.map((entry: { path: string; service: unknown }) => [
        entry.path,
        entry.service,
      ]),
    );
    expect(byPath.get("/cart")).toEqual({
      id: web,
      name: "web",
      project: "storefront",
      environment: "production",
      projectId,
      environmentId,
      // Groups the "By project" card (spec 32.33); never linked.
      projectKey: projectId,
    });
    expect((byPath.get("/v1") as { name: string }).name).toBe("api-internal");
    expect(byPath.get("/Bin/ScreenConnect.ClientSetup.msi")).toBeNull();
    expect(byPath.get("/")).not.toBeUndefined();
    const gone = body.table.entries.find(
      (entry: { host: string }) => entry.host === "old.example.org",
    );
    expect(gone.service).toMatchObject({
      id: GONE,
      name: ANALYTICS_MESSAGES.removedService,
      projectId: null,
    });
    // The filter offers every service in the range, the busiest first; "none" is No service,
    // after the services it ties with.
    const choices = body.serviceChoices as {
      value: string;
      service: { name: string } | null;
      requests: number;
      errors: number;
    }[];
    expect(choices.map((item) => item.requests)).toEqual([2, 2, 1, 1]);
    expect(choices[1]?.value).toBe("none");
    expect(choices[1]?.service).toBeNull();
    expect(
      Object.fromEntries(choices.map((item) => [item.value, [item.requests, item.errors]])),
    ).toEqual({ none: [2, 2], [web]: [2, 1], [api]: [1, 0], [GONE]: [1, 0] });
  });

  test("a host is matched whole, never as part of a longer name (spec 37.1)", async () => {
    const web = (await owner.get("/analytics?range=24h&host=WEB.example.org")).body;
    expect(web.stats.requests).toBe(2);
    expect(
      web.table.entries.every((entry: { host: string }) => entry.host === "web.example.org"),
    ).toBe(true);
    // "example.org" is in every host's name, but is none of them.
    const part = (await owner.get("/analytics?range=24h&host=example.org")).body;
    expect(part.stats.requests).toBe(0);
    expect((await owner.get("/analytics?range=24h&host=a%20b")).status).toBe(400);
  });

  test("filtered by a service, or by requests that reached none; an unknown value is refused", async () => {
    const one = (await owner.get(`/analytics?range=24h&service=${web}`)).body;
    expect(one.stats.requests).toBe(2);
    expect(one.stats.serverErrors).toBe(1);
    expect(
      one.table.entries.every((entry: { service: { id: string } }) => entry.service?.id === web),
    ).toBe(true);
    expect(one.hosts).toEqual([{ host: "web.example.org", requests: 2, errors: 1 }]);
    expect(one.serviceChoices.length).toBe(4);
    expect(one.selectedService.name).toBe("web");
    const none = (await owner.get("/analytics?range=24h&service=none")).body;
    expect(none.stats.requests).toBe(2);
    expect(none.table.entries.every((entry: { service: unknown }) => entry.service === null)).toBe(
      true,
    );
    // Upper case is the same id.
    expect((await owner.get(`/analytics?service=${web.toUpperCase()}`)).body.stats.requests).toBe(
      2,
    );
    const bad = await owner.get("/analytics?service=web");
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe(ANALYTICS_MESSAGES.unknownService);
    expect(bad.body.error.fields).toEqual({ service: "Pick a service from the list." });
  });

  test("someone who isn't an instance administrator sees only their own services, by name (32.13)", async () => {
    const member = await addMember(h, owner, "member@example.com", {
      capabilities: ["analytics.see"],
      scope: { serviceIds: [web] },
    });
    const reply = await member.get("/analytics?range=24h");
    expect(reply.status).toBe(200);
    expect(reply.body.stats.requests).toBe(2);
    expect(reply.body.serviceChoices.map((item: { value: string }) => item.value)).toEqual([web]);
    const text = JSON.stringify(reply.body);
    expect(text).not.toContain("api-internal");
    expect(text).not.toContain(api);
    expect(text).not.toContain("nobody.example.org");
  });

  test("a pull request preview counts as its app's, named as a preview and never linked (33.1)", async () => {
    const made = await sql<{ id: string }>`
      insert into service (workspace_id, project_id, environment_id, kind, name, app_name_base,
        app_name, server_id, settings, preview_of, preview_number)
      select workspace_id, project_id, environment_id, kind, name, app_name_base || '-pr7',
        app_name || '-pr7', server_id, settings, id, 7
      from service where id = ${web}
      returning id`.execute(h.test.db);
    const preview = made.rows[0]?.id as string;
    await h.test.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host: "pr-7-web.example.org",
        source: "own",
        service_id: preview,
        target: "host",
        dns: null as never,
      })
      .execute();
    log += `${line("pr-7-web.example.org", "/preview", 6, preview)}\n`;
    // Someone given only the app sees its preview too.
    const member = await addMember(h, owner, "member@example.com", {
      capabilities: ["analytics.see"],
      scope: { serviceIds: [web] },
    });
    const reply = await member.get("/analytics?range=24h");
    expect(reply.status).toBe(200);
    expect(reply.body.stats.requests).toBe(3);
    const entry = reply.body.table.entries.find(
      (item: { path: string }) => item.path === "/preview",
    );
    expect(entry.service).toMatchObject({
      id: preview,
      name: "web (preview #7)",
      projectId,
      environmentId: null,
    });
  });
});

describe("a project's services at once, and visits (spec 37.4)", () => {
  test("services= counts only those services' requests, from one read", async () => {
    const both = (await owner.get(`/analytics?range=24h&services=${web},${api.toUpperCase()}`))
      .body;
    expect(both.stats.requests).toBe(3);
    expect(
      both.table.entries.map((entry: { service: { id: string } }) => entry.service.id).sort(),
    ).toEqual([web, web, api].sort());
    // Without group, the table is requests, as before.
    expect(both.table.group).toBe("requests");
    expect(both.table.visits).toBeUndefined();
    // One environment's, however many services it has (a project's Logs).
    const whole = (await owner.get(`/analytics?range=24h&environment=${environmentId}`)).body;
    expect(whole.stats.requests).toBe(3);
    const none = (await owner.get(`/analytics?range=24h&environment=${crypto.randomUUID()}`)).body;
    expect(none.stats.requests).toBe(0);
    expect((await owner.get("/analytics?range=24h&environment=nope")).status).toBe(400);
    // One project's, over all its environments (Analytics' project filter, spec 51.2).
    const project = (await owner.get(`/analytics?range=24h&project=${projectId}`)).body;
    expect(project.stats.requests).toBeGreaterThanOrEqual(whole.stats.requests);
    for (const choice of project.serviceChoices as { service: { projectId: string } | null }[]) {
      expect(choice.service?.projectId).toBe(projectId);
    }
    const nobody = (await owner.get(`/analytics?range=24h&project=${crypto.randomUUID()}`)).body;
    expect(nobody.stats.requests).toBe(0);
    expect((await owner.get("/analytics?range=24h&project=nope")).status).toBe(400);
    const bad = await owner.get(`/analytics?range=24h&services=${web},nope`);
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe(ANALYTICS_MESSAGES.unknownService);
  });

  test("a request to the server's address that no route matched isn't counted (spec 35.1)", async () => {
    const bare = line("203.0.113.80", "/.env", 6, null, 404);
    log = `${log}${bare}\n`;
    const body = (await owner.get("/analytics?range=24h")).body;
    // The six of the log above, two of them to a domain no app has: those still show.
    expect(body.stats.requests).toBe(6);
    const hosts = body.hosts.map((item: { host: string }) => item.host);
    expect(hosts).toContain("nobody.example.org");
    expect(hosts).not.toContain("203.0.113.80");
  });

  test("group=visits: one visitor's requests are one row, the newest visit first", async () => {
    const other = (offsetSeconds: number, path: string) =>
      JSON.stringify({
        ...JSON.parse(line("web.example.org", path, offsetSeconds, web)),
        ClientHost: "198.51.100.40",
        "request_User-Agent": "curl/8.5.0",
      });
    log = `${log}${[other(6, "/health"), other(7, "/health")].join("\n")}\n`;
    const reply = await owner.get(`/analytics?range=24h&services=${web},${api}&group=visits`);
    expect(reply.status).toBe(200);
    const table = reply.body.table;
    expect(table.group).toBe("visits");
    expect(table.entries).toEqual([]);
    expect(table.total).toBe(2);
    expect(table.rangeText).toBe("1–2 of 2");
    // The requests still count every request.
    expect(reply.body.stats.requests).toBe(5);
    const [newest, first] = table.visits as {
      id: string;
      client: string;
      userAgent: string;
      first: string;
      last: string;
      requests: number;
      clientErrors: number;
      serverErrors: number;
      entries: { id: string; path: string; service: { name: string } }[];
    }[];
    expect(newest).toMatchObject({
      client: "198.51.100.40",
      userAgent: "curl/8.5.0",
      requests: 2,
      serverErrors: 0,
    });
    // One visit spans the project's services, its newest request first.
    expect(first).toMatchObject({ client: "192.0.2.7", userAgent: "", requests: 3 });
    expect(first?.serverErrors).toBe(1);
    expect(first?.entries.map((entry) => entry.path)).toEqual(["/v1", "/cart", "/"]);
    expect(first?.entries.map((entry) => entry.service.name)).toEqual([
      "api-internal",
      "web",
      "web",
    ]);
    expect(first?.id).toBe(first?.entries.at(-1)?.id as string);
    expect(Date.parse(first?.last as string) - Date.parse(first?.first as string)).toBe(2_000);
    // Oldest first: by when each visit began.
    const oldest = (
      await owner.get(`/analytics?range=24h&services=${web},${api}&group=visits&sort=time-asc`)
    ).body.table.visits as { client: string }[];
    expect(oldest.map((visit) => visit.client)).toEqual(["192.0.2.7", "198.51.100.40"]);
    expect((await owner.get("/analytics?range=24h&group=sessions")).status).toBe(400);
  });
});
