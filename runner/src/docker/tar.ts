/**
 * A minimal tar writer (POSIX ustar, from the format's public description) for putting a few
 * files into a container before it starts: file mounts and key files. Directories listed are
 * created with their mode and owner; files are written whole.
 */

export interface TarEntry {
  /** Relative path inside the archive, with "/" separators, no "..". */
  path: string;
  type: "file" | "directory";
  content?: Uint8Array;
  mode: number;
  uid: number;
  gid: number;
}

const BLOCK = 512;

/**
 * A number field of `width` bytes: octal digits and a NUL when they fit, otherwise GNU's
 * base-256 (the first byte's high bit set, then the value big-endian), which Docker reads too.
 * Owners from user namespaces or directory services are often too large for seven octal digits,
 * and written as octal they would run into the next field.
 */
function numeric(value: number, width: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${value} can't be written in a tar header.`);
  }
  const field = new Uint8Array(width);
  const digits = value.toString(8);
  if (digits.length <= width - 1) {
    field.set(new TextEncoder().encode(`${digits.padStart(width - 1, "0")}\0`));
    return field;
  }
  let rest = value;
  for (let index = width - 1; index >= 1; index--) {
    field[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  if (rest !== 0) throw new Error(`${value} can't be written in a tar header.`);
  field[0] = 0x80;
  return field;
}

function header(entry: TarEntry, size: number): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const encoder = new TextEncoder();
  let name =
    entry.type === "directory" && !entry.path.endsWith("/") ? `${entry.path}/` : entry.path;
  let prefix = "";
  if (encoder.encode(name).length > 100) {
    const split = name.lastIndexOf("/", name.length - 2);
    prefix = name.slice(0, split);
    name = name.slice(split + 1);
    if (encoder.encode(name).length > 100 || encoder.encode(prefix).length > 155) {
      throw new Error(`The path ${entry.path} is too long for a file mount.`);
    }
  }
  const put = (text: string, offset: number) => block.set(encoder.encode(text), offset);
  put(name, 0);
  block.set(numeric(entry.mode & 0o7777, 8), 100);
  block.set(numeric(entry.uid, 8), 108);
  block.set(numeric(entry.gid, 8), 116);
  block.set(numeric(size, 12), 124);
  block.set(numeric(Math.floor(Date.now() / 1000), 12), 136);
  put("        ", 148);
  put(entry.type === "directory" ? "5" : "0", 156);
  put("ustar\u000000", 257);
  put(prefix, 345);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

export function createTar(entries: readonly TarEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const content = entry.type === "file" ? (entry.content ?? new Uint8Array()) : new Uint8Array();
    parts.push(header(entry, content.length));
    if (content.length > 0) {
      parts.push(content);
      const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
      if (padding) parts.push(new Uint8Array(padding));
    }
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
