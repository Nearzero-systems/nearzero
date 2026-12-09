import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { $ } from "bun";

/**
 * The scripts' Docker templates against real Docker 28 and Docker 29 (spec 32.23b).
 *
 * The Docker CLI runs an inspect template against its typed answer first and, when a field isn't
 * there, again against the raw JSON. `{{.Id}}` therefore "works" through the fallback while a
 * typed field such as `{{.ID}}` is what Docker documents, and the two can answer differently
 * between versions. ps, ls and info templates have no fallback: an unknown field is an error.
 *
 * This suite reads every `--format` template out of install.sh, uninstall.sh and the nearzero
 * command, runs each with the Docker command it belongs to against the same objects in two
 * Docker-in-Docker engines (docker:28-dind and docker:29-dind, named nz1-e2e-templates-*, started
 * and removed here, no published ports), and checks that:
 * - every command succeeds;
 * - every inspect template is answered from the typed value, never the raw-JSON fallback;
 * - both engines print the same, once ids and times are blanked.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const SCRIPTS = ["installer/install.sh", "installer/uninstall.sh", "installer/nearzero"];
const ENGINES = [
  { version: "28", image: "docker:28-dind", name: "nz1-e2e-templates-28" },
  { version: "29", image: "docker:29-dind", name: "nz1-e2e-templates-29" },
] as const;
/** The image the fixtures run, copied in from this machine (nothing is downloaded). */
const FIXTURE_IMAGE = "alpine:3.22";
const KEEP = process.env.NZ1_E2E_KEEP === "1";

interface Use {
  file: string;
  line: number;
  /** The Docker command before the template, from `docker` on. */
  command: string;
  template: string;
}

/** Every template in a script: `--format '…'`, `--format "…"` and `-f '…'` holding `{{`. */
export function templatesIn(file: string, text: string): Use[] {
  const uses: Use[] = [];
  text.split("\n").forEach((source, index) => {
    if (/^\s*#/.test(source)) return;
    for (const match of source.matchAll(/(?:--format|\s-f)\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g)) {
      const template = match[1] ?? match[2] ?? "";
      if (!template.includes("{{")) continue;
      const before = source.slice(0, match.index);
      const start = Math.max(before.lastIndexOf("docker "), before.lastIndexOf("_compose "));
      uses.push({
        file,
        line: index + 1,
        command: before.slice(start).trim(),
        template: match[2] === undefined ? template : template.replace(/\\(.)/g, "$1"),
      });
    }
  });
  return uses;
}

/**
 * The templates built at run time, as the scripts fill them in: nz_object_labels and
 * nzc_is_ours read `.Labels`, `.Config.Labels` or `.Spec.Labels` by kind; nzu_swarm_ids asks
 * services, configs and secrets. A new dynamic template must be added here.
 */
const DYNAMIC: Record<string, { kind: string; template: string }[]> = {
  "{{range $k, $v := $field}}{{$k}}={{$v}} {{end}}": [
    { kind: "container", template: "{{range $k, $v := .Config.Labels}}{{$k}}={{$v}} {{end}}" },
    { kind: "network", template: "{{range $k, $v := .Labels}}{{$k}}={{$v}} {{end}}" },
    { kind: "volume", template: "{{range $k, $v := .Labels}}{{$k}}={{$v}} {{end}}" },
  ],
  '{{index $field "dev.nearzero.edition"}}': [
    { kind: "container", template: '{{index .Config.Labels "dev.nearzero.edition"}}' },
    { kind: "service", template: '{{index .Spec.Labels "dev.nearzero.edition"}}' },
    { kind: "network", template: '{{index .Labels "dev.nearzero.edition"}}' },
    { kind: "volume", template: '{{index .Labels "dev.nearzero.edition"}}' },
  ],
};
const SWARM_IDS = ["service", "config", "secret"];

/** What each kind of command is run against, inside the engines. */
const TARGETS: Record<string, string[]> = {
  container: ["nearzero-api", "nz1-plain"],
  network: ["nearzero_default", "nearzero-network", "docker_gwbridge"],
  volume: ["nzvol", "nearzero_stackvol"],
  service: ["nearzero_api"],
  config: ["nzcfg"],
  secret: ["nzsec"],
};
const INSPECTS = new Set(Object.keys(TARGETS));

interface Run {
  /** A label for messages: the script line and what it ran against. */
  label: string;
  /** The Docker command's words before the template, and after it. */
  argv: string[];
  after: string[];
  template: string;
  inspect: boolean;
}

/** The commands to run for one use of a template. */
function runsFor(use: Use): Run[] {
  const words = use.command
    .replace(/^.*?(docker|_compose)\s+/, "")
    .split(/\s+/)
    .filter(Boolean);
  const where = `${use.file}:${use.line}`;
  const plainRun = (argv: string[], after: string[] = []): Run => ({
    label: where,
    argv,
    after,
    template: use.template,
    inspect: false,
  });
  if (/_compose\s/.test(use.command)) {
    return [plainRun(["compose", "--project-name", "nz1tpl", "ps", "--all"])];
  }
  const [first = "", second = ""] = words;
  if (first === "info") return [plainRun(["info"])];
  if (first === "ps") return [plainRun(["ps", "-a"])];
  if (first === "node" && second === "ls") return [plainRun(["node", "ls"])];
  if (INSPECTS.has(first) && second === "ls") return [plainRun([first, "ls"])];
  const inspect = (kind: string, template: string): Run[] =>
    (TARGETS[kind] ?? []).map((target) => ({
      label: `${where} (${kind} ${target})`,
      argv: kind === "container" ? ["inspect", "--type", "container"] : [kind, "inspect"],
      after: [target],
      template,
      inspect: true,
    }));
  if (first === "inspect") return inspect("container", use.template);
  if (INSPECTS.has(first) && second === "inspect") return inspect(first, use.template);
  if ((first === '"$1"' || first === '"$kind"') && second === "inspect") {
    const dynamic = DYNAMIC[use.template];
    if (dynamic) return dynamic.flatMap(({ kind, template }) => inspect(kind, template));
    if (use.template === "{{.ID}}") return SWARM_IDS.flatMap((kind) => inspect(kind, "{{.ID}}"));
  }
  throw new Error(`${where}: no rule runs "${use.command} --format ${use.template}"`);
}

function engine(name: string) {
  return {
    async sh(command: string): Promise<{ code: number; out: string; err: string }> {
      const child = Bun.spawn(["docker", "exec", "-i", name, "sh", "-c", command], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out, err };
    },
    async docker(argv: string[]): Promise<{ code: number; out: string; err: string }> {
      const child = Bun.spawn(["docker", "exec", "-i", name, "docker", ...argv], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out, err };
    },
  };
}

async function must(name: string, command: string): Promise<string> {
  const result = await engine(name).sh(command);
  if (result.code !== 0) {
    throw new Error(
      `${name}: "${command}" failed with ${result.code}:\n${result.out}${result.err}`,
    );
  }
  return result.out;
}

/** The same objects in each engine: what the scripts look for, labelled as Nearzero labels them. */
const FIXTURES = [
  'docker swarm init --advertise-addr "$(hostname -i | cut -d" " -f1)" >/dev/null',
  "docker network create --driver overlay --attachable --label com.docker.stack.namespace=nearzero nearzero-network >/dev/null",
  "docker network create --label com.docker.compose.project=nearzero --label dev.nearzero.edition=1 nearzero_default >/dev/null",
  "docker volume create --label com.docker.compose.project=nearzero --label dev.nearzero.edition=1 --label dev.nearzero.managed=true nzvol >/dev/null",
  "docker volume create --label com.docker.stack.namespace=nearzero nearzero_stackvol >/dev/null",
  "printf 'x' | docker config create nzcfg - >/dev/null",
  "printf 'y' | docker secret create nzsec - >/dev/null",
  [
    "docker run -d --name nearzero-api",
    "--label com.docker.compose.project=nearzero",
    "--label com.docker.compose.project.working_dir=/opt/nearzero",
    "--label com.docker.compose.project.config_files=/opt/nearzero/docker-compose.yml",
    "--label dev.nearzero.edition=1 --label dev.nearzero.managed=true",
    "--label dev.nearzero.component=control --label dev.nearzero.dns-owner=runner",
    "--network nearzero_default --network nearzero-network",
    "-v nzvol:/data -v /tmp:/host-tmp",
    "--health-cmd true --health-interval 1s --health-start-period 0s",
    `${FIXTURE_IMAGE} sleep 3600 >/dev/null`,
  ].join(" "),
  `docker run --name nz1-plain ${FIXTURE_IMAGE} true >/dev/null`,
  [
    "docker service create --detach --name nearzero_api",
    "--label com.docker.stack.namespace=nearzero --label dev.nearzero.edition=1",
    "--label dev.nearzero.migration.replicas=1 --label dev.nearzero.migration.ports=80:8080",
    "--network nearzero-network",
    "--mount type=volume,source=nearzero_stackvol,target=/data",
    "--config nzcfg --secret nzsec",
    `${FIXTURE_IMAGE} sleep 3600 >/dev/null`,
  ].join(" "),
  "mkdir -p /nz1tpl && printf 'services:\\n  web:\\n    image: alpine:3.22\\n    command: sleep 3600\\n' > /nz1tpl/compose.yml",
  "docker compose --project-name nz1tpl --file /nz1tpl/compose.yml up --detach --quiet-pull >/dev/null 2>&1",
];

/**
 * Blanks what differs between any two runs (ids, times, addresses) and sorts the lines. Docker
 * lists a container's networks (`{{.Networks}}`) in no fixed order, even on one engine, so a
 * field that is a comma-separated list of names is compared as a set.
 */
function normal(text: string): string {
  return text
    .replace(/\b[0-9a-f]{64}\b/g, "<id>")
    .replace(/\b[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b[a-z0-9]{25}\b/g, "<id>")
    .replace(
      /\b(Less than a second|About a minute|About an hour|\d+ (seconds?|minutes?|hours?))\b/g,
      "<time>",
    )
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/[ \t]+$/gm, "")
    .replace(/ {2,}/g, " ")
    .split("\n")
    .map((line) =>
      line
        .split("|")
        .map((field) =>
          /^[\w.-]+(,[\w.-]+)+$/.test(field) ? field.split(",").sort().join(",") : field,
        )
        .join("|"),
    )
    .sort()
    .join("\n");
}

async function removeEngines(): Promise<void> {
  for (const { name } of ENGINES) await $`docker rm --force --volumes ${name}`.quiet().nothrow();
}

let runs: Run[] = [];
const results = new Map<string, Map<string, { code: number; out: string; type: string }>>();

beforeAll(async () => {
  const uses: Use[] = [];
  for (const file of SCRIPTS)
    uses.push(...templatesIn(file, await Bun.file(join(ROOT, file)).text()));
  runs = uses.flatMap(runsFor);
  await removeEngines();
  for (const { name, image } of ENGINES) {
    await $`docker run -d --privileged --pull missing --name ${name} --label nz1-e2e=true -e DOCKER_TLS_CERTDIR= ${image}`.quiet();
  }
  for (const { name } of ENGINES) {
    const deadline = Date.now() + 90_000;
    while ((await engine(name).sh("docker info >/dev/null 2>&1")).code !== 0) {
      if (Date.now() > deadline) throw new Error(`${name}'s Docker Engine didn't start`);
      await Bun.sleep(1000);
    }
    // The machine running the suite may not have it yet, as on CI.
    if ((await $`docker image inspect ${FIXTURE_IMAGE}`.quiet().nothrow()).exitCode !== 0)
      await $`docker pull -q ${FIXTURE_IMAGE}`.quiet();
    await $`docker save ${FIXTURE_IMAGE} | docker exec -i ${name} docker load`.quiet();
    for (const command of FIXTURES) await must(name, command);
    // Running, healthy, and the service's task up, before anything is read.
    const until = Date.now() + 120_000;
    for (;;) {
      const health = await engine(name).docker([
        "inspect",
        "--format",
        "{{.State.Health.Status}}",
        "nearzero-api",
      ]);
      const tasks = await engine(name).docker([
        "service",
        "ps",
        "--format",
        "{{.CurrentState}}",
        "nearzero_api",
      ]);
      if (health.out.trim() === "healthy" && tasks.out.startsWith("Running")) break;
      if (Date.now() > until)
        throw new Error(`${name}'s fixtures never settled: ${health.out} ${tasks.out}`);
      await Bun.sleep(500);
    }
  }
  for (const { version, name } of ENGINES) {
    const byRun = new Map<string, { code: number; out: string; type: string }>();
    for (const run of runs) {
      const key = `${run.label} ${run.template}`;
      const answer = await engine(name).docker([
        ...run.argv,
        "--format",
        run.template,
        ...run.after,
      ]);
      let type = "";
      if (run.inspect) {
        const typed = await engine(name).docker([
          ...run.argv,
          "--format",
          `{{printf "%T" .}}|${run.template}`,
          ...run.after,
        ]);
        type = typed.out.split("|")[0] ?? "";
      }
      byRun.set(key, { code: answer.code, out: answer.out + answer.err, type });
    }
    results.set(version, byRun);
  }
}, 900_000);

afterAll(async () => {
  if (!KEEP) await removeEngines();
});

describe("the scripts' Docker templates on Docker 28 and 29 (spec 32.23b)", () => {
  test("every template is found and has a command to run it with", () => {
    expect(runs.length).toBeGreaterThan(60);
    for (const file of SCRIPTS) expect(runs.some((run) => run.label.startsWith(file))).toBe(true);
  });

  test("the engines are Docker 28 and Docker 29", async () => {
    for (const { version, name } of ENGINES) {
      const server = await engine(name).docker(["version", "--format", "{{.Server.Version}}"]);
      expect(server.out.trim()).toStartWith(`${version}.`);
    }
  });

  test("each runs without an error on both", () => {
    const failed: string[] = [];
    for (const [version, byRun] of results) {
      for (const [key, { code, out }] of byRun) {
        if (code !== 0) failed.push(`Docker ${version}: ${key}: ${out.trim()}`);
      }
    }
    expect(failed).toEqual([]);
  });

  test("every inspect template reads Docker's typed answer, never the raw-JSON fallback", () => {
    const fallback: string[] = [];
    for (const [version, byRun] of results) {
      for (const [key, { type }] of byRun) {
        if (type.startsWith("map[")) fallback.push(`Docker ${version}: ${key}: ${type}`);
      }
    }
    expect(fallback).toEqual([]);
  });

  test("the check catches the fallback: {{.Id}} is answered from the raw JSON", async () => {
    for (const { name } of ENGINES) {
      const typed = await engine(name).docker([
        "inspect",
        "--format",
        '{{printf "%T" .}}|{{.Id}}',
        "nearzero-api",
      ]);
      expect(typed.out).toStartWith("map[");
    }
  });

  test("Docker 28 and Docker 29 print the same", () => {
    const old = results.get("28");
    const current = results.get("29");
    const differ: string[] = [];
    for (const [key, answer] of old ?? []) {
      const other = current?.get(key);
      if (normal(answer.out) !== normal(other?.out ?? "")) {
        differ.push(
          `${key}\n  28: ${JSON.stringify(answer.out)}\n  29: ${JSON.stringify(other?.out)}`,
        );
      }
    }
    expect(differ).toEqual([]);
  });
});
