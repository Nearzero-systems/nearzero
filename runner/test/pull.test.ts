import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { commandParamsSchemas } from "@nearzero/shared";
import { retryTiming } from "../src/builds/transient.ts";
import { type CommandContext, handlerFor } from "../src/commands.ts";
import { DockerError, imageRepository, repoDigestFor } from "../src/docker/client.ts";

/**
 * Pulling an image for a deploy (spec 6.5, 30b R2-01, R2-08, 33.2a): a registry that answers 503
 * for a moment is tried again with a line in the log, a real refusal fails at once, and the ports
 * the image declares and the repository digest pulled come back.
 */

beforeAll(() => {
  retryTiming.scale = 0;
});

afterAll(() => {
  retryTiming.scale = 1;
});

const NGINX_DIGEST = `nginx@sha256:${"1a2b3c4d".repeat(8)}`;

function context(
  pull: () => Promise<void>,
  exposed: string[] = [],
  repoDigests: () => Promise<string[]> = async () => [NGINX_DIGEST],
) {
  const lines: string[] = [];
  let pulls = 0;
  const docker = {
    pullImage: async () => {
      pulls++;
      await pull();
    },
    imageExists: async () => true,
    imageExposedPorts: async () => exposed,
    imageRepoDigests: repoDigests,
    removeImage: async () => {},
  };
  const ctx = {
    docker,
    signal: new AbortController().signal,
    stream: { text: (text: string) => lines.push(text) },
  } as unknown as CommandContext;
  return { ctx, lines, pulls: () => pulls };
}

const params = () => commandParamsSchemas["image.pull"].parse({ image: "nginx:alpine" });

describe("image pulls (R2-08, R2-01)", () => {
  test("a 503 once, then the pull works: the deploy goes on and the log notes the retry", async () => {
    let failures = 1;
    const { ctx, lines, pulls } = context(async () => {
      if (failures-- > 0) {
        throw new DockerError(
          500,
          'Get "https://registry-1.docker.io/v2/": received unexpected HTTP status: 503 Service Unavailable',
        );
      }
    }, ["80/tcp"]);
    const result = await handlerFor("image.pull")(params(), ctx);
    expect(result).toEqual({
      image: "nginx:alpine",
      exposedPorts: ["80/tcp"],
      digest: NGINX_DIGEST,
    });
    expect(pulls()).toBe(2);
    expect(lines.join("")).toContain(
      "It looks like a passing network or registry problem; trying again in 2 seconds (attempt 2 of 3).",
    );
  });

  test("an image that doesn't exist fails at once", async () => {
    const { ctx, pulls } = context(async () => {
      throw new DockerError(404, "pull access denied for acme/missing, repository does not exist");
    });
    await expect(handlerFor("image.pull")(params(), ctx)).rejects.toThrow("pull access denied");
    expect(pulls()).toBe(1);
  });

  test("a registry that keeps failing gives up after three tries", async () => {
    const { ctx, pulls } = context(async () => {
      throw new DockerError(500, "toomanyrequests: Too Many Requests");
    });
    await expect(handlerFor("image.pull")(params(), ctx)).rejects.toThrow("Too Many Requests");
    expect(pulls()).toBe(3);
  });
});

describe("the digest pulled (33.2a)", () => {
  test("is the image's RepoDigest for the repository it was pulled from", async () => {
    const other = `ghcr.io/acme/nginx@sha256:${"9".repeat(64)}`;
    const { ctx } = context(
      async () => {},
      [],
      async () => [other, NGINX_DIGEST],
    );
    const result = (await handlerFor("image.pull")(params(), ctx)) as { digest: string | null };
    expect(result.digest).toBe(NGINX_DIGEST);
  });

  test("is null when the image has none for it, or Docker can't say", async () => {
    const none = context(
      async () => {},
      [],
      async () => [`ghcr.io/acme/nginx@sha256:${"9".repeat(64)}`],
    );
    expect(
      ((await handlerFor("image.pull")(params(), none.ctx)) as { digest: string | null }).digest,
    ).toBeNull();
    const failing = context(
      async () => {},
      [],
      async () => {
        throw new DockerError(500, "inspect failed");
      },
    );
    expect(
      ((await handlerFor("image.pull")(params(), failing.ctx)) as { digest: string | null }).digest,
    ).toBeNull();
  });

  test("repositories are compared as Docker reads them", () => {
    expect(imageRepository("nginx")).toBe("docker.io/library/nginx");
    expect(imageRepository("nginx:alpine")).toBe("docker.io/library/nginx");
    expect(imageRepository(NGINX_DIGEST)).toBe("docker.io/library/nginx");
    expect(imageRepository("index.docker.io/acme/web:1")).toBe("docker.io/acme/web");
    expect(imageRepository("registry.example.com:5000/Team/App:2")).toBe(
      "registry.example.com:5000/team/app",
    );
    expect(imageRepository("localhost/app@sha256:abc")).toBe("localhost/app");
    const hub = `acme/web@sha256:${"a".repeat(64)}`;
    expect(repoDigestFor("docker.io/acme/web:latest", [hub])).toBe(hub);
    expect(repoDigestFor("acme/web:1", ["acme/web:1"])).toBeNull();
    expect(repoDigestFor("acme/web:1", [])).toBeNull();
  });
});
