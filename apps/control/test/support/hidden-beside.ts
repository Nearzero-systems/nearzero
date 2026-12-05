import { type DnsLookup, LookupError } from "../../src/domains/settings.ts";
import { defaultObjects } from "../../src/services.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./harness.ts";
import { addMember, makeProject, makeService } from "./projects.ts";

/**
 * A workspace where every hidden thing sits beside a given one (spec 32.23a), for the tests of
 * what a member is counted, told and able to change: zuluweb shares the staging environment and
 * the Nolimit server with alphaweb. Mia, a member, was given alphaweb (which gives her staging
 * and its project too), Nolimit, the Alpha zone, and the whole qa environment of another
 * project, with its one app, betaweb. Ada is an admin and Olivia the owner. Every kind is
 * registered as the control plane registers it; no server has a runner unless a test connects
 * one.
 */

/** Everything Mia wasn't given, in any letter case. */
export const HIDDEN = /zulu/i;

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

export interface HiddenBeside {
  harness: Harness;
  owner: Browser;
  mia: Browser;
  ada: Browser;
  workspaceId: string;
  miaId: string;
  nolimit: string;
  staging: string;
  qa: string;
  alphaweb: string;
  zuluweb: string;
  betaweb: string;
  alphaZone: string;
}

export async function hiddenBeside(): Promise<HiddenBeside> {
  const harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns: noDns,
        sleep: async () => {},
      },
    },
  });
  const owner = await setUpNamedOwner(harness);
  const workspaceId = (await owner.get("/workspace")).body.workspace.id as string;
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  const keyId = (
    await owner.post("/ssh-keys", {
      name: "Alphakey",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    })
  ).body.key.id;
  const nolimit = (
    await owner.post("/servers", {
      name: "Nolimit",
      sshKeyId: keyId,
      address: "198.51.100.41",
      sshUser: "root",
    })
  ).body.server.id as string;
  // A service is created with linked copies in its project's other environments (spec 05 5.4),
  // so qa is in a project of its own.
  const staging = (await makeProject(owner, "Shop", ["staging"])).environments.staging as string;
  const qa = (await makeProject(owner, "Beta", ["qa"])).environments.qa as string;
  const app = async (environmentId: string, name: string) =>
    (
      await makeService(owner, environmentId, {
        kind: "application",
        name,
        serverId: nolimit,
        settings: { servicePort: 3000 },
      })
    ).service.id as string;
  const alphaweb = await app(staging, "alphaweb");
  // Hidden: in the same environment, on the same server.
  const zuluweb = await app(staging, "zuluweb");
  const betaweb = await app(qa, "betaweb");
  const alphaZone = (
    await harness.test.db
      .insertInto("dns_zone")
      .values({
        workspace_id: workspaceId,
        name: "alpha-zone.example.net",
        admin_email: "hostmaster@alpha-zone.example.net",
        nameservers: ["ns1.alpha-zone.example.net", "ns2.alpha-zone.example.net"],
        health: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  const mia = await addMember(harness, owner, "mia@example.com", {
    capabilities: ["environments.delete", "dns.manage", "git.connect-own", "router-files.read"],
    scope: {
      serviceIds: [alphaweb],
      environmentIds: [qa],
      serverIds: [nolimit],
      dnsZoneIds: [alphaZone],
    },
  });
  const miaId = await personIdOf(harness, "mia@example.com");
  const ada = await addMember(harness, owner, "ada@example.com", { role: "admin" });
  return {
    harness,
    owner,
    mia,
    ada,
    workspaceId,
    miaId,
    nolimit,
    staging,
    qa,
    alphaweb,
    zuluweb,
    betaweb,
    alphaZone,
  };
}
