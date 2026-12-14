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
import { onLogRunnerReady, runCleanup } from "../src/analytics/area.ts";
import { readerFor } from "../src/analytics/reader.ts";
import { silentLogger } from "../src/log.ts";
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
import { addMember, addServer, makeProject, makeService } from "./support/projects.ts";

/**
 * Request logs on every server (spec 37.1), against the database and fake runners whose request
 * logs are strings: the host's and a server's requests on one page, each named by its server;
 * the server filter; a server that is offline keeps what was read and is named in the note; the
 * host offline doesn't hide the servers; the recording switch, cleanup and "Delete all" reach
 * every server; a member sees "Another server" for a server they weren't given.
 */

setDefaultTimeout(120_000);

interface Log {
  text: string;
  fileId: string;
  configured: boolean[];
  trims: number;
}

let h: Harness;
let owner: Browser;
let workspaceId = "";
let serverId = "";
let hostRunner: FakeRunner;
let serverRunner: FakeRunner;
const logs = new Map<string, Log>();

const START = Date.now() - 10 * 60_000;

function line(host: string, path: string, offsetSeconds: number, status = 200): string {
  return JSON.stringify({
    ClientHost: "192.0.2.7",
    DownstreamStatus: status,
    Duration: 3_000_000,
    RequestHost: host,
    RequestMethod: "GET",
    RequestPath: path,
    StartUTC: new Date(START + offsetSeconds * 1000).toISOString(),
  });
}

/** A runner whose router's request log is `logs.get(key)`. */
function serveLog(runner: FakeRunner, key: string): void {
  logs.set(key, { text: "", fileId: "1:1", configured: [], trims: 0 });
  const log = () => logs.get(key) as Log;
  runner.extraHandlers.set("access-log.configure", async (params) => {
    log().configured.push(params.enabled === true);
    return { enabled: params.enabled === true, changed: false };
  });
  runner.extraHandlers.set("access-log.read", async (params) => {
    const bytes = new TextEncoder().encode(log().text);
    const asked = params.fromOffset === null ? null : Number(params.fromOffset);
    const from = asked === null || asked > bytes.length ? 0 : asked;
    const slice = bytes.subarray(from, Math.min(bytes.length, from + Number(params.maxBytes)));
    const last = slice.lastIndexOf(10);
    const piece = last < 0 ? slice.subarray(0, 0) : slice.subarray(0, last + 1);
    return {
      exists: true,
      size: bytes.length,
      fileId: log().fileId,
      start: from,
      end: from + piece.length,
      data: Buffer.from(piece).toString("base64"),
    };
  });
  runner.extraHandlers.set("access-log.trim", async (params) => {
    const lines = log().text.split("\n").filter(Boolean);
    const keep = Number(params.keepLines);
    const cut = lines.slice(0, Math.max(0, lines.length - keep));
    const removedBytes = new TextEncoder().encode(cut.map((item) => `${item}\n`).join("")).length;
    log().text = lines
      .slice(cut.length)
      .map((item) => `${item}\n`)
      .join("");
    log().trims++;
    return { kept: lines.length - cut.length, removedBytes };
  });
  runner.extraHandlers.set("access-log.clear", async () => {
    log().text = "";
    return { cleared: true };
  });
}

function write(key: string, ...lines: string[]): void {
  const log = logs.get(key) as Log;
  log.text += lines.map((item) => `${item}\n`).join("");
}

async function page(query = "", browser: Browser = owner) {
  const reply = await browser.get(`/analytics?range=24h${query}`);
  expect(reply.status).toBe(200);
  return reply.body;
}

beforeAll(async () => {
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects: defaultObjects() } });
  hostRunner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  serveLog(hostRunner, "host");
}, 300_000);

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
}, 300_000);

beforeEach(async () => {
  await h.reset();
  await sql`truncate request_country, request_log_source, job`.execute(h.test.db);
  await h.test.db
    .insertInto("analytics_setting")
    .values({ id: true, enabled: true, countries_since: new Date(START - 60_000) })
    .onConflict((conflict) =>
      conflict
        .column("id")
        .doUpdateSet({ enabled: true, countries_since: new Date(START - 60_000) }),
    )
    .execute();
  if (!h.services.runners.isOnline(HOST_TARGET)) await hostRunner.reconnect();
  owner = await setUpNamedOwner(h);
  workspaceId = (await owner.get("/workspace")).body.workspace.id;
  serverId = await addServer(h, owner, "web-2");
  serverRunner = await FakeRunner.connect(h.test.db, h.services.runners, serverId);
  serveLog(serverRunner, serverId);
  serveLog(hostRunner, "host");
  readerFor(HOST_TARGET).reset();
  // Both logs use the same file id and offsets, so only the server tells their lines apart.
  write("host", line("shop.example.org", "/", 0), line("shop.example.org", "/cart", 1, 500));
  write(
    serverId,
    line("blog.example.org", "/", 2),
    line("blog.example.org", "/feed", 3),
    line("blog.example.org", "/missing", 4, 404),
  );
});

describe("every server's requests (spec 37.1)", () => {
  test("one page counts the host's and the server's requests, each named by its server", async () => {
    const body = await page();
    expect(body.stats.requests).toBe(5);
    expect(body.table.entries.map((entry: { path: string }) => entry.path)).toEqual([
      "/missing",
      "/feed",
      "/",
      "/cart",
      "/",
    ]);
    const servers = body.table.entries.map((entry: { server: { id: string; name: string } }) =>
      [entry.server.id, entry.server.name].join(" "),
    );
    expect(servers).toEqual([
      `${serverId} web-2`,
      `${serverId} web-2`,
      `${serverId} web-2`,
      "host Nearzero host",
      "host Nearzero host",
    ]);
    const ids = body.table.entries.map((entry: { id: string }) => entry.id);
    expect(new Set(ids).size).toBe(5);
    expect(body.serverChoices).toEqual([
      { value: serverId, server: { id: serverId, name: "web-2" }, requests: 3, errors: 1 },
      { value: "host", server: { id: "host", name: "Nearzero host" }, requests: 2, errors: 1 },
    ]);
    expect(body.note).toBe("");
    expect(body.source.error).toBeNull();
    expect(body.hosts.map((item: { host: string }) => item.host)).toEqual([
      "blog.example.org",
      "shop.example.org",
    ]);
  });

  test("the server filter keeps one server's requests, and the other filters still offer both", async () => {
    const onServer = await page(`&server=${serverId}`);
    expect(onServer.stats.requests).toBe(3);
    expect(onServer.selectedServer).toEqual({ id: serverId, name: "web-2" });
    expect(onServer.serverChoices).toHaveLength(2);
    const onHost = await page("&server=host&status=5xx");
    expect(onHost.table.entries.map((entry: { path: string }) => entry.path)).toEqual(["/cart"]);
    expect(onHost.serverChoices).toEqual([
      { value: "host", server: { id: "host", name: "Nearzero host" }, requests: 1, errors: 1 },
    ]);
    const wrong = await owner.get("/analytics?server=not-a-server");
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.message).toBe(ANALYTICS_MESSAGES.unknownServer);
  });

  test("a server that goes offline keeps what was read, and the note names it", async () => {
    expect((await page()).stats.requests).toBe(5);
    serverRunner.disconnect();
    write("host", line("shop.example.org", "/later", 5));
    await Bun.sleep(1_600);
    const body = await page();
    expect(body.stats.requests).toBe(6);
    expect(body.source.error).toBeNull();
    expect(body.note).toBe(
      "web-2 isn't connected, so its newest requests can't be read right now.",
    );
    expect(body.recording.runnerOnline).toBe(true);
  });

  test("with the host's runner away, the servers' requests still show", async () => {
    hostRunner.disconnect();
    const body = await page();
    expect(body.stats.requests).toBe(3);
    expect(body.source.error).toBeNull();
    expect(body.note).toBe(
      "Nearzero host isn't connected, so its newest requests can't be read right now.",
    );
  });

  test("with no runner connected, the page says so", async () => {
    hostRunner.disconnect();
    serverRunner.disconnect();
    const body = await page();
    expect(body.source.error).toBe(ANALYTICS_MESSAGES.noneConnected);
    expect(body.recording.runnerOnline).toBe(false);
  });

  test("a server that isn't set up yet isn't read", async () => {
    await h.test.db
      .updateTable("server")
      .set({ setup_state: "running" })
      .where("id", "=", serverId)
      .execute();
    const body = await page();
    expect(body.stats.requests).toBe(2);
    expect(body.serverChoices).toHaveLength(1);
  });
});

describe("one switch, one cleanup, one Delete all (spec 37.1)", () => {
  test("turning logging off reaches every router, and a runner that connects gets the setting", async () => {
    const off = await owner.patch("/analytics/settings", { enabled: false });
    expect(off.status).toBe(200);
    await Bun.sleep(300);
    expect(logs.get("host")?.configured.at(-1)).toBe(false);
    expect(logs.get(serverId)?.configured.at(-1)).toBe(false);
    serverRunner.disconnect();
    (logs.get(serverId) as Log).configured.length = 0;
    await serverRunner.reconnect();
    await onLogRunnerReady(h.services, serverId);
    expect(logs.get(serverId)?.configured).toContain(false);
    const settings = (await page()).settings;
    expect(settings.applyError).toBeNull();
  });

  test("a cleanup trims every connected server and names the one that was offline", async () => {
    const due = new Date(Date.now() + 60_000);
    await h.test.db.updateTable("analytics_setting").set({ next_cleanup_at: due }).execute();
    serverRunner.disconnect();
    await runCleanup(h.services, silentLogger, due.toISOString());
    expect(logs.get("host")?.trims).toBe(1);
    expect(logs.get(serverId)?.trims).toBe(0);
    const settings = (await page()).settings;
    expect(settings.lastCleanupError).toBe(
      "web-2: Its runner wasn't connected, so it is cleaned up next time.",
    );
  });

  test("Delete all empties every connected server's log, and says which kept theirs", async () => {
    const all = await owner.post("/analytics/delete-all");
    expect(all.status).toBe(200);
    expect(all.body.message).toBe(ANALYTICS_MESSAGES.deleted);
    expect(logs.get("host")?.text).toBe("");
    expect(logs.get(serverId)?.text).toBe("");
    write(serverId, line("blog.example.org", "/again", 6));
    write("host", line("shop.example.org", "/again", 6));
    serverRunner.disconnect();
    const some = await owner.post("/analytics/delete-all");
    expect(some.status).toBe(200);
    expect(some.body.message).toBe(
      "Deleted every recorded request. web-2 isn't connected, so its requests stay until you delete them again.",
    );
    expect(logs.get(serverId)?.text).not.toBe("");
  });
});

describe("who sees which server (spec 37.1, 32.13)", () => {
  test("a member sees their service's requests from a server they weren't given as Another server", async () => {
    const project = await makeProject(owner, "blog", ["production"]);
    const environmentId = project.environments.production as string;
    const blog = (await makeService(owner, environmentId, { kind: "redis", name: "blog" })).service
      .id;
    await h.test.db
      .insertInto("hostname")
      .values({
        workspace_id: workspaceId,
        host: "blog.example.org",
        source: "own",
        service_id: blog,
        target: serverId,
        dns: null as never,
      })
      .execute();
    const member = await addMember(h, owner, "mia@example.com", {
      capabilities: ["analytics.see"],
      scope: { projectIds: [project.projectId] },
    });
    const body = await page("", member);
    expect(body.stats.requests).toBe(3);
    expect(
      new Set(body.table.entries.map((entry: { server: { name: string } }) => entry.server.name)),
    ).toEqual(new Set([ANALYTICS_MESSAGES.otherServer]));
    expect(body.settings.applyError).toBeNull();
  });
});
