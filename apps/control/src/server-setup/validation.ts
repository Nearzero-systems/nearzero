import {
  formatBytes,
  missingVerdict,
  reportedAsVerdict,
  type ServerReadiness,
  VALIDATION_VERDICTS,
  type ValidationCheckView,
  type ValidationView,
} from "@nearzero/shared";
import { TOOL_RELEASES } from "../../../../runner/tools/pins.ts";
import type { ControlServices } from "../services.ts";
import { keyValues } from "./parse.ts";
import { remoteCommand, validationScript } from "./scripts.ts";
import type { SshSession } from "./ssh.ts";

/**
 * Setup validation (spec 09 9.4): each check as ready, not ready or a version, the mandatory ones
 * deciding the verdict. It reads the server over SSH (read-only) and asks the runner's link
 * whether the runner is connected (spec 25 D1). The newest result is kept for the details.
 */

export interface ValidationInputs {
  serverId: string;
  user: string;
  session: SshSession;
  sudo: boolean;
  readiness: ServerReadiness | null;
}

function check(
  id: string,
  label: string,
  mandatory: boolean,
  state: ValidationCheckView["state"],
  value: string | null,
): ValidationCheckView {
  return { id, label, mandatory, state, value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Docker's words, on one line and at most 200 characters, for quoting. */
function quote(text: string): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** Docker saying the object doesn't exist: the only answer that means "no such object" (32.22). */
const NO_SUCH = /no such (container|network|object)|\bnot found\b/i;

type Inspected =
  | { state: "found"; object: Record<string, unknown> }
  | { state: "absent" }
  | { state: "unreadable"; problem: string };

/**
 * One object from a `docker … inspect` answer, read whole from standard output (spec 32.22),
 * with the last line Docker wrote to standard error beside it (`said`). An empty answer (Docker
 * didn't answer: not installed, its daemon down, no permission) and one that can't be read are
 * "Couldn't check", quoting Docker (32.23c). `[]` is absent only when Docker says there's no such
 * object; Docker answers `[]` when it couldn't ask its daemon too.
 */
export function inspected(answer: string, said = ""): Inspected {
  if (answer.trim() === "") {
    return {
      state: "unreadable",
      problem: said.trim() ? `Docker said: "${quote(said)}"` : "Docker gave no answer",
    };
  }
  let list: unknown;
  try {
    list = JSON.parse(answer);
  } catch {
    list = null;
  }
  const first = Array.isArray(list) ? list[0] : null;
  if (!Array.isArray(list) || (list.length > 0 && !isRecord(first))) {
    return { state: "unreadable", problem: `Docker's answer couldn't be read: "${quote(answer)}"` };
  }
  if (isRecord(first)) return { state: "found", object: first };
  if (said.trim() && !NO_SUCH.test(said)) {
    return { state: "unreadable", problem: `Docker said: "${quote(said)}"` };
  }
  return { state: "absent" };
}

/**
 * The router container from `docker container inspect`'s JSON answer (spec 32.22): a field
 * Docker leaves out (Docker 29) or gives as null (Docker 28) is none. A container Docker says it
 * doesn't have isn't running; see {@link inspected} for answers that can't be read.
 */
export function routerFrom(
  answer: string,
  said = "",
):
  | { state: "running" | "stopped"; image: string | null }
  | { state: "unreadable"; problem: string } {
  const found = inspected(answer, said);
  if (found.state === "unreadable") return found;
  if (found.state === "absent") return { state: "stopped", image: null };
  const router = found.object;
  const state = isRecord(router.State) ? router.State : null;
  const config = isRecord(router.Config) ? router.Config : null;
  const image = typeof config?.Image === "string" && config.Image !== "" ? config.Image : null;
  return { state: state?.Running === true ? "running" : "stopped", image };
}

/**
 * The private network from `docker network inspect`'s JSON answer (32.23c): its name when Docker
 * has it, missing when Docker says it doesn't; see {@link inspected} for the rest.
 */
export function networkFrom(
  answer: string,
  said = "",
):
  | { state: "present"; name: string | null }
  | { state: "missing" }
  | {
      state: "unreadable";
      problem: string;
    } {
  const found = inspected(answer, said);
  if (found.state === "unreadable") return found;
  if (found.state === "absent") return { state: "missing" };
  const name = found.object.Name;
  return { state: "present", name: typeof name === "string" && name !== "" ? name : null };
}

/** Builds the checks from the validation script's answer and the runner's link. */
export function checksFrom(
  output: string,
  input: {
    user: string;
    sudoWorks: boolean;
    runner: { online: boolean; version: string | null };
    metricsRecently: boolean;
  },
): ValidationCheckView[] {
  const values = keyValues(output);
  const get = (key: string) => values.get(key) ?? "";
  const checks: ValidationCheckView[] = [];

  const docker = get("docker_version");
  const compose = get("compose_version");
  const buildx = get("buildx_version");
  if (!docker) checks.push(check("docker", "Docker", true, "not_ready", "Docker isn't answering"));
  else if (!compose || !buildx) {
    checks.push(
      check(
        "docker",
        "Docker",
        true,
        "not_ready",
        `${docker}, without the ${!compose ? "Compose" : "buildx"} plugin`,
      ),
    );
  } else {
    checks.push(
      check(
        "docker",
        "Docker",
        true,
        "version",
        `${docker} (Compose ${compose.replace(/^v/, "")}, buildx ${buildx.replace(/^v/, "")})`,
      ),
    );
  }

  const missingFolders = get("folders_missing").trim();
  checks.push(
    missingFolders
      ? check(
          "folders",
          "Nearzero's folders",
          true,
          "not_ready",
          `Missing: ${missingFolders.split(/\s+/).join(", ")}`,
        )
      : check("folders", "Nearzero's folders", true, "ready", null),
  );

  const tools: string[] = [];
  const missingTools: string[] = [];
  for (const release of TOOL_RELEASES) {
    const key = `tool_${release.tool}_${release.version.replace(/\W/g, "_")}`;
    if (get(key)) tools.push(`${release.tool} ${release.version}`);
    else missingTools.push(`${release.tool} ${release.version}`);
  }
  checks.push(
    missingTools.length > 0
      ? check("builders", "Builders", true, "not_ready", `Missing: ${missingTools.join(", ")}`)
      : check("builders", "Builders", true, "version", tools.join(", ")),
  );

  const rclone = get("rclone_version");
  checks.push(
    rclone
      ? check("rclone", "rclone", true, "version", rclone.replace(/^v/, ""))
      : check("rclone", "rclone", true, "not_ready", "Not installed"),
  );

  const security = get("docker_security");
  if (!docker)
    checks.push(check("runtime", "Container runtime", true, "not_ready", "Docker isn't answering"));
  else if (/rootless/.test(security)) {
    checks.push(check("runtime", "Container runtime", true, "not_ready", "Docker runs rootless"));
  } else {
    const swarm = get("swarm") === "active" ? " (Swarm is also active)" : "";
    checks.push(check("runtime", "Container runtime", true, "ready", `Docker Engine${swarm}`));
  }

  if (input.user === "root") {
    checks.push(check("sudo", "Passwordless sudo", true, "ready", "Signed in as root"));
  } else {
    checks.push(
      input.sudoWorks
        ? check("sudo", "Passwordless sudo", true, "ready", null)
        : check(
            "sudo",
            "Passwordless sudo",
            true,
            "not_ready",
            `${input.user} can't use sudo without a password`,
          ),
    );
    checks.push(
      get("docker_group") === "yes"
        ? check("docker_group", "Docker group", true, "ready", `${input.user} is a member`)
        : check("docker_group", "Docker group", true, "not_ready", `${input.user} isn't a member`),
    );
  }

  const network = networkFrom(get("network"), get("network_said"));
  checks.push(
    network.state === "unreadable"
      ? check("network", "Private network", true, "unknown", network.problem)
      : network.state === "present"
        ? check("network", "Private network", true, "ready", network.name)
        : check("network", "Private network", true, "not_ready", "Missing"),
  );

  const router = routerFrom(get("router"), get("router_said"));
  const owner = get("router_dir_owner");
  checks.push(
    router.state === "unreadable"
      ? check("router", "Router", true, "unknown", router.problem)
      : router.state === "running"
        ? check(
            "router",
            "Router",
            true,
            "ready",
            `Running as ${owner || "its folder's owner"}${router.image ? ` (${router.image})` : ""}`,
          )
        : check("router", "Router", true, "not_ready", "Not running"),
  );

  checks.push(
    input.runner.online
      ? check(
          "runner",
          "Runner",
          true,
          "ready",
          `Connected${input.runner.version ? ` (${input.runner.version})` : ""}`,
        )
      : check(
          "runner",
          "Runner",
          true,
          "not_ready",
          get("runner_installed") === "yes" ? "Installed, not connected" : "Not installed",
        ),
  );

  const swapKb = Number(get("swap_kb") || 0);
  checks.push(
    swapKb > 0
      ? check("swap", "Swap", false, "ready", formatBytes(swapKb * 1024))
      : check("swap", "Swap", false, "not_ready", "None"),
  );
  checks.push(
    input.metricsRecently
      ? check("monitoring", "Monitoring", false, "ready", "CPU, memory and disk every 5 seconds")
      : check("monitoring", "Monitoring", false, "not_ready", "No metrics yet"),
  );
  return checks;
}

/** Why a server isn't Ready, when nothing more precise is known. */
const NOT_READY_BECAUSE: Record<Exclude<ServerReadiness, "ready" | "setup_running">, string> = {
  setup_needed: "setup hasn't run",
  setup_failed: "setup stopped",
  inactive: "its runner isn't connected",
};

/**
 * The verdict sentence (spec 9.4), in the header badge's words (32.23c): "Finish setup before
 * deploying." only while setup isn't finished.
 */
export function verdictOf(
  checks: ValidationCheckView[],
  readiness: ServerReadiness | null,
  reason: string | null,
): { ok: boolean; verdict: string } {
  const mandatory = checks.filter((item) => item.mandatory);
  if (mandatory.some((item) => item.state === "unknown")) {
    return { ok: false, verdict: VALIDATION_VERDICTS.unconfirmed };
  }
  const missing = mandatory.filter((item) => item.state === "not_ready").map((item) => item.label);
  if (missing.length > 0) return { ok: false, verdict: missingVerdict(missing) };
  if (readiness && readiness !== "ready" && readiness !== "setup_running") {
    return {
      ok: true,
      verdict: reportedAsVerdict(readiness, reason ?? NOT_READY_BECAUSE[readiness]),
    };
  }
  return { ok: true, verdict: VALIDATION_VERDICTS.ready };
}

export function unconfirmedValidation(error: string): ValidationView {
  return {
    checkedAt: new Date().toISOString(),
    checks: [],
    ok: false,
    verdict: `${VALIDATION_VERDICTS.unconfirmed} ${error}`.trim(),
  };
}

async function metricsSince(services: ControlServices, serverId: string, sinceMs: number) {
  const row = await services.db
    .selectFrom("server_metric")
    .select("at")
    .where("target", "=", serverId)
    .where("at", ">=", new Date(sinceMs))
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

export async function validateServer(
  services: ControlServices,
  input: ValidationInputs,
  reason: string | null = null,
): Promise<ValidationView> {
  const result = await input.session.exec(remoteCommand({ shell: "bash", sudo: input.sudo }), {
    stdin: validationScript({ user: input.user, builders: TOOL_RELEASES }),
    timeoutMs: 120_000,
  });
  let sudoWorks = input.user === "root";
  if (!sudoWorks) {
    const sudo = await input.session.exec("sudo -n true", { timeoutMs: 30_000 }).catch(() => null);
    sudoWorks = sudo?.code === 0;
  }
  const connection = services.runners.connection(input.serverId);
  const checks = checksFrom(result.stdout, {
    user: input.user,
    sudoWorks,
    runner: { online: connection !== null, version: connection?.runnerVersion ?? null },
    metricsRecently: await metricsSince(services, input.serverId, Date.now() - 60_000),
  });
  const { ok, verdict } = verdictOf(checks, input.readiness, reason);
  const view: ValidationView = { checkedAt: new Date().toISOString(), checks, ok, verdict };
  await storeValidation(services, input.serverId, view);
  return view;
}

export async function storeValidation(
  services: ControlServices,
  serverId: string,
  view: ValidationView,
): Promise<void> {
  await services.db
    .insertInto("server_inspection")
    .values({ server_id: serverId, validation: JSON.stringify(view), validation_at: new Date() })
    .onConflict((conflict) =>
      conflict
        .column("server_id")
        .doUpdateSet({ validation: JSON.stringify(view), validation_at: new Date() }),
    )
    .execute();
}

export async function storedValidation(
  services: ControlServices,
  serverId: string,
): Promise<ValidationView | null> {
  const row = await services.db
    .selectFrom("server_inspection")
    .select("validation")
    .where("server_id", "=", serverId)
    .executeTakeFirst();
  const value = row?.validation as ValidationView | null | undefined;
  return value && Array.isArray(value.checks) ? value : null;
}
