import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { FakeRunner } from "./support/fake-runner.ts";
import { HIDDEN, type HiddenBeside, hiddenBeside } from "./support/hidden-beside.ts";

/**
 * Spec 32.23a: a server's router folder holds a route file for every service on it, with its
 * hostnames and container. Someone who may read the server's router files but not manage the
 * server sees only the route files of services they may see, and the server's own files. Mia
 * reads Nolimit's; zuluweb, on Nolimit, wasn't given to her.
 */

setDefaultTimeout(120_000);

let w: HiddenBeside;

beforeAll(async () => {
  w = await hiddenBeside();
}, 180_000);

afterAll(async () => {
  w?.harness.services.runners.stop();
  await w?.harness.drop();
}, 60_000);

/** A route file as the runner writes it for a service's hostname. */
function route(serviceId: string, host: string) {
  const container = `${host.split(".")[0]}-x1`;
  return {
    name: `route-s-${serviceId}-0a1b2c3d.yml`,
    contents: `http:\n  routers:\n    "s-${serviceId}":\n      rule: "Host(\`${host}\`)"\n      service: "nz-s-${serviceId}"\n  services:\n    "nz-s-${serviceId}":\n      loadBalancer:\n        servers:\n          - url: "http://${container}:3000"\n`,
  };
}

describe("a server's router files show a member without manage only what they may see (32.23a)", () => {
  test("Mia sees alphaweb's route and the server's own files; the owner and Ada see every file", async () => {
    const runner = await FakeRunner.connect(
      w.harness.test.db,
      w.harness.services.runners,
      w.nolimit,
    );
    const files = [
      { name: "custom.yml", contents: "http: {}\n" },
      { name: "nearzero-certificates.yml", contents: "tls:\n  certificates: []\n" },
      { name: "nearzero-middlewares.yml", contents: "http:\n  middlewares: {}\n" },
      route(w.alphaweb, "alphaweb.example.com"),
      route(w.zuluweb, "zuluweb.example.com"),
      // A route of a service deleted since: only the server's managers see it.
      route("6f0e2c1a-7b9d-4e3f-8a5c-1d2e3f4a5b6c", "gone.example.com"),
    ];
    runner.extraHandlers.set("router.files", async () => ({ files, mainSettings: null }));
    try {
      const seen = await w.mia.get(`/servers/${w.nolimit}/router-files`);
      expect(seen.status).toBe(200);
      expect(seen.body.canEdit).toBe(false);
      expect(seen.body.files.map((file: { name: string }) => file.name)).toEqual([
        "custom.yml",
        "nearzero-certificates.yml",
        "nearzero-middlewares.yml",
        `route-s-${w.alphaweb}-0a1b2c3d.yml`,
      ]);
      expect(JSON.stringify(seen.body)).not.toMatch(HIDDEN);
      expect(JSON.stringify(seen.body)).not.toContain(w.zuluweb);
      expect(JSON.stringify(seen.body)).not.toContain("gone");
      for (const reader of [w.owner, w.ada]) {
        const all = await reader.get(`/servers/${w.nolimit}/router-files`);
        expect(all.status).toBe(200);
        expect(all.body.files.map((file: { name: string }) => file.name)).toEqual(
          files.map((file) => file.name),
        );
      }
    } finally {
      runner.disconnect();
    }
  });
});
