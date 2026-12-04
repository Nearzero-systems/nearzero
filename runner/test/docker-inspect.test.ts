import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  configLabels,
  DockerAnswerError,
  exposedPorts,
  type InspectAnswer,
  inspectWithCli,
  labelsIn,
  readInspectAnswer,
} from "../src/docker/inspect.ts";

/**
 * Reading `docker … inspect` answers (spec 32.22). The image answers are real ones, from Docker
 * 29.10.1 with the containerd image store and Docker 28.5.2 with overlay2: Docker 29 leaves an
 * image's empty Labels and ExposedPorts out of Config, Docker 28 gives Labels as null.
 */

const FIXTURES = join(import.meta.dir, "fixtures", "docker-inspect");

async function fixture(name: string): Promise<string> {
  return readFile(join(FIXTURES, `${name}.json`), "utf8");
}

const found = (stdout: string): InspectAnswer => ({ exitCode: 0, stdout, stderr: "" });

describe("an image's answer, as Docker 28 and Docker 29 give it", () => {
  for (const version of ["29", "28"]) {
    test(`Docker ${version}: an image without labels or ports has none`, async () => {
      const image = readInspectAnswer(
        "image",
        "nz1-nolabels:t",
        found(await fixture(`docker${version}-image-unlabelled`)),
      );
      expect(image).not.toBeNull();
      expect(image?.Id).toStartWith("sha256:");
      expect(configLabels(image ?? {})).toEqual({});
      expect(exposedPorts(image ?? {})).toEqual([]);
    });

    test(`Docker ${version}: an image's labels and ports are read`, async () => {
      const image = readInspectAnswer(
        "image",
        "nz1-labels:t",
        found(await fixture(`docker${version}-image-labelled`)),
      );
      expect(configLabels(image ?? {})).toEqual({ a: "b" });
      expect(exposedPorts(image ?? {})).toEqual(["8080/tcp"]);
    });
  }

  test("Config itself left out, null, or empty: still none", () => {
    for (const config of [undefined, null, {}, { Labels: {} }, { Labels: null }]) {
      const image = readInspectAnswer(
        "image",
        "x:1",
        found(
          JSON.stringify([{ Id: "sha256:1", ...(config === undefined ? {} : { Config: config }) }]),
        ),
      );
      expect(configLabels(image ?? {})).toEqual({});
      expect(exposedPorts(image ?? {})).toEqual([]);
    }
  });

  test("volumes and networks: Labels left out, null or empty is none", () => {
    for (const labels of [undefined, null, {}]) {
      const volume = readInspectAnswer(
        "volume",
        "v",
        found(JSON.stringify([{ Name: "v", ...(labels === undefined ? {} : { Labels: labels }) }])),
      );
      expect(labelsIn(volume)).toEqual({});
    }
    const network = readInspectAnswer(
      "network",
      "n",
      found(JSON.stringify([{ Name: "n", Labels: { "dev.nearzero.edition": "1" } }])),
    );
    expect(labelsIn(network)).toEqual({ "dev.nearzero.edition": "1" });
  });
});

describe("only Docker saying so means an object is missing", () => {
  const missing: [Parameters<typeof readInspectAnswer>[0], string][] = [
    // Docker 29.
    ["image", "Error response from daemon: No such image: nz1-x:y"],
    ["container", "Error response from daemon: No such container: nz1-x"],
    ["volume", "Error response from daemon: get nz1-x: no such volume"],
    ["network", "Error response from daemon: network nz1-x not found"],
    // Docker 28.
    ["volume", "Error response from daemon: volume nz1-x not found"],
    ["container", "Error: No such object: nz1-x"],
  ];
  for (const [kind, stderr] of missing) {
    test(`${kind}: "${stderr}"`, () => {
      expect(readInspectAnswer(kind, "nz1-x", { exitCode: 1, stdout: "[]\n", stderr })).toBeNull();
      expect(readInspectAnswer(kind, "nz1-x", { exitCode: 1, stdout: "", stderr })).toBeNull();
    });
  }

  test("Docker 29's template failure on an image without labels is not 'missing' (the owner's bug)", () => {
    const answer: InspectAnswer = {
      exitCode: 1,
      stdout: "\n",
      stderr:
        'template parsing error: template: :1:29: executing "" at <.Config.Labels>: map has no entry for key "Labels"\n',
    };
    let error: unknown;
    try {
      readInspectAnswer("image", "nearzero/web:abc", answer);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DockerAnswerError);
    const message = (error as Error).message;
    expect(message).toContain("Docker's answer about the image nearzero/web:abc couldn't be read");
    expect(message).toContain('map has no entry for key "Labels"');
    expect(message).not.toContain("didn't leave");
  });

  test("anything else that can't be read is an error that quotes Docker", () => {
    const unreadable: InspectAnswer[] = [
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      },
      { exitCode: 0, stdout: "[]", stderr: "" },
      { exitCode: 0, stdout: "not json", stderr: "" },
      { exitCode: 0, stdout: "[null]", stderr: "" },
      { exitCode: 0, stdout: '{"Id":"sha256:1"}', stderr: "" },
      // "No such" on standard error, yet an object on standard output: not a plain "missing".
      {
        exitCode: 1,
        stdout: '[{"Id":"sha256:1"}]',
        stderr: "Error response from daemon: No such image: x",
      },
      { exitCode: null, stdout: "", stderr: "" },
    ];
    for (const answer of unreadable) {
      expect(() => readInspectAnswer("image", "x:1", answer)).toThrow(DockerAnswerError);
    }
    expect(() => readInspectAnswer("image", "x:1", unreadable[0] as InspectAnswer)).toThrow(
      "couldn't be read (exit code 1): \"Cannot connect to the Docker daemon",
    );
  });

  test("a long answer is quoted from its end, on one line", () => {
    const stderr = `${"x".repeat(1000)}\nthe reason`;
    expect(() => readInspectAnswer("image", "x:1", { exitCode: 2, stdout: "", stderr })).toThrow(
      /"…x+ the reason"/,
    );
  });
});

describe("the Docker CLI is asked for JSON and only its standard output is read", () => {
  let root: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "nz-docker-inspect-"));
    // Prints a warning on standard error before the answer, as Docker does for some settings.
    await writeFile(
      join(root, "docker"),
      `#!/bin/sh
echo "$*" >> "${join(root, "calls")}"
case "$3" in
  nz1-there) echo "WARNING: something to know" >&2; cat "${join(FIXTURES, "docker29-image-unlabelled.json")}" ;;
  nz1-gone) echo "[]"; echo "Error response from daemon: No such image: nz1-gone" >&2; exit 1 ;;
  *) echo 'template parsing error: map has no entry for key "Labels"' >&2; exit 1 ;;
esac
`,
    );
    await chmod(join(root, "docker"), 0o755);
    env = { PATH: `${root}:${dirname(process.execPath)}:/usr/bin:/bin` };
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("found, missing and unreadable", async () => {
    const signal = new AbortController().signal;
    const image = await inspectWithCli({ env, signal }, "image", "nz1-there");
    expect(configLabels(image ?? {})).toEqual({});
    expect(await inspectWithCli({ env, signal }, "image", "nz1-gone")).toBeNull();
    await expect(inspectWithCli({ env, signal }, "image", "nz1-odd")).rejects.toThrow(
      "Docker's answer about the image nz1-odd couldn't be read (exit code 1)",
    );
    // The JSON answer, never a template.
    const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
    expect(calls).toEqual([
      "image inspect nz1-there",
      "image inspect nz1-gone",
      "image inspect nz1-odd",
    ]);
  });
});
