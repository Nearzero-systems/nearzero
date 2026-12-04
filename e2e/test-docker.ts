/**
 * Which Docker the test servers run (spec 32.24). Every suite whose test server is a
 * Docker-in-Docker host starts it with the image named here, so one setting picks it for all of
 * them, NZ1_E2E_DOCKER:
 *
 *   (unset) or 29   Docker 29 with the containerd image store: what a new server gets today
 *   newest          Docker's newest stable release (docker:dind), with the image store a new
 *                   install of it uses
 *   29-classic      Docker 29 with the classic image store, which servers upgraded from
 *                   Docker 28 keep
 *
 * Any other value stops the run before anything starts. Server setup installs whatever Docker is
 * newest, so `newest` is how a new release is tried before people's servers get it (spec 32.22).
 */

export type ImageStore = "containerd" | "classic";

export interface TestDocker {
  /** The NZ1_E2E_DOCKER value it answers to. */
  readonly setting: string;
  /** Docker's own Docker-in-Docker image. */
  readonly image: string;
  /** dockerd options, given after the image: the image's entrypoint hands them to dockerd. */
  readonly daemonOptions: readonly string[];
  /** The image store asked for; null takes the one a new install of that Docker uses. */
  readonly store: ImageStore | null;
}

export const TEST_DOCKERS: readonly TestDocker[] = [
  { setting: "29", image: "docker:29-dind", daemonOptions: [], store: "containerd" },
  { setting: "newest", image: "docker:dind", daemonOptions: [], store: null },
  {
    setting: "29-classic",
    image: "docker:29-dind",
    // daemon.json's "features": {"containerd-snapshotter": false}, as a server upgraded from
    // Docker 28 has it.
    daemonOptions: ["--feature", "containerd-snapshotter=false"],
    store: "classic",
  },
];

/** The test servers' Docker for an NZ1_E2E_DOCKER value; unset or empty is 29. */
export function testDockerFor(value: string | undefined): TestDocker {
  const setting = value === undefined || value === "" ? "29" : value;
  const found = TEST_DOCKERS.find((docker) => docker.setting === setting);
  if (found) return found;
  throw new Error(
    `NZ1_E2E_DOCKER=${JSON.stringify(value)} isn't a Docker the test servers can run. Use one of: ` +
      "29 (the default: Docker 29 with the containerd image store), " +
      "newest (docker:dind, with the image store a new install of it uses), " +
      "29-classic (Docker 29 with the classic image store).",
  );
}

/** What this run's test servers run. A value that isn't one of the above stops the run here. */
export const TEST_DOCKER = testDockerFor(process.env.NZ1_E2E_DOCKER);

/** What follows `docker run`'s own options to start a test server: the image and its options. */
export const TEST_DOCKER_RUN: readonly string[] = [TEST_DOCKER.image, ...TEST_DOCKER.daemonOptions];

export interface ServerDocker {
  version: string;
  store: ImageStore;
}

/**
 * A Docker Engine's version and image store, from `docker info --format '{{json .}}'`. The
 * containerd image store names its snapshotter in DriverStatus; the classic one names a graph
 * driver's details there instead.
 */
export function serverDockerFrom(output: string): ServerDocker {
  const json = output.split("\n").find((line) => line.startsWith("{"));
  if (!json) throw new Error(`docker info gave no JSON: ${output.trim()}`);
  const info = JSON.parse(json) as { ServerVersion?: unknown; DriverStatus?: unknown };
  if (typeof info.ServerVersion !== "string" || info.ServerVersion === "") {
    throw new Error(`docker info named no server version: ${json}`);
  }
  const status = Array.isArray(info.DriverStatus) ? info.DriverStatus : [];
  const containerd = status.some(
    (pair) =>
      Array.isArray(pair) &&
      pair.some((part) => typeof part === "string" && part.startsWith("io.containerd.snapshotter")),
  );
  return { version: info.ServerVersion, store: containerd ? "containerd" : "classic" };
}

/** "Docker 29.2.1, containerd image store". */
export function describeServerDocker(docker: ServerDocker): string {
  return `Docker ${docker.version}, ${docker.store} image store`;
}

/**
 * Before a suite's first test: reads its test server's Docker, prints it ("Test server: Docker
 * 29.2.1, containerd image store"), and fails the run when the image store isn't the one
 * NZ1_E2E_DOCKER asks for, so nothing is tested on a Docker other than the one named.
 */
export async function checkTestServerDocker(
  name: string,
  run: (command: string) => Promise<string>,
): Promise<ServerDocker> {
  const docker = serverDockerFrom(await run("docker info --format '{{json .}}'"));
  console.log(`Test server: ${describeServerDocker(docker)}`);
  if (TEST_DOCKER.store !== null && docker.store !== TEST_DOCKER.store) {
    throw new Error(
      `${name} runs ${describeServerDocker(docker)}, but NZ1_E2E_DOCKER=${TEST_DOCKER.setting} asks for the ${TEST_DOCKER.store} image store (${TEST_DOCKER_RUN.join(" ")}). No test ran.`,
    );
  }
  return docker;
}
