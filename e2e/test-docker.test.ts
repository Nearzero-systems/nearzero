import { describe, expect, test } from "bun:test";
import { describeServerDocker, serverDockerFrom, testDockerFor } from "./test-docker.ts";

describe("NZ1_E2E_DOCKER (spec 32.24)", () => {
  test("unset, empty or 29 is Docker 29 with the containerd image store", () => {
    for (const value of [undefined, "", "29"]) {
      expect(testDockerFor(value)).toEqual({
        setting: "29",
        image: "docker:29-dind",
        daemonOptions: [],
        store: "containerd",
      });
    }
  });

  test("newest is docker:dind with the store a new install of it uses", () => {
    expect(testDockerFor("newest")).toEqual({
      setting: "newest",
      image: "docker:dind",
      daemonOptions: [],
      store: null,
    });
  });

  test("29-classic is Docker 29 with the containerd snapshotter turned off", () => {
    expect(testDockerFor("29-classic")).toEqual({
      setting: "29-classic",
      image: "docker:29-dind",
      daemonOptions: ["--feature", "containerd-snapshotter=false"],
      store: "classic",
    });
  });

  test("any other value stops the run and lists the accepted values", () => {
    for (const value of ["28", "latest", "29 ", "classic"]) {
      expect(() => testDockerFor(value)).toThrow(
        `NZ1_E2E_DOCKER=${JSON.stringify(value)} isn't a Docker the test servers can run. Use one of: 29 (the default: Docker 29 with the containerd image store), newest (docker:dind, with the image store a new install of it uses), 29-classic (Docker 29 with the classic image store).`,
      );
    }
  });
});

describe("reading the test server's Docker", () => {
  // Docker 29.10.1's `docker info --format '{{json .}}'`, shortened, as docker:dind gives it.
  const containerd =
    '{"ID":"02145ac2","Containers":0,"Driver":"overlayfs","DriverStatus":[["driver-type","io.containerd.snapshotter.v1"]],"ServerVersion":"29.10.1"}';
  // The same with --feature containerd-snapshotter=false.
  const classic =
    '{"ID":"9b1c","Driver":"overlay2","DriverStatus":[["Backing Filesystem","extfs"],["Supports d_type","true"],["Using metacopy","false"],["Native Overlay Diff","true"],["userxattr","false"]],"ServerVersion":"29.10.1"}';

  test("the containerd image store names its snapshotter", () => {
    const docker = serverDockerFrom(`${containerd}\n`);
    expect(docker).toEqual({ version: "29.10.1", store: "containerd" });
    expect(describeServerDocker(docker)).toBe("Docker 29.10.1, containerd image store");
  });

  test("the classic image store names a graph driver's details", () => {
    expect(describeServerDocker(serverDockerFrom(classic))).toBe(
      "Docker 29.10.1, classic image store",
    );
  });

  test("a store Docker leaves out of its answer is the classic one; warnings beside it are skipped", () => {
    const answer = `WARNING: bridge-nf-call-iptables is disabled\n{"ServerVersion":"30.0.0","DriverStatus":null}\n`;
    expect(serverDockerFrom(answer)).toEqual({ version: "30.0.0", store: "classic" });
  });

  test("an answer with no JSON or no version says so", () => {
    expect(() => serverDockerFrom("Cannot connect to the Docker daemon\n")).toThrow(
      "docker info gave no JSON: Cannot connect to the Docker daemon",
    );
    expect(() => serverDockerFrom('{"DriverStatus":[]}')).toThrow(
      'docker info named no server version: {"DriverStatus":[]}',
    );
  });
});
