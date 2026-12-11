import { isIP } from "node:net";
import { isPublicAddress } from "@nearzero/shared";
import { z } from "zod";
import { defineCapability } from "../capability.ts";
import { type AgentContext, type CapabilityOutcome, InputRefusal } from "../context.ts";
import { redactOutput } from "../redact.ts";
import { visibleServers } from "../resolve.ts";
import {
  askDns,
  CheckRefused,
  type CheckTarget,
  checkTarget,
  connectionError,
  DNS_TYPES,
  type DnsAnswer,
  type DnsType,
  httpCheck,
  type KnownServer,
  plainHost,
  portCheck,
  tlsCheck,
  zoneNameservers,
} from "../servers/net-checks.ts";
import { clipMiddle, wrapUntrusted } from "../servers/output.ts";

/**
 * check_dns, check_http, check_tls and check_ports (spec 34.1): what a visitor's computer sees of
 * a name or a server, checked from the Nearzero control plane. They only look, so no policy
 * gates them; they reach public addresses and the workspace's servers only. What a server or a
 * zone sent (records, headers, pages, greetings) reaches the model marked as untrusted data.
 */

const FROM = "from the Nearzero control plane";

async function knownServers(
  ctx: AgentContext,
): Promise<{ list: KnownServer[]; byName: Map<string, string> }> {
  const servers = (await visibleServers(ctx)).filter((server) => !server.isHost);
  return {
    list: servers.map((server) => ({ name: server.name, address: server.address })),
    byName: new Map(servers.map((server) => [server.name, server.id])),
  };
}

function refsFor(target: CheckTarget, byName: Map<string, string>) {
  const id = target.server ? byName.get(target.server) : undefined;
  return id ? [{ kind: "server" as const, id }] : [];
}

/** Runs a check, turning a refused target into a refusal the model can act on. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CheckRefused) throw new InputRefusal(error.message);
    throw error;
  }
}

/** The model's text and the row's text: the same report, the untrusted part wrapped for the model. */
function report(
  target: string,
  facts: string[],
  untrusted: { source: string; lines: string[] } | null,
  refs: CapabilityOutcome["refs"] = [],
): CapabilityOutcome {
  const raw = untrusted ? redactOutput(untrusted.lines.join("\n")) : "";
  return {
    target,
    refs,
    result: [...facts, ...(untrusted && raw ? [wrapUntrusted(untrusted.source, raw)] : [])].join(
      "\n",
    ),
    display: [...facts, ...(raw ? [raw] : [])].join("\n"),
  };
}

const hostInput = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .describe("A domain name, an IP address, or one of your servers' names.");
const addressInput = z
  .string()
  .trim()
  .max(64)
  .optional()
  .describe(
    "Connect to this IP address instead of looking the name up, like curl --resolve (to test a server before DNS points at it).",
  );

// ---- check_dns

const DEFAULT_TYPES: DnsType[] = ["A", "AAAA", "CNAME", "MX", "NS", "TXT", "CAA"];

function answerLine(answer: DnsAnswer): string {
  switch (answer.outcome) {
    case "found":
      return `${answer.type}: ${answer.records
        .slice(0, 20)
        .map((record) => clipMiddle(record, { head: 200, tail: 80 }))
        .join(" | ")}${answer.records.length > 20 ? ` (+${answer.records.length - 20} more)` : ""}`;
    case "none":
      return `${answer.type}: none`;
    case "no-name":
      return `${answer.type}: the name doesn't exist (NXDOMAIN)`;
    default:
      return `${answer.type}: no answer (${answer.error ?? "failed"})`;
  }
}

const withoutTtl = (records: string[]) =>
  records
    .map((record) => record.replace(/ \(TTL \d+ s\)$/, ""))
    .sort()
    .join(", ");

export const checkDnsCapability = defineCapability({
  name: "check_dns",
  area: "servers",
  description:
    "Look up a name's DNS records through public resolvers (A, AAAA, CNAME, MX, NS, TXT, CAA by default; also SOA, SRV, PTR; an IP address gets its reverse name). authoritative: true also asks the zone's own nameservers and compares, to see whether a change has spread. resolver: ask one public resolver instead (like dig @1.1.1.1).",
  input: z.object({
    name: hostInput,
    types: z.array(z.enum(DNS_TYPES)).min(1).max(10).optional(),
    resolver: z
      .string()
      .trim()
      .max(64)
      .optional()
      .describe("A public resolver's IP address to ask instead."),
    authoritative: z.boolean().optional(),
  }),
  policies: [],
  changes: false,
  label: { running: "Checking DNS", done: "Checked DNS" },
  startTarget: (input) => input.name,
  async run(ctx, input) {
    const network = ctx.settings.network;
    const name = await guarded(async () => plainHost(input.name));
    let resolvers = network.resolvers;
    if (input.resolver) {
      const resolver = input.resolver.replace(/^\[|\]$/g, "");
      if (!isIP(resolver)) throw new InputRefusal(`"${input.resolver}" is not an IP address.`);
      if (!network.allowInternal && !isPublicAddress(resolver)) {
        throw new InputRefusal(
          `${resolver} is a private address; DNS checks ask public resolvers only.`,
        );
      }
      resolvers = [resolver];
    }
    const asker = network.dnsAt(resolvers);
    const facts = [`DNS for ${name}, asked ${FROM} through ${resolvers.join(", ")}.`];

    if (isIP(name)) {
      let names: string[] = [];
      let note = "";
      try {
        names = await asker.reverse(name);
      } catch (error) {
        note =
          (error as { code?: string }).code === "ENOTFOUND"
            ? "no reverse name (PTR) is set"
            : `no answer (${(error as { code?: string }).code ?? "failed"})`;
      }
      return report(name, facts, {
        source: `DNS answers for ${name}`,
        lines: [names.length ? `PTR: ${names.join(", ")}` : `PTR: ${note || "none"}`],
      });
    }

    const types = [...new Set(input.types ?? DEFAULT_TYPES)];
    const answers = await Promise.all(types.map((type) => askDns(asker, name, type)));
    const lines = answers.map(answerLine);
    if (answers.some((answer) => answer.outcome === "no-name")) {
      facts.push(`${name} doesn't exist in DNS (NXDOMAIN): no record of any kind.`);
    }
    if (input.authoritative) {
      const zone = await zoneNameservers(asker, name);
      if (!zone) {
        facts.push("No zone with nameservers was found above this name.");
      } else {
        lines.push(`Zone ${zone.zone}, nameservers: ${zone.nameservers.join(", ")}`);
        const publicAnswer = new Map(answers.map((answer) => [answer.type, answer]));
        for (const nameserver of zone.nameservers.slice(0, 4)) {
          const found = await askDns(asker, nameserver.replace(/ \(TTL \d+ s\)$/, ""), "A");
          const address = found.records[0]?.replace(/ \(TTL \d+ s\)$/, "");
          if (!address) {
            lines.push(`${nameserver}: its address doesn't resolve`);
            continue;
          }
          if (!network.allowInternal && !isPublicAddress(address)) {
            lines.push(`${nameserver} (${address}): a private address, not asked`);
            continue;
          }
          const direct = network.dnsAt([address]);
          const compared: string[] = [];
          for (const type of ["A", "AAAA", "CNAME"] as DnsType[]) {
            const own = await askDns(direct, name, type);
            const seen = publicAnswer.get(type);
            const same = seen
              ? withoutTtl(seen.records) === withoutTtl(own.records) &&
                (seen.outcome === "failed" ||
                  seen.outcome === own.outcome ||
                  (own.records.length === 0 && seen.records.length === 0))
              : true;
            compared.push(
              `${answerLine(own)}${seen && !same ? " (DIFFERS from the public answer)" : ""}`,
            );
          }
          lines.push(`${nameserver} (${address}) says: ${compared.join("; ")}`);
        }
        if (lines.some((line) => line.includes("DIFFERS"))) {
          facts.push(
            "The zone's own nameservers answer differently from the public resolvers: the change hasn't spread yet (wait for the TTL), or the domain's registrar points at other nameservers.",
          );
        }
      }
    }
    return report(name, facts, { source: `DNS answers for ${name}`, lines });
  },
});

// ---- check_http

const SECURITY_HEADERS = [
  "strict-transport-security",
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
];

function pageTitle(body: string): string | null {
  const match = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(body);
  return match?.[1]?.replace(/\s+/g, " ").trim() || null;
}

export const checkHttpCapability = defineCapability({
  name: "check_http",
  area: "servers",
  description:
    "Request a URL from outside like a browser would and report each redirect, the status, the time, the main headers (security headers, cache, server, cookies by name), the page title and the start of the body. address: connect to that IP instead of the name's DNS (test a server before DNS points at it). ignoreCertificate: read the page even when its certificate fails (the failure is still reported).",
  input: z.object({
    url: z
      .string()
      .trim()
      .min(1)
      .max(2_000)
      .describe("http:// or https:// URL; a bare name means https://."),
    method: z.enum(["GET", "HEAD"]).optional(),
    address: addressInput,
    followRedirects: z.boolean().optional(),
    ignoreCertificate: z.boolean().optional(),
  }),
  policies: [],
  changes: false,
  label: { running: "Checking URL", done: "Checked URL" },
  startTarget: (input) => {
    try {
      return new URL(/:\/\//.test(input.url) ? input.url : `https://${input.url}`).host;
    } catch {
      return input.url.slice(0, 60);
    }
  },
  async run(ctx, input) {
    const servers = await knownServers(ctx);
    const method = input.method ?? "GET";
    const result = await guarded(() =>
      httpCheck(ctx.settings.network, servers.list, input.url, {
        method,
        followRedirects: input.followRedirects ?? true,
        ...(input.address ? { address: input.address } : {}),
        ignoreCertificate: input.ignoreCertificate ?? false,
      }),
    );
    const first = result.hops[0]?.url ?? input.url;
    const target = (() => {
      try {
        return new URL(first).host;
      } catch {
        return input.url.slice(0, 60);
      }
    })();
    const facts = [
      `${method} ${input.url} ${FROM}${input.address ? `, connecting to ${input.address}` : ""}.`,
    ];
    result.hops.forEach((hop, index) => {
      facts.push(
        `${index + 1}. ${hop.url} → ${hop.status} ${hop.statusText} in ${hop.ms} ms (address ${hop.address})${hop.location ? ` → ${hop.location}` : ""}`,
      );
    });
    if (result.error) facts.push(`Failed: ${result.error}.`);
    if (result.error && /certificate/.test(result.error)) {
      facts.push(
        "check_tls shows the certificate's details; ignoreCertificate: true reads the page anyway.",
      );
    }
    const last = result.hops.at(-1);
    const lines: string[] = [];
    if (last) {
      for (const [name, value] of Object.entries(last.headers))
        lines.push(`${name}: ${clipMiddle(value, { head: 300, tail: 100 })}`);
      if (last.setCookies.length)
        lines.push(`set-cookie (names only): ${last.setCookies.join("; ")}`);
      const missing = SECURITY_HEADERS.filter((name) => !(name in last.headers));
      const html = /html/i.test(last.headers["content-type"] ?? "");
      if (last.url.startsWith("https:") && last.status < 300 && html && missing.length) {
        facts.push(`Security headers missing on the page: ${missing.join(", ")}.`);
      }
      const title = html ? pageTitle(result.body) : null;
      if (title) lines.push(`Page title: ${title}`);
      if (method === "GET" && result.body) {
        lines.push(
          `Body (${result.bodyBytes.toLocaleString("en-US")} bytes${result.bodyCut ? ", read in part" : ""}), its start:`,
          result.body.length > 2_000 ? `${result.body.slice(0, 2_000)}\n[…]` : result.body,
        );
      }
    }
    return report(
      target,
      facts,
      lines.length ? { source: `the answer from ${target}`, lines } : null,
      [],
    );
  },
});

// ---- check_tls

export const checkTlsCapability = defineCapability({
  name: "check_tls",
  area: "servers",
  description:
    "Connect with TLS (port 443 by default) and report the certificate a visitor gets: whether it is trusted and for this name, who issued it, the names it covers, its dates and days left, the TLS version, cipher and HTTP/2 support. servername: the name to ask for when it differs from host; address: connect to that IP.",
  input: z.object({
    host: hostInput,
    port: z.number().int().min(1).max(65_535).optional(),
    servername: z.string().trim().max(253).optional(),
    address: addressInput,
  }),
  policies: [],
  changes: false,
  label: { running: "Checking certificate", done: "Checked certificate" },
  startTarget: (input) => input.host,
  async run(ctx, input) {
    const servers = await knownServers(ctx);
    const network = ctx.settings.network;
    const target = await guarded(() =>
      checkTarget(network, servers.list, input.host, input.address),
    );
    const port = input.port ?? 443;
    const servername = input.servername
      ? await guarded(async () => plainHost(input.servername as string))
      : null;
    const facts = [`TLS on ${target.host}:${port} (address ${target.address}) ${FROM}.`];
    let tlsResult: Awaited<ReturnType<typeof tlsCheck>>;
    try {
      tlsResult = await tlsCheck(target, port, servername, network.timeoutMs);
    } catch (error) {
      facts.push(`Couldn't complete a TLS connection: ${connectionError(error)}.`);
      return { ...report(target.host, facts, null, refsFor(target, servers.byName)) };
    }
    const name = servername ?? target.host;
    facts.push(
      `Trusted: ${tlsResult.trusted ? "yes" : `no, ${tlsResult.trustError ?? "not trusted"}`}.`,
      isIP(name) && !servername
        ? "Connected by address, so no name was checked."
        : `For ${name}: ${tlsResult.nameMatches ? "yes" : "NO, the certificate doesn't cover this name"}.`,
      tlsResult.daysLeft === null
        ? "No certificate dates."
        : tlsResult.daysLeft < 0
          ? `EXPIRED ${-tlsResult.daysLeft} days ago (${tlsResult.validTo}).`
          : `Valid until ${tlsResult.validTo}: ${tlsResult.daysLeft} days left${tlsResult.daysLeft < 14 ? " (under two weeks: Let's Encrypt certificates renew 30 days before they expire, so if this is one, its renewal is failing)" : ""}.`,
      `${tlsResult.protocol ?? "?"}, ${tlsResult.cipher ?? "?"}, ${tlsResult.alpn === "h2" ? "HTTP/2 offered" : `ALPN ${tlsResult.alpn ?? "none"}`}, handshake ${tlsResult.ms} ms.`,
    );
    const lines = [
      `Subject: ${tlsResult.subject ?? "?"}`,
      `Issuer: ${tlsResult.issuer ?? "?"}`,
      `Names: ${tlsResult.names.join(", ") || "none"}`,
      `Valid from ${tlsResult.validFrom ?? "?"} to ${tlsResult.validTo ?? "?"}`,
      `SHA-256 fingerprint: ${tlsResult.fingerprint ?? "?"}`,
    ];
    return report(
      target.host,
      facts,
      { source: `the certificate ${target.host} sent`, lines },
      refsFor(target, servers.byName),
    );
  },
});

// ---- check_ports

export const checkPortsCapability = defineCapability({
  name: "check_ports",
  area: "servers",
  description:
    "Try TCP connections to up to 20 ports of a host (22, 80 and 443 by default) and report each as open, closed (refused), no answer (likely a firewall dropping it) or unreachable, with the greeting a service sends (SSH, SMTP…). Use it to tell 'the app is down' from 'a firewall blocks it'.",
  input: z.object({
    host: hostInput,
    ports: z.array(z.number().int().min(1).max(65_535)).min(1).max(20).optional(),
    address: addressInput,
  }),
  policies: [],
  changes: false,
  label: { running: "Checking ports", done: "Checked ports" },
  startTarget: (input) => input.host,
  async run(ctx, input) {
    const servers = await knownServers(ctx);
    const network = ctx.settings.network;
    const target = await guarded(() =>
      checkTarget(network, servers.list, input.host, input.address),
    );
    const ports = [...new Set(input.ports ?? [22, 80, 443])];
    const results = await Promise.all(
      ports.map((port) => portCheck(target.address, port, Math.min(network.timeoutMs, 6_000))),
    );
    const facts = [
      `Ports of ${target.host} (address ${target.address}${target.server ? `, server ${target.server}` : ""}) ${FROM}:`,
      ...results.map(
        (one) =>
          `${one.port}: ${one.state}${one.state === "open" ? ` in ${one.ms} ms` : ""}${one.detail ? ` (${one.detail})` : ""}`,
      ),
    ];
    const banners = results.filter((one) => one.banner).map((one) => `${one.port}: ${one.banner}`);
    return report(
      target.host,
      facts,
      banners.length
        ? { source: `greetings sent by ${target.host}`, lines: ["Greetings:", ...banners] }
        : null,
      refsFor(target, servers.byName),
    );
  },
});

export const netCheckCapabilities = [
  checkDnsCapability,
  checkHttpCapability,
  checkTlsCapability,
  checkPortsCapability,
] as const;
