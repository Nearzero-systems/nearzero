import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { VERSION } from "../../packages/shared/src/version.ts";
import { releaseOf } from "./version.ts";

/** The release workflow's version step (spec 32.17): pre-releases never become Latest. */

describe("what a release tag publishes", () => {
  test("a version with a pre-release part is a GitHub pre-release, never marked Latest", () => {
    for (const version of ["1.1.0-dev", "1.2.0-rc.1", "2.0.0-beta.2", "1.1.0-dev+sha.5114f85"]) {
      expect(releaseOf(`v${version}`, version)).toEqual({
        version,
        prerelease: true,
        flags: ["--prerelease", "--latest=false"],
      });
    }
  });

  test("a plain version is a normal release", () => {
    for (const version of ["1.1.0", "1.0.0", "10.20.30", "1.1.0+build.5"]) {
      expect(releaseOf(`v${version}`, version)).toEqual({ version, prerelease: false, flags: [] });
    }
  });

  test("a tag that isn't a version is refused", () => {
    for (const tag of [
      "1.1.0",
      "v1.1",
      "v1.1.0.1",
      "v01.1.0",
      "v1.1.0-",
      "v1.1.0-01",
      "v1.1.0-dev..1",
      "v1.1.0+",
      "refs/tags/v1.1.0",
    ]) {
      expect(() => releaseOf(tag, tag.replace(/^v/, ""))).toThrow(
        /doesn't name a version|isn't a version/,
      );
    }
  });

  test("the tag must match the product's VERSION", () => {
    expect(() => releaseOf("v1.1.0", "1.1.0-dev")).toThrow(
      'The tag v1.1.0 doesn\'t match VERSION "1.1.0-dev" in packages/shared/src/version.ts.',
    );
    expect(releaseOf(`v${VERSION}`).version).toBe(VERSION);
  });

  test("the script prints the step's outputs, and fails with a message on a wrong tag", async () => {
    const script = join(import.meta.dir, "version.ts");
    const ok = Bun.spawnSync(["bun", script, `v${VERSION}`], { env: { PATH: process.env.PATH } });
    expect(ok.exitCode).toBe(0);
    const prerelease = VERSION.includes("-");
    expect(ok.stdout.toString()).toBe(
      `version=${VERSION}\nprerelease=${prerelease}\nrelease-flags=${prerelease ? "--prerelease --latest=false" : ""}\n`,
    );

    const wrong = Bun.spawnSync(["bun", script, "v0.0.1"], {
      env: { PATH: process.env.PATH, GITHUB_ACTIONS: "true" },
    });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stdout.toString()).toBe("");
    expect(wrong.stderr.toString()).toStartWith("::error::The tag v0.0.1 doesn't match VERSION");
  });
});
