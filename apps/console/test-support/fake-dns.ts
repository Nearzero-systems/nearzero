/**
 * A tiny DNS server for browser checks (spec 10.2, 32.3): it answers A, AAAA, NS and CNAME
 * questions over UDP from records a test sets, with `*.` wildcards, so a control plane started
 * with NEARZERO_DNS_RESOLVERS=127.0.0.1:<port> sees "Waiting for DNS", "Points elsewhere" and
 * "Ready" for real, through its own resolver. Names it doesn't know answer NXDOMAIN.
 *
 *   const dns = await FakeDns.start();
 *   dns.set("*.nolimit.apps.e2e.test", "A", ["198.51.100.21"]);
 *   ... env: { NEARZERO_DNS_RESOLVERS: dns.address } ...
 *   dns.stop();
 */

type RecordType = "A" | "AAAA" | "NS" | "CNAME";

const TYPES: Record<number, RecordType> = { 1: "A", 2: "NS", 5: "CNAME", 28: "AAAA" };

function readName(message: Uint8Array, start: number): { name: string; end: number } {
  const labels: string[] = [];
  let offset = start;
  for (;;) {
    const length = message[offset] ?? 0;
    if (length === 0) return { name: labels.join(".").toLowerCase(), end: offset + 1 };
    labels.push(new TextDecoder().decode(message.slice(offset + 1, offset + 1 + length)));
    offset += 1 + length;
  }
}

function encodeName(name: string): number[] {
  const bytes: number[] = [];
  for (const label of name.replace(/\.$/, "").split(".")) {
    const encoded = new TextEncoder().encode(label);
    bytes.push(encoded.length, ...encoded);
  }
  bytes.push(0);
  return bytes;
}

function rdata(type: RecordType, value: string): number[] {
  if (type === "A") return value.split(".").map(Number);
  if (type === "AAAA") {
    const [head = "", tail = ""] = value.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
    return groups.flatMap((group) => {
      const number = Number.parseInt(group || "0", 16);
      return [number >> 8, number & 0xff];
    });
  }
  return encodeName(value);
}

/** The one thing kept from the socket: its port and a way to close it. */
interface Listening {
  port: number;
  close(): void;
}

export class FakeDns {
  readonly #records = new Map<string, string[]>();
  readonly #socket: Listening;
  /** Questions asked, newest last ("A *.x" form), for a test that wants to see them. */
  readonly asked: string[] = [];

  private constructor(socket: Listening) {
    this.#socket = socket;
  }

  static async start(): Promise<FakeDns> {
    let self: FakeDns | null = null;
    const socket = await Bun.udpSocket({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(sock, data, port, address) {
          const answer = self?.answer(new Uint8Array(data));
          if (answer) sock.send(answer, port, address);
        },
      },
    });
    self = new FakeDns(socket);
    return self;
  }

  /** "127.0.0.1:<port>", for NEARZERO_DNS_RESOLVERS. */
  get address(): string {
    return `127.0.0.1:${this.#socket.port}`;
  }

  set(name: string, type: RecordType, values: string[]): void {
    this.#records.set(`${type} ${name.toLowerCase()}`, values);
  }

  remove(name: string, type: RecordType): void {
    this.#records.delete(`${type} ${name.toLowerCase()}`);
  }

  /** The values for a name: exact first, then the closest `*.` wildcard above it. */
  lookup(name: string, type: RecordType): string[] | null {
    const exact = this.#records.get(`${type} ${name}`);
    if (exact) return exact;
    const labels = name.split(".");
    for (let start = 1; start < labels.length; start++) {
      const wildcard = this.#records.get(`${type} *.${labels.slice(start).join(".")}`);
      if (wildcard) return wildcard;
    }
    return null;
  }

  /** Whether any record exists at or under a name (so "no data" isn't "no such name"). */
  #exists(name: string): boolean {
    for (const key of this.#records.keys()) {
      const owner = key.slice(key.indexOf(" ") + 1);
      if (owner === name || owner.endsWith(`.${name}`)) return true;
      if (owner.startsWith("*.") && name.endsWith(owner.slice(1))) return true;
    }
    return false;
  }

  answer(query: Uint8Array): Uint8Array | null {
    if (query.length < 12) return null;
    const count = (query[4] ?? 0) * 256 + (query[5] ?? 0);
    if (count !== 1) return null;
    const { name, end } = readName(query, 12);
    const typeCode = (query[end] ?? 0) * 256 + (query[end + 1] ?? 0);
    const type = TYPES[typeCode];
    this.asked.push(`${type ?? typeCode} ${name}`);
    const values = type ? this.lookup(name, type) : null;
    const known = values !== null || this.#exists(name);
    const question = Array.from(query.slice(12, end + 4));
    const answers: number[] = [];
    for (const value of values ?? []) {
      const data = rdata(type as RecordType, value);
      answers.push(0xc0, 0x0c);
      answers.push(typeCode >> 8, typeCode & 0xff, 0, 1);
      answers.push(0, 0, 0, 30);
      answers.push(data.length >> 8, data.length & 0xff, ...data);
    }
    const recursion = (query[2] ?? 0) & 0x01;
    const rcode = known ? 0 : 3;
    const header = [
      query[0] ?? 0,
      query[1] ?? 0,
      0x80 | 0x04 | recursion,
      0x80 | rcode,
      0,
      1,
      0,
      (values ?? []).length,
      0,
      0,
      0,
      0,
    ];
    return Uint8Array.from([...header, ...question, ...answers]);
  }

  stop(): void {
    this.#socket.close();
  }
}
