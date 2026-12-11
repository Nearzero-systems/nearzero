/**
 * A DNS server for one test, answering A questions from `records` (TTL 300). A name it doesn't
 * have is NXDOMAIN with the zone's SOA, minimum 1800, as Cloudflare answers: what a resolver
 * may keep as "doesn't exist" for half an hour (spec 32.35).
 */
function encodeName(name: string): number[] {
  const bytes: number[] = [];
  for (const label of name.split(".")) bytes.push(label.length, ...new TextEncoder().encode(label));
  bytes.push(0);
  return bytes;
}

const u32 = (value: number) => [
  (value >>> 24) & 255,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];

export async function tinyDns(
  zone: string,
  table: Map<string, string>,
): Promise<{ address: string; asked: string[]; close(): void }> {
  const asked: string[] = [];
  const socket = await Bun.udpSocket({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(sock, data, port, address) {
        const query = new Uint8Array(data);
        const labels: string[] = [];
        let offset = 12;
        while ((query[offset] ?? 0) > 0) {
          const length = query[offset] ?? 0;
          labels.push(new TextDecoder().decode(query.slice(offset + 1, offset + 1 + length)));
          offset += 1 + length;
        }
        const end = offset + 1;
        const name = labels.join(".").toLowerCase();
        asked.push(name);
        const type = ((query[end] ?? 0) << 8) | (query[end + 1] ?? 0);
        // Only A questions get an answer; others for a known name are "no data" (NOERROR).
        const known = table.has(name);
        const ip = type === 1 ? table.get(name) : undefined;
        // ID, flags, then 1 question and either 1 answer or 1 authority (the SOA).
        const header = [query[0] ?? 0, query[1] ?? 0, 0x81, ip || known ? 0x80 : 0x83, 0, 1];
        const counts = ip ? [0, 1, 0, 0, 0, 0] : [0, 0, 0, 1, 0, 0];
        const question = Array.from(query.slice(12, end + 4));
        let records: number[];
        if (ip) {
          records = [0xc0, 0x0c, 0, 1, 0, 1, ...u32(300), 0, 4, ...ip.split(".").map(Number)];
        } else {
          const soa = [
            ...encodeName(`ns.${zone}`),
            ...encodeName(`hostmaster.${zone}`),
            ...u32(1),
            ...u32(10_000),
            ...u32(2_400),
            ...u32(604_800),
            ...u32(1_800),
          ];
          records = [
            ...encodeName(zone),
            0,
            6,
            0,
            1,
            ...u32(1_800),
            soa.length >> 8,
            soa.length & 255,
            ...soa,
          ];
        }
        sock.send(new Uint8Array([...header, ...counts, ...question, ...records]), port, address);
      },
    },
  });
  return { address: `127.0.0.1:${socket.port}`, asked, close: () => socket.close() };
}
