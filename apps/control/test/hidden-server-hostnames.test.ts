import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { followDeploymentCapability } from "../src/agent/catalog/deploys.ts";
import { readServiceCapability } from "../src/agent/catalog/service-read.ts";
import { pendingDnsReply } from "../src/agent/flows/deploy-loop.ts";
import {
  type HostnameView,
  OTHER_SERVER_RECORD_LABEL,
  OTHER_SERVER_RECORD_NOTE,
} from "../src/domains/hostnames.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { dispatchNotifications } from "../src/notifications/dispatcher.ts";
import { setNotificationTransport } from "../src/notifications/transport.ts";
import { chooseLabel } from "../src/servers/servers.ts";
import { defaultObjects } from "../src/services.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { actorOf, addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Hostnames don't name servers (spec 32.28c). A new server gets a random label, so its name is
 * in none of its hostnames. Mia, a member, was given alphaweb but not Zuluserver, the server it
 * runs on: she sees alphaweb's hostname as it is, and never the server's name, its wildcard
 * record or its address, on the service's pages, Domains, the deploy log, the Agent or her
 * notification channel. The owner sees all of it.
 */

setDefaultTimeout(60_000);

const DOMAIN = "apps.example.com";
const SERVER_IP = "198.51.100.77";
/** The server's name and address, in any letter case. */
const HIDDEN = /zulu|198\.51\.100\.77/i;

const noDns: DnsLookup = {
  async resolve4(name) {
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6() {
    throw new LookupError("no_data", "none");
  },
  async resolveCname() {
    throw new LookupError("no_data", "none");
  },
  async resolveNs() {
    throw new LookupError("no_data", "none");
  },
  async soaSerialAt() {
    throw new LookupError("failed", "no answer");
  },
};

let h: Harness;
let jobs: JobWorker;
let owner: Browser;
let mia: Browser;
let serverId = "";
let label = "";
let serviceId = "";
let deploymentId = "";
let host = "";
let hostnameId = "";
/** What the channels posted, by the host name of the address each was given. */
// biome-ignore lint/suspicious/noExplicitAny: tests read whatever JSON was posted.
const sent: { host: string; body: Record<string, any> }[] = [];

/** The server's wildcard record, which only people given the server see. */
const wildcard = () => `*.${label}.${DOMAIN}`;

/** Nothing Mia reads names the server, its address or its record. */
function namesNothing(body: unknown): void {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(HIDDEN);
  expect(text).not.toContain(wildcard());
}

async function runJobs(): Promise<void> {
  while (await jobs.runOnce()) {}
}

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      hostPublicIPv4: "203.0.113.10",
      domains: {
        platformDomain: DOMAIN,
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  jobs = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  setNotificationTransport(h.services, {
    http: async (input, init) => {
      const url = new URL(String(input));
      const name = new Headers(init?.headers).get("host") ?? url.host;
      sent.push({ host: name, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response("ok", { status: 200 });
    },
    resolve: async () => ["34.120.0.10"],
    retryDelaysMs: [0, 0, 0],
  });
  owner = await setUpNamedOwner(h);
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  const keyId = (
    await owner.post("/ssh-keys", {
      name: "deploy",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    })
  ).body.key.id;
  const created = await owner.post("/servers", {
    name: "Zuluserver",
    sshKeyId: keyId,
    address: SERVER_IP,
    sshUser: "root",
  });
  expect(created.status).toBe(201);
  serverId = created.body.server.id;
  label = created.body.server.label;
  await h.test.db
    .updateTable("server")
    .set({ setup_state: "ready" })
    .where("id", "=", serverId)
    .execute();
  await FakeRunner.connect(h.test.db, h.services.runners, serverId);
  const project = await makeProject(owner, "alphaproj");
  const made = await makeService(owner, project.environments.development as string, {
    kind: "application",
    name: "alphaweb",
    serverId,
    settings: { image: "nginx:alpine", servicePort: 80 },
  });
  serviceId = made.service.id;
  await owner.patch(`/services/${serviceId}/deploy-settings`, { stabilitySeconds: 0 });
  mia = await addMember(h, owner, "mia@example.com", {
    capabilities: ["notifications.manage"],
    scope: { serviceIds: [serviceId] },
  });
  const channel = await mia.post("/notification-channels", {
    name: "Miachan",
    type: "webhook",
    fields: { url: "https://mia.example.com/hook" },
    events: ["deploy.succeeded"],
  });
  expect(channel.status).toBe(201);
  const started = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(started.status).toBe(202);
  deploymentId = started.body.deployment.id;
  await runJobs();
  expect((await owner.get(`/deployments/${deploymentId}`)).body.deployment.status).toBe("active");
  const [row] = await h.test.db
    .selectFrom("hostname")
    .select(["id", "host"])
    .where("service_id", "=", serviceId)
    .execute();
  host = row?.host as string;
  hostnameId = row?.id as string;
  // The DNS note reaches the log once its lookup answered, after the deploy.
  for (let i = 0; i < 200; i++) {
    const text = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text;
    if (String(text).includes("is assigned")) break;
    await Bun.sleep(25);
  }
  await dispatchNotifications(h.services, silentLogger);
}, 120_000);

afterAll(async () => {
  h?.services.runners.stop();
  await h?.drop();
}, 60_000);

describe("a new server's label is random (32.28c)", () => {
  test("8 lowercase letters and digits, starting with a letter; its name is in none of its hostnames", async () => {
    expect(label).toMatch(/^[a-z][a-z0-9]{7}$/);
    expect(label).not.toMatch(HIDDEN);
    expect(host).toMatch(new RegExp(`^[a-z][a-z0-9]{7}\\.${label}\\.apps\\.example\\.com$`));
    expect(host).not.toMatch(HIDDEN);
    // The owner, given everything, sees the wildcard record under it, with the address.
    const card = (await owner.get(`/servers/${serverId}/dns-card`)).body;
    expect(JSON.stringify(card)).toContain(wildcard());
  });

  test("a label another server has is never taken again", async () => {
    let calls = 0;
    // The first draw is the existing server's label ("a" then seven letters and digits).
    const taken = Uint8Array.from(label, (char) =>
      char >= "a" && char <= "z" ? char.charCodeAt(0) - 97 : char.charCodeAt(0) - 48 + 26,
    );
    const random = (size: number) => {
      calls++;
      return calls === 1 ? taken : Uint8Array.from({ length: size }, (_, i) => i + 1);
    };
    const next = await chooseLabel(h.test.db, random);
    expect(calls).toBe(2);
    expect(next).not.toBe(label);
    expect(next).toBe("bcdefghi");
  });
});

describe("what Mia sees of her app on a server she wasn't given (32.28c)", () => {
  test("the service's hostnames and Domains: her hostname, no record, no address, no name", async () => {
    const service = await mia.get(`/services/${serviceId}`);
    expect(service.status).toBe(200);
    namesNothing(service.body);

    const listed = await mia.get(`/services/${serviceId}/hostnames`);
    expect(listed.status).toBe(200);
    const view = listed.body.hostnames[0] as HostnameView;
    expect(view.hostname).toBe(host);
    expect(view.dns).toMatchObject({
      label: OTHER_SERVER_RECORD_LABEL,
      note: OTHER_SERVER_RECORD_NOTE,
      record: null,
    });
    expect(view.target).toMatchObject({ name: "Another server", address: null });
    namesNothing(listed.body);

    const domains = await mia.get("/domains/hostnames");
    expect(domains.status).toBe(200);
    expect(JSON.stringify(domains.body)).toContain(host);
    namesNothing(domains.body);
    const one = await mia.get(`/domains/hostnames/${hostnameId}`);
    expect(one.status).toBe(200);
    expect(one.body.hostname.dns.label).toBe(OTHER_SERVER_RECORD_LABEL);
    namesNothing(one.body);
    const checked = await mia.post(`/domains/hostnames/${hostnameId}/check-dns`, {});
    expect(checked.status).toBe(200);
    expect(checked.body.message).toBe(OTHER_SERVER_RECORD_NOTE);
    namesNothing(checked.body);

    // The owner gets the record to add, with the server's name and address.
    const theirs = (await owner.get(`/services/${serviceId}/hostnames`)).body
      .hostnames[0] as HostnameView;
    expect(theirs.dns.record).toMatchObject({ name: wildcard(), value: SERVER_IP });
    expect(theirs.target).toMatchObject({ name: "Zuluserver", address: SERVER_IP });
    expect(theirs.dns.label).not.toBe(OTHER_SERVER_RECORD_LABEL);
  });

  test("Generate a domain: the suggestion and the new hostname's note say another server", async () => {
    const suggestion = await mia.get(`/services/${serviceId}/hostnames/suggestion`);
    expect(suggestion.status).toBe(200);
    expect(suggestion.body.message).toMatch(
      new RegExp(
        `^It will be live at https://[a-z][a-z0-9]{7}\\.${label}\\.apps\\.example\\.com once another server has its DNS record\\.$`,
      ),
    );
    expect(suggestion.body.record).toBeNull();
    namesNothing(suggestion.body);

    const generated = await mia.post(`/services/${serviceId}/hostnames/generate`, { path: "/" });
    expect(generated.status).toBe(201);
    expect(generated.body.missingRecord).toEqual({
      record: null,
      status: "no_record",
      message: OTHER_SERVER_RECORD_NOTE,
    });
    namesNothing(generated.body);

    const theirs = await owner.get(`/services/${serviceId}/hostnames/suggestion`);
    expect(theirs.body.record).toMatchObject({
      name: wildcard(),
      value: SERVER_IP,
      message: "It loads once Zuluserver has this DNS record.",
    });
    await h.test.db.deleteFrom("hostname").where("id", "=", generated.body.hostname.id).execute();
  });

  test("the deploy log says the hostname waits for another server's record", async () => {
    const log = await mia.get(`/deployments/${deploymentId}/log?lines=all`);
    expect(log.status).toBe(200);
    expect(log.body.text).toContain(
      `${host} is assigned, but it won't load until another server has its DNS record. HTTPS starts on its own once it does.`,
    );
    namesNothing(log.body);
    const theirs = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text;
    expect(theirs).toContain(
      `${host} is assigned, but it won't load until this DNS record exists: ${wildcard()} A ${SERVER_IP} (DNS only, not proxied).`,
    );
  });

  test("the Agent: the address, and that it waits for another server's record", async () => {
    const ctx = {
      services: h.services,
      actor: await actorOf(h, mia),
      signal: new AbortController().signal,
    } as never;
    const followed = (await followDeploymentCapability.run(ctx, {
      service: "alphaweb",
      seconds: 5,
    } as never)) as {
      result: { outcome: string; liveAt: string[]; pendingDns: unknown[]; note: string };
    };
    expect(followed.result).toMatchObject({
      outcome: "succeeded",
      liveAt: [`https://${host}`],
      pendingDns: [{ hostname: host, record: null, note: OTHER_SERVER_RECORD_NOTE }],
    });
    namesNothing(followed);
    const read = await readServiceCapability.run(ctx, { service: "alphaweb" } as never);
    expect(JSON.stringify(read)).toContain(OTHER_SERVER_RECORD_LABEL);
    namesNothing(read);
    const views = (await mia.get(`/services/${serviceId}/hostnames`)).body
      .hostnames as HostnameView[];
    const reply = pendingDnsReply(views[0] as HostnameView);
    expect(reply).toContain(`Its address is https://${host}. ${OTHER_SERVER_RECORD_NOTE}`);
    namesNothing(reply);
  });

  test("her notification channel gets her app's address and nothing of the server", async () => {
    const mine = sent.filter((item) => item.host === "mia.example.com").map((item) => item.body);
    expect(mine.map((body) => body.headline)).toEqual(["Deployed alphaweb"]);
    expect(JSON.stringify(mine)).toContain(host);
    namesNothing(mine);
  });
});
