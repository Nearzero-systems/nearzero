import { describe, expect, test } from "bun:test";
import {
  addressKind,
  CONTROL_ADDRESS_NONE,
  controlAddressLine,
  controlAddressWarning,
  nearzeroUnreachableMessage,
  REACH_UNCHECKED,
  reachUncheckedMessage,
  SETUP_FAILURE_KINDS,
} from "../src/browser.ts";

/**
 * Where servers reach Nearzero (spec 32.14): what kind an address is, the line and warning Add
 * server and the setup dialog show, and setup's stop when a server can't connect, by kind.
 */

describe("the kind of an address", () => {
  test("IPv4", () => {
    const kinds = Object.fromEntries(
      [
        "127.0.0.1",
        "127.255.0.9",
        "0.0.0.0",
        "10.0.0.5",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.100",
        "100.64.0.1",
        "100.127.255.254",
        "169.254.169.254",
        "172.15.0.1",
        "172.32.0.1",
        "100.63.255.255",
        "100.128.0.1",
        "203.0.113.7",
        "65.1.243.111",
        "8.8.8.8",
      ].map((address) => [address, addressKind(address)]),
    );
    expect(kinds).toEqual({
      "127.0.0.1": "loopback",
      "127.255.0.9": "loopback",
      "0.0.0.0": "loopback",
      "10.0.0.5": "private",
      "172.16.0.1": "private",
      "172.31.255.255": "private",
      "192.168.1.100": "private",
      "100.64.0.1": "shared",
      "100.127.255.254": "shared",
      "169.254.169.254": "link_local",
      "172.15.0.1": "public",
      "172.32.0.1": "public",
      "100.63.255.255": "public",
      "100.128.0.1": "public",
      "203.0.113.7": "public",
      "65.1.243.111": "public",
      "8.8.8.8": "public",
    });
  });

  test("IPv6 equivalents, in any spelling", () => {
    const kinds = Object.fromEntries(
      [
        "::1",
        "[::1]",
        "0:0:0:0:0:0:0:1",
        "::",
        "fd00::5",
        "fc12:3456::1",
        "fec0::1",
        "fe80::1",
        "fe80::1%eth0",
        "febf::1",
        "::ffff:10.1.2.3",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:100.64.0.9",
        "::ffff:169.254.1.1",
        "::ffff:8.8.8.8",
        "64:ff9b::192.168.0.1",
        "2001:db8::1",
        "2a01:4f8::1",
      ].map((address) => [address, addressKind(address)]),
    );
    expect(kinds).toEqual({
      "::1": "loopback",
      "[::1]": "loopback",
      "0:0:0:0:0:0:0:1": "loopback",
      "::": "loopback",
      "fd00::5": "private",
      "fc12:3456::1": "private",
      "fec0::1": "private",
      "fe80::1": "link_local",
      "fe80::1%eth0": "link_local",
      "febf::1": "link_local",
      "::ffff:10.1.2.3": "private",
      "::ffff:127.0.0.1": "loopback",
      "::ffff:7f00:1": "loopback",
      "::ffff:100.64.0.9": "shared",
      "::ffff:169.254.1.1": "link_local",
      "::ffff:8.8.8.8": "public",
      "64:ff9b::192.168.0.1": "private",
      "2001:db8::1": "public",
      "2a01:4f8::1": "public",
    });
  });

  test("names and anything else aren't addresses", () => {
    for (const value of [
      "localhost",
      "nearzero.example.com",
      "",
      "10.0.0",
      "1.2.3.256",
      "::1::2",
    ]) {
      expect(addressKind(value), value).toBeNull();
    }
  });
});

describe("Servers reach Nearzero at <address> (Add server, the setup dialog)", () => {
  test("the line, and no warning for a public address", () => {
    expect(controlAddressLine("https://203.0.113.7:3443")).toBe(
      "Servers reach Nearzero at https://203.0.113.7:3443",
    );
    expect(controlAddressWarning("203.0.113.7", "public")).toBeNull();
    expect(CONTROL_ADDRESS_NONE).toContain("no address");
  });

  test("a warning for loopback, private, shared and link-local, each ending with what to do", () => {
    const loopback = controlAddressWarning("127.0.0.1", "loopback") ?? "";
    expect(loopback).toStartWith("127.0.0.1 is a loopback address: on each server it means");
    expect(loopback).toContain("tunnel");
    const privateOne = controlAddressWarning("10.0.0.5", "private") ?? "";
    expect(privateOne).toStartWith(
      "10.0.0.5 is a private address: only servers on the same network as the Nearzero host reach it.",
    );
    expect(controlAddressWarning("100.64.0.1", "shared")).toStartWith(
      "100.64.0.1 is a shared address (carrier-grade NAT): only servers on the same network",
    );
    expect(controlAddressWarning("fe80::1", "link_local")).toStartWith(
      "fe80::1 is a link-local address: only machines on the same network link",
    );
    for (const words of [
      loopback,
      privateOne,
      controlAddressWarning("100.64.0.1", "shared"),
      controlAddressWarning("fe80::1", "link_local"),
    ]) {
      expect(words).toEndWith(
        "give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host.",
      );
    }
  });

  test("a name that points to a private address says what it points to (spec 32.23c)", () => {
    expect(controlAddressWarning("nz.internal", "private", "10.0.0.5")).toBe(
      "nz.internal points to 10.0.0.5, a private address: only servers on the same network as the Nearzero host reach it. For servers elsewhere, give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host.",
    );
    expect(controlAddressWarning("nz.local", "loopback", "127.0.1.1")).toStartWith(
      "nz.local points to 127.0.1.1, a loopback address: on each server it means that server itself",
    );
    expect(controlAddressWarning("nz.example.com", "public", "203.0.113.7")).toBeNull();
  });

  test("no message sends people to About Nearzero for the domain any more (spec 32.23c)", () => {
    const messages = [
      ...(["loopback", "private", "shared", "link_local"] as const).map((kind) =>
        controlAddressWarning("h", kind),
      ),
      ...(["loopback", "private", "shared", "link_local", "public", "lookup"] as const).map(
        (kind) =>
          nearzeroUnreachableMessage({ url: "https://h", host: "h", port: 1, kind, cause: "c" }),
      ),
    ];
    for (const message of messages) {
      expect(message ?? "").not.toContain("About Nearzero");
      expect(message ?? "").not.toContain("Configure public domain");
    }
  });
});

describe("setup's stop when the server can't reach Nearzero", () => {
  const base = { port: 3443, cause: "the connection was refused" };

  test("it is a failure kind of its own", () => {
    expect(SETUP_FAILURE_KINDS).toContain("nearzero_unreachable");
  });

  test("loopback: the address is the server itself", () => {
    const message = nearzeroUnreachableMessage({
      ...base,
      url: "https://127.0.0.1:3443",
      host: "127.0.0.1",
      kind: "loopback",
    });
    expect(message).toBe(
      "Setup stopped before installing anything: this server couldn't reach Nearzero at https://127.0.0.1:3443 (TCP 3443: the connection was refused). 127.0.0.1 is this server itself, not the Nearzero host, so the runner would never connect. If a tunnel on this server should forward 127.0.0.1:3443 to Nearzero, start it; otherwise give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host. Then run setup again.",
    );
  });

  test("private, shared and link-local: the server must be on the same network", () => {
    for (const [host, kind, words] of [
      ["10.20.30.40", "private", "a private address"],
      ["fd00::5", "private", "a private address"],
      ["100.64.0.1", "shared", "a shared address (carrier-grade NAT)"],
      ["169.254.1.1", "link_local", "a link-local address"],
    ] as const) {
      const message = nearzeroUnreachableMessage({
        ...base,
        url: `https://${host.includes(":") ? `[${host}]` : host}:3443`,
        host,
        kind,
      });
      expect(message).toContain(
        `${host} is ${words}, so this server must be on the same network as the Nearzero host to reach it. Put this server on that network (or join the two with a VPN), or give Nearzero`,
      );
      expect(message).toEndWith("then run setup again.");
    }
  });

  test("public: a firewall or security group must allow the port", () => {
    const message = nearzeroUnreachableMessage({
      ...base,
      cause: "no answer within 5 seconds",
      url: "https://nearzero.example.com",
      host: "nearzero.example.com",
      port: 443,
      kind: "public",
    });
    expect(message).toBe(
      "Setup stopped before installing anything: this server couldn't reach Nearzero at https://nearzero.example.com (TCP 443: no answer within 5 seconds). A firewall or security group is blocking TCP 443, or nothing answers there. Allow 443/tcp from this server in the Nearzero host's firewall and in its cloud provider's security group, then run setup again.",
    );
  });

  test("a name the server can't look up, and a link port that didn't answer either", () => {
    const message = nearzeroUnreachableMessage({
      ...base,
      cause: "its name couldn't be looked up",
      url: "https://nz.example.com",
      host: "nz.example.com",
      port: 443,
      kind: "lookup",
      fallbackUrl: "https://203.0.113.7:3443",
    });
    expect(message).toContain(
      "(TCP 443: its name couldn't be looked up). Its own link port at https://203.0.113.7:3443 didn't answer either. This server couldn't look up nz.example.com.",
    );
    expect(message).toEndWith("then run setup again.");
  });
});

describe("setup's stop when the check itself can't run (spec 32.23c)", () => {
  test("it is a failure kind of its own, and each cause ends with what to do", () => {
    expect(SETUP_FAILURE_KINDS).toContain("reach_unchecked");
    const words = REACH_UNCHECKED.no_dev_tcp;
    expect(reachUncheckedMessage("https://203.0.113.7:3443", words.why, words.todo)).toBe(
      "Setup stopped before installing anything: it couldn't check that this server reaches Nearzero at https://203.0.113.7:3443, because the server's bash was built without /dev/tcp, and the server has no nc. Install netcat (nc) on the server, then run setup again.",
    );
    for (const { todo } of Object.values(REACH_UNCHECKED)) expect(todo).toContain("setup again");
  });
});
