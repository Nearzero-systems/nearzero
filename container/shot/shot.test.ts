import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type Server } from "node:net";
import {
  allowedAddress,
  chromiumArgs,
  isPublicAddress,
  parseShotArgs,
  parseSocksRequest,
  type Reach,
  startGate,
  targetOf,
} from "./shot.ts";

/** The screenshot browser's gate (spec 43): where a page may connect. */

const reach: Reach = { host: "web-1a2b3c4d", port: 3000, pin: "192.0.2.15" };
/**
 * Names as a resolver would answer them. Documentation ranges are refused like any reserved one,
 * so addresses just outside the refused ranges stand for public ones.
 */
const names: Record<string, string[]> = {
  "shop.example.com": ["172.32.0.10"],
  "split.example.com": ["10.0.0.5", "172.32.0.10"],
  "inside.example.com": ["10.0.0.5"],
  "nearzero-control": ["172.18.0.2"],
  localhost: ["127.0.0.1", "::1"],
};
const resolve = async (name: string) => {
  const found = names[name];
  if (!found) throw new Error(`${name} not found`);
  return found;
};

describe("public addresses", () => {
  test("the public internet passes, right up to the edges of the refused ranges", () => {
    for (const address of [
      "9.255.255.255",
      "11.0.0.0",
      "100.63.255.255",
      "100.128.0.0",
      "169.253.255.255",
      "172.15.255.255",
      "172.32.0.0",
      "192.167.255.255",
      "192.169.0.0",
      "223.255.255.255",
      "2000::1",
      "2001:200::1",
      "2001:db9::1",
      "[3fff:1000::1]",
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  test("this machine, private, shared, link-local, multicast and reserved ranges don't", () => {
    for (const address of [
      "127.0.0.1",
      "0.0.0.0",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::a9fe:a9fe",
      "2001:db8::1",
      "2002:a9fe:a9fe::1",
      "not an address",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(isPublicAddress("::ffff:172.32.0.10")).toBe(true);
  });
});

describe("where a connection may go", () => {
  test("the app's own host and port go to the address the runner checked", async () => {
    expect(await allowedAddress("web-1a2b3c4d", 3000, reach, resolve)).toBe("192.0.2.15");
    expect(await allowedAddress("WEB-1A2B3C4D.", 3000, reach, resolve)).toBe("192.0.2.15");
    // Another port of the same container is not the app.
    expect(await allowedAddress("web-1a2b3c4d", 5432, reach, resolve)).toBeNull();
  });

  test("public names pass at a public address; private ones are refused", async () => {
    expect(await allowedAddress("shop.example.com", 443, reach, resolve)).toBe("172.32.0.10");
    expect(await allowedAddress("split.example.com", 443, reach, resolve)).toBe("172.32.0.10");
    for (const host of ["inside.example.com", "nearzero-control", "localhost", "unknown.test"]) {
      expect(await allowedAddress(host, 80, reach, resolve), host).toBeNull();
    }
    expect(await allowedAddress("169.254.169.254", 80, reach, resolve)).toBeNull();
    expect(await allowedAddress("172.32.0.10", 80, reach, resolve)).toBe("172.32.0.10");
  });

  test("a public address on any port but the web's is refused", async () => {
    for (const port of [22, 25, 3000, 5432, 8080, 8443]) {
      expect(await allowedAddress("shop.example.com", port, reach, resolve), `${port}`).toBeNull();
      expect(await allowedAddress("172.32.0.10", port, reach, resolve), `${port}`).toBeNull();
    }
  });

  test("without a pin, the app's name is looked up", async () => {
    const own = { host: "localhost", port: 8080, pin: null };
    expect(await allowedAddress("localhost", 8080, own, resolve)).toBe("127.0.0.1");
    expect(await allowedAddress("localhost", 8081, own, resolve)).toBeNull();
  });
});

describe("SOCKS5 requests", () => {
  const port = [0x0b, 0xb8];
  test("names, IPv4 and IPv6, only once whole", () => {
    const name = Buffer.from([5, 1, 0, 3, 12, ...Buffer.from("web-1a2b3c4d"), ...port]);
    expect(parseSocksRequest(name)).toEqual({ host: "web-1a2b3c4d", port: 3000, length: 19 });
    expect(parseSocksRequest(name.subarray(0, 10))).toBeNull();
    const four = Buffer.from([5, 1, 0, 1, 169, 254, 169, 254, 0, 80]);
    expect(parseSocksRequest(four)).toEqual({ host: "169.254.169.254", port: 80, length: 10 });
    const six = Buffer.from([5, 1, 0, 4, ...new Array(15).fill(0), 1, 0, 80]);
    expect(parseSocksRequest(six)).toMatchObject({ host: "0:0:0:0:0:0:0:1", port: 80 });
  });

  test("anything but CONNECT is refused", () => {
    expect(parseSocksRequest(Buffer.from([5, 2, 0, 1, 1, 2, 3, 4, 0, 80]))).toEqual({ error: 7 });
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 9, 0]))).toEqual({ error: 8 });
  });
});

describe("the gate", () => {
  let echo: Server | null = null;
  afterEach(() => {
    echo?.close();
    echo = null;
  });

  /** One SOCKS5 CONNECT through the gate: the reply code, and what came back for "ping". */
  async function through(gatePort: number, host: string, port: number) {
    return new Promise<{ code: number; echoed: string }>((done, fail) => {
      const socket = connect({ host: "127.0.0.1", port: gatePort });
      let stage = 0;
      let code = -1;
      let echoed = "";
      socket.on("error", fail);
      socket.on("connect", () => socket.write(Buffer.from([5, 1, 0])));
      socket.on("data", (chunk: Buffer) => {
        if (stage === 0) {
          stage = 1;
          const name = Buffer.from(host);
          socket.write(
            Buffer.from([5, 1, 0, 3, name.length, ...name, (port >> 8) & 255, port & 255]),
          );
        } else if (stage === 1) {
          stage = 2;
          code = chunk[1] ?? -1;
          if (code === 0) socket.write("ping");
          else socket.end();
        } else {
          echoed += chunk.toString();
          socket.end();
        }
      });
      socket.on("close", () => done({ code, echoed }));
    });
  }

  test("carries the app's own connection and refuses this machine's other ports", async () => {
    const server = createServer((socket) => socket.pipe(socket));
    echo = server;
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    const appPort = typeof address === "object" && address ? address.port : 0;
    const gate = await startGate({ host: "shop.internal", port: appPort, pin: "127.0.0.1" });
    try {
      expect(await through(gate.port, "shop.internal", appPort)).toEqual({
        code: 0,
        echoed: "ping",
      });
      // The same machine on another name or port: refused by the rules (2).
      expect((await through(gate.port, "localhost", appPort)).code).toBe(2);
      expect((await through(gate.port, "127.0.0.1", appPort)).code).toBe(2);
      expect((await through(gate.port, "169.254.169.254", 80)).code).toBe(2);
      expect(gate.refused).toEqual([
        `localhost:${appPort}`,
        `127.0.0.1:${appPort}`,
        "169.254.169.254:80",
      ]);
    } finally {
      gate.close();
    }
  });
});

describe("the browser's command line", () => {
  test("every connection goes through the gate, names included, WebRTC and QUIC too", () => {
    const options = parseShotArgs(["http://web-1a2b3c4d:6000/"], "192.0.2.15");
    expect(options.pin).toBe("192.0.2.15");
    expect(targetOf(options.url)).toEqual({ host: "web-1a2b3c4d", port: 6000 });
    const args = chromiumArgs(options, "/tmp/profile", 41234);
    for (const flag of [
      "--proxy-server=socks5://127.0.0.1:41234",
      "--proxy-bypass-list=<-loopback>",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--force-webrtc-ip-handling-policy",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
      "--explicitly-allowed-ports=6000",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.at(-1)).toBe("about:blank");
  });

  test("a pin that isn't an address is refused", () => {
    expect(() => parseShotArgs(["http://web:3000/"], "web")).toThrow(
      "NEARZERO_SHOT_PIN must be an IP address.",
    );
    expect(parseShotArgs(["http://web:3000/"]).pin).toBeNull();
  });
});
