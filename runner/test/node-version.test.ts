import { describe, expect, test } from "bun:test";
import { nodeRetryFor, nodeVersionFailure } from "../src/builds/node-version.ts";

/**
 * Which build failures are about the Node.js version (spec 32.15, 30b R2-08): exactly the
 * package managers' and Next.js's own refusals, as BuildKit prints them, and nothing else.
 */

/** A step's output as `docker buildx build --progress=plain` shows it. */
const step = (...lines: string[]) =>
  [
    "#11 [stage-0  7/11] RUN --mount=type=cache,id=s/x,target=/root/.npm npm ci",
    ...lines.map((line, index) => `#11 ${(1.2 + index / 10).toFixed(3)} ${line}`),
    '#11 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    "------",
    'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
  ].join("\n");

const NPM_ENGINE = step(
  "npm error code EBADENGINE",
  "npm error engine Unsupported engine",
  "npm error engine Not compatible with your version of node/npm: vite@7.1.0",
  "npm error notsup Not compatible with your version of node/npm: vite@7.1.0",
  'npm error notsup Required: {"node":"^20.19.0 || >=22.12.0"}',
  'npm error notsup Actual:   {"npm":"10.8.2","node":"v18.20.4"}',
);

describe("what counts as failing on its Node.js version", () => {
  test("npm with engine-strict, old and new spelling", () => {
    expect(nodeVersionFailure(NPM_ENGINE)).toEqual({
      tool: "npm",
      found: "18.20.4",
      wanted: "^20.19.0 || >=22.12.0",
    });
    const old = step(
      "npm ERR! code EBADENGINE",
      'npm ERR! notsup Required: {"node":">=20"}',
      'npm ERR! notsup Actual:   {"npm":"9.8.1","node":"v18.18.0"}',
    );
    expect(nodeVersionFailure(old)).toEqual({ tool: "npm", found: "18.18.0", wanted: ">=20" });
  });

  test("Yarn 1, Yarn 2 and later, pnpm and Next.js", () => {
    expect(
      nodeVersionFailure(
        step(
          'error vite@7.1.0: The engine "node" is incompatible with this module. Expected version "^20.19.0 || >=22.12.0". Got "18.20.4"',
          "error Found incompatible module.",
        ),
      ),
    ).toEqual({ tool: "Yarn", found: "18.20.4", wanted: "^20.19.0 || >=22.12.0" });
    expect(
      nodeVersionFailure(
        step(
          "Usage Error: This tool requires a Node version compatible with >=18.12.0 (got 16.20.2). Upgrade Node, or set `YARN_IGNORE_NODE=1` in your environment.",
        ),
      ),
    ).toEqual({ tool: "Yarn", found: "16.20.2", wanted: ">=18.12.0" });
    expect(
      nodeVersionFailure(
        step(
          " ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)",
          "",
          'Your Node version is incompatible with "next@16.0.0".',
          "",
          "Expected version: >=20.9.0",
          "Got: v18.20.4",
        ),
      ),
    ).toEqual({ tool: "pnpm", found: "18.20.4", wanted: ">=20.9.0" });
    expect(
      nodeVersionFailure(
        step(
          "ERROR: This version of pnpm requires at least Node.js v18.12",
          "The current version of Node.js is v16.20.2",
        ),
      ),
    ).toEqual({ tool: "pnpm", found: "16.20.2", wanted: ">=18.12" });
    expect(
      nodeVersionFailure(
        step(
          'You are using Node.js 18.17.0. For Next.js, Node.js version "^18.18.0 || ^19.8.0 || >= 20.0.0" is required.',
        ),
      ),
    ).toEqual({ tool: "Next.js", found: "18.17.0", wanted: "^18.18.0 || ^19.8.0 || >= 20.0.0" });
    expect(
      nodeVersionFailure(
        step(
          "You are using Node.js 16.13.0. For Next.js, Node.js version >= v16.14.0 is required.",
        ),
      ),
    ).toEqual({ tool: "Next.js", found: "16.13.0", wanted: ">= 16.14.0" });
  });

  test("other failures never count, warnings included", () => {
    for (const output of [
      // npm's warning when engine-strict is off: the build failed for another reason.
      step(
        "npm warn EBADENGINE Unsupported engine {",
        "npm warn EBADENGINE   package: 'vite@7.1.0',",
        "npm warn EBADENGINE   required: { node: '^20.19.0 || >=22.12.0' },",
        "npm warn EBADENGINE   current: { node: 'v18.20.4', npm: '10.8.2' }",
        "npm warn EBADENGINE }",
        "src/app.ts(3,1): error TS2304: Cannot find name 'x'.",
      ),
      // An npm version requirement, not Node.js's.
      step(
        "npm error code EBADENGINE",
        'npm error notsup Required: {"npm":">=11"}',
        'npm error notsup Actual:   {"npm":"10.8.2","node":"v22.11.0"}',
      ),
      // pnpm refusing its own version, not Node.js's.
      step(
        " ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)",
        'Your pnpm version is incompatible with "/app".',
        "Expected version: >=10",
        "Got: 9.15.0",
      ),
      // Yarn's message without its failure line (it was told to ignore engines).
      step(
        'warning vite@7.1.0: The engine "node" is incompatible with this module. Expected version ">=20". Got "18.20.4"',
        "error Command failed with exit code 2.",
      ),
      step("SyntaxError: Unexpected token '??='"),
      step("Error: Cannot find module 'express'"),
      step("npm error code ERESOLVE", "npm error ERESOLVE unable to resolve dependency tree"),
      step("npm error code ETIMEDOUT"),
      step("You are using Node.js 18.20.4. Vite requires Node.js version 20.19+ or 22.12+."),
    ]) {
      expect(nodeVersionFailure(output)).toBeNull();
    }
  });
});

describe("the retry's Node.js version", () => {
  test("the next supported major up that meets what was asked for", () => {
    expect(nodeRetryFor("nixpacks", NPM_ENGINE, {})).toMatchObject({
      kind: "retry",
      variable: "NIXPACKS_NODE_VERSION",
      major: 20,
    });
    expect(nodeRetryFor("railpack", NPM_ENGINE, {})).toMatchObject({
      kind: "retry",
      variable: "RAILPACK_NODE_VERSION",
      major: 20,
    });
    // ">=22" from 18 skips 20, which wouldn't do.
    const wants22 = step(
      "npm error code EBADENGINE",
      'npm error notsup Required: {"node":">=22"}',
      'npm error notsup Actual:   {"npm":"10.8.2","node":"v18.20.4"}',
    );
    expect(nodeRetryFor("nixpacks", wants22, {})).toMatchObject({ kind: "retry", major: 22 });
    // Nothing newer would do: no retry.
    const wants26 = step(
      "npm error code EBADENGINE",
      'npm error notsup Required: {"node":">=26"}',
      'npm error notsup Actual:   {"npm":"10.8.2","node":"v22.11.0"}',
    );
    expect(nodeRetryFor("nixpacks", wants26, {})).toMatchObject({ kind: "none" });
    expect(nodeRetryFor("railpack", wants26, {})).toMatchObject({ kind: "none" });
  });

  test("a version the person set stands, and other builders are never retried", () => {
    expect(nodeRetryFor("nixpacks", NPM_ENGINE, { NIXPACKS_NODE_VERSION: "18" })).toMatchObject({
      kind: "theirs",
      variable: "NIXPACKS_NODE_VERSION",
    });
    for (const builder of ["dockerfile", "heroku", "paketo", "static"]) {
      expect(nodeRetryFor(builder, NPM_ENGINE, {})).toBeNull();
    }
    expect(nodeRetryFor("nixpacks", step("Error: Cannot find module 'express'"), {})).toBeNull();
  });
});
