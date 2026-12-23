import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "kysely";
import { consoleHostnames } from "../src/domains/addresses.ts";
import { refreshSnapshot } from "../src/domains/certificates.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { listRoutes } from "../src/routing/routes.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";

/**
 * Settings → Domain (spec 32.5, 10.9): the console's own address, its record, "Check again" and
 * the certificate, for instance administrators. About Nearzero's checklist is gone, so its old
 * link points at the new page.
 */

setDefaultTimeout(120_000);

const HOST_IP = "203.0.113.10";
const HOSTNAME = "nz.example.org";

/** DNS as each test says: A and AAAA answers by name, else nothing. */
const a = new Map<string, string[]>();
const aaaa = new Map<string, string[]>();
const lookups: string[] = [];
const fakeDns: DnsLookup = {
  async resolve4(name) {
    lookups.push(name);
    const found = a.get(name);
    if (found) return found;
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6(name) {
    const found = aaaa.get(name);
    if (found) return found;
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
let owner: Browser;
let mia: Browser;

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      hostPublicIPv4: HOST_IP,
      domains: { managementHostname: null, dns: fakeDns, sleep: async () => {} },
    },
  });
});

afterAll(async () => {
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate address_setting, certificate_snapshot`.execute(h.test.db);
  h.services.domains.managementHostname = null;
  a.clear();
  aaaa.clear();
  lookups.length = 0;
  owner = await setUpNamedOwner(h);
  mia = await addMemberThroughInvitation(h, owner, "mia@example.com");
});

function certificateStatus(names: string[], notAfter: number) {
  return JSON.stringify({
    readable: true,
    error: null,
    certificates: [{ names, notBefore: 0, notAfter, issuer: "Let's Encrypt" }],
    uploaded: [],
    attempts: [],
    holds: [],
    backoff: [],
    checkedAt: Date.now(),
  });
}

function uploadedStatus(names: string[], notAfter: number) {
  return JSON.stringify({
    ...JSON.parse(certificateStatus([], 0)),
    certificates: [],
    uploaded: [{ id: "0b7f3b1e-8c1c-4a52-9b55-2f1c3f5a7d10", names, notAfter }],
  });
}

async function saveSnapshot(status: string) {
  await h.test.db
    .insertInto("certificate_snapshot")
    .values({ target: HOST_TARGET, status, error: null })
    .onConflict((c) => c.column("target").doUpdateSet({ status }))
    .execute();
}

/** Runs `body` with a host runner connected whose router answers what `status` says. */
async function withRouter(status: () => unknown, body: () => Promise<void>) {
  const runner = await FakeRunner.connect(h.test.db, h.services.runners, null);
  runner.extraHandlers.set("certificates.status", async () => status());
  try {
    await body();
  } finally {
    runner.disconnect();
  }
}

describe("Settings → Domain (spec 32.5)", () => {
  test("without a hostname it needs setup, and the old checklist link points at the new page", async () => {
    const about = await owner.get("/about/address");
    expect(about.status).toBe(200);
    expect(about.body.checklist.consoleAddress).toMatchObject({
      state: "needs_setup",
      label: "Needs setup",
      message: null,
      warnings: [],
      certificateExpires: null,
      link: "/dashboard/settings/domain",
    });
    expect(about.body.publicDomain).toMatchObject({
      hostname: null,
      canConfigure: true,
      record: null,
      note: "Ports 80 and 443 must be open on this server for HTTPS.",
      changeNote: null,
    });
    expect(lookups).toEqual([]);
  });

  test("Check again asks DNS now; reading the page uses the last few seconds' answer", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    const first = await owner.get("/about/address");
    expect(first.body.checklist.consoleAddress).toMatchObject({
      state: "dns",
      label: "Waiting for DNS",
      message: `${HOSTNAME} doesn't resolve yet. Add the A record pointing at ${HOST_IP}; DNS changes can take a few minutes.`,
    });
    expect(first.body.publicDomain.record).toEqual({ type: "A", name: HOSTNAME, value: HOST_IP });
    // The installer's note on changing an address that is already set.
    expect(first.body.publicDomain.changeNote).toBe(
      "Changing the console's address needs the migration steps in the install guide.",
    );

    // The record is added: a reload within the cache window still shows the old answer…
    a.set(HOSTNAME, [HOST_IP]);
    const cached = await owner.get("/about/address");
    expect(cached.body.checklist.consoleAddress.state).toBe("dns");
    const before = lookups.length;
    // …and Check again asks DNS at once.
    const checked = await owner.post("/about/address/check");
    expect(checked.status).toBe(200);
    expect(lookups.length).toBeGreaterThan(before);
    expect(checked.body.checklist.consoleAddress).toMatchObject({
      state: "https_pending",
      label: "Getting a certificate",
      message: `${HOSTNAME} points at this server (${HOST_IP}).`,
      warnings: [],
      certificateExpires: null,
    });
    expect(Date.parse(checked.body.checklist.consoleAddress.checkedAt)).toBeGreaterThan(
      Date.now() - 60_000,
    );
  });

  test("the certificate's state: pending, then ready with its expiry; an expired one doesn't count", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    a.set(HOSTNAME, [HOST_IP]);
    const expired = Date.now() - 60_000;
    await h.test.db
      .insertInto("certificate_snapshot")
      .values({
        target: HOST_TARGET,
        status: certificateStatus([HOSTNAME], expired),
        error: null,
      })
      .execute();
    expect((await owner.post("/about/address/check")).body.checklist.consoleAddress).toMatchObject({
      state: "https_pending",
      certificateExpires: null,
    });

    const valid = Date.now() + 60 * 86_400_000;
    await h.test.db
      .updateTable("certificate_snapshot")
      .set({ status: certificateStatus(["other.example.org", HOSTNAME], valid) })
      .execute();
    const ready = (await owner.post("/about/address/check")).body.checklist.consoleAddress;
    expect(ready).toMatchObject({ state: "ready", label: "Ready" });
    expect(ready.certificateExpires).toBe(new Date(valid).toISOString());
  });

  test("Check again asks the host's router for its certificate too", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    a.set(HOSTNAME, [HOST_IP]);
    const valid = Date.now() + 60 * 86_400_000;
    let names: string[] = [];
    await withRouter(
      () => JSON.parse(certificateStatus(names, valid)),
      async () => {
        await owner.post("/about/address/check");
        // The certificate arrives.
        names = [HOSTNAME];
        // The page itself reads the last answer, which is every 5 minutes'.
        const read = await owner.get("/about/address");
        expect(read.body.checklist.consoleAddress.state).toBe("https_pending");
        const checked = await owner.post("/about/address/check");
        expect(checked.body.checklist.consoleAddress).toMatchObject({
          state: "ready",
          certificateExpires: new Date(valid).toISOString(),
        });
      },
    );
  });

  test("an uploaded certificate that covers the hostname makes it ready", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    a.set(HOSTNAME, [HOST_IP]);
    const valid = Date.now() + 60 * 86_400_000;
    await saveSnapshot(uploadedStatus(["*.example.org"], valid));
    expect((await owner.get("/about/address")).body.checklist.consoleAddress).toMatchObject({
      state: "ready",
      certificateExpires: new Date(valid).toISOString(),
    });
  });

  test("an uploaded wildcard fixes the saved hostname only once its DNS points here", async () => {
    h.services.domains.managementHostname = null;
    a.set(HOSTNAME, ["192.0.2.77"]);
    const status = uploadedStatus(["*.example.org"], Date.now() + 60 * 86_400_000);
    await withRouter(
      () => JSON.parse(status),
      async () => {
        await owner.put("/about/public-domain", { hostname: HOSTNAME, email: "ops@example.org" });
        const canRemove = async () => {
          await refreshSnapshot(h.services, HOST_TARGET);
          return (await owner.get("/about/address")).body.publicDomain.canRemove;
        };
        // A wildcard covers a mistyped name as well, so it says nothing by itself.
        expect(await canRemove()).toBe(true);
        a.set(HOSTNAME, [HOST_IP]);
        await owner.post("/about/address/check");
        expect(await canRemove()).toBe(false);
      },
    );
  });

  test("a store that can't be read for a while doesn't lose the certificates it held", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    a.set(HOSTNAME, [HOST_IP]);
    const valid = Date.now() + 60 * 86_400_000;
    await saveSnapshot(certificateStatus([HOSTNAME], valid));
    const unreadable = {
      ...JSON.parse(certificateStatus([], 0)),
      readable: false,
      error: "Couldn't read the router's certificates: no such container",
      certificates: [],
    };
    await withRouter(
      () => unreadable,
      async () => {
        const checked = await owner.post("/about/address/check");
        expect(checked.body.checklist.consoleAddress.state).toBe("ready");
      },
    );
  });

  test("a console moved by the migration steps uses its new hostname and still answers on the old", async () => {
    a.set(HOSTNAME, [HOST_IP]);
    const valid = Date.now() + 60 * 86_400_000;
    await withRouter(() => JSON.parse(certificateStatus([HOSTNAME], valid)), movedConsole);
  });

  async function movedConsole() {
    // Saved in Settings → Domain, with HTTPS…
    const first = await owner.put("/about/public-domain", {
      hostname: HOSTNAME,
      email: "ops@example.org",
    });
    expect(first.status).toBe(200);
    await owner.post("/about/address/check");
    // …then the install command ran with NEARZERO_MANAGEMENT_HOSTNAME and the confirmation.
    const moved = "console.example.net";
    h.services.domains.managementHostname = moved;
    a.set(moved, [HOST_IP]);
    const about = await owner.get("/about/address");
    expect(about.body.publicDomain).toMatchObject({ hostname: moved, canRemove: false });
    // Saving the email there keeps the old name's routes: links and servers may still use it.
    const saved = await owner.put("/about/public-domain", {
      hostname: moved,
      email: "new@example.org",
    });
    expect(saved.status).toBe(200);
    const routes = await listRoutes(h.services, HOST_TARGET);
    expect(routes.map((route) => [route.key, route.hostnames])).toEqual([
      ["nearzero-console", [HOSTNAME]],
      ["nearzero-console-runner", [HOSTNAME]],
    ]);
    expect(await consoleHostnames(h.services)).toEqual([moved, HOSTNAME]);
  }

  test("an AAAA record beside the right A record is named, since Let's Encrypt may use it", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    a.set(HOSTNAME, [HOST_IP]);
    aaaa.set(HOSTNAME, ["2001:db8::1"]);
    const reply = await owner.post("/about/address/check");
    expect(reply.body.checklist.consoleAddress.state).toBe("https_pending");
    expect(reply.body.checklist.consoleAddress.warnings).toEqual([
      "An AAAA (IPv6) record points to 2001:db8::1. Let's Encrypt tries IPv6 first, so remove it unless it reaches this server.",
    ]);
  });

  test("saving the domain checks DNS afresh, and a different address keeps the installer's steps", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    // An answer from before the record existed is in the cache…
    await owner.get("/about/address");
    a.set(HOSTNAME, [HOST_IP]);
    // …but saving asks again, so the result is current.
    const saved = await owner.put("/about/public-domain", {
      hostname: HOSTNAME,
      email: "ops@example.org",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.checklist.consoleAddress.state).toBe("https_pending");
    expect(saved.body.message).toBe(
      `Saved. Add the record ${HOSTNAME} A ${HOST_IP}; HTTPS starts once it points here. Ports 80 and 443 must be open on this server for HTTPS.`,
    );
    const moved = await owner.put("/about/public-domain", {
      hostname: "console.example.org",
      email: "ops@example.org",
    });
    expect(moved.status).toBe(409);
    expect(moved.body.error.fields.hostname).toContain(
      "run the install command again with NEARZERO_MANAGEMENT_HOSTNAME=console.example.org and NEARZERO_CONFIRM_ADDRESS_CHANGE=true",
    );
  });

  test("only instance administrators check or change it, in any workspace", async () => {
    h.services.domains.managementHostname = HOSTNAME;
    const refusal = "Only Nearzero administrators can configure the console's public domain.";
    const checked = await mia.post("/about/address/check");
    expect(checked.status).toBe(403);
    expect(checked.body.error.message).toBe(refusal);
    expect(
      (await mia.put("/about/public-domain", { hostname: HOSTNAME, email: "m@example.org" }))
        .status,
    ).toBe(403);
    // Reading where it stands stays open to members, without the controls.
    const read = await mia.get("/about/address");
    expect(read.status).toBe(200);
    expect(read.body.publicDomain.canConfigure).toBe(false);

    // Owning a workspace of their own doesn't make Mia an administrator of the install.
    // (The switcher hides a personal workspace beside others, so it is looked up here.)
    const own = await h.test.db
      .selectFrom("membership as m")
      .innerJoin("person as p", "p.id", "m.person_id")
      .select("m.workspace_id")
      .where("p.email", "=", "mia@example.com")
      .where("m.role", "=", "owner")
      .executeTakeFirstOrThrow();
    expect((await mia.post(`/workspaces/${own.workspace_id}/switch`)).status).toBe(200);
    expect((await mia.get("/workspace")).body.role).toBe("owner");
    const elsewhere = await mia.post("/about/address/check");
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body.error.message).toBe(refusal);
  });
});
