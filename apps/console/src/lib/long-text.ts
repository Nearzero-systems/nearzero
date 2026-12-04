/**
 * Long values on one line (spec 32.19): a request's hostname and path, a long hostname, a client
 * address. The value is split into pieces drawn side by side; when the room runs out, the pieces
 * give way in a set order, each cut with an ellipsis, so the part that tells values apart stays
 * readable. A request keeps its hostname and the end of its file name:
 * `sp.example.in/assets/aistudio/Tum_Prem_Ho…Records_dOA98jg.mp3`.
 *
 * The cut itself is CSS (the `.nz-cut` rules in styles/m10.css): this only decides the pieces.
 * Every piece can still be cut as a last resort, so a value never draws past its box.
 */

/**
 * Which piece gives way first: 1 (the middle of a path, or of any long value), 2 (a query
 * string), 3 (the start of a long hostname), 4 (the kept end of a path or value: the file
 * name's end), 5 (the hostname, or its domain when it's long), last.
 */
export type CutOrder = 1 | 2 | 3 | 4 | 5;

export interface CutPiece {
  text: string;
  order: CutOrder;
  /** Drawn in the secondary color (a request's hostname). */
  dim?: boolean;
  /** Long enough that, cut, it always keeps room for its ellipsis. */
  long?: boolean;
}

export interface CutText {
  pieces: CutPiece[];
  /** The whole value, for the hover title, keyboard focus and Copy. */
  full: string;
}

export interface MiddleCut {
  /** Cut with an ellipsis at the room it has. */
  head: string;
  /** Kept readable after the cut; empty when the value is short enough to need no cut. */
  tail: string;
}

/** The kept end of a path: a file name's last 20 characters. */
export const PATH_KEEP = 20;
/** The kept end of a hostname: its domain, up to 24 characters. */
export const HOST_KEEP = 24;
/** The kept end of any other value (a client address). */
export const VALUE_KEEP = 12;

/** A head this many characters or longer keeps room for its ellipsis when cut. */
const LONG_HEAD = 3;

/** One line: line breaks, tabs and runs of spaces read as one space; other control characters go. */
export function oneLine(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what's removed.
  return value.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "");
}

/** Characters, not UTF-16 units, so an emoji or other astral character is never split. */
function chars(value: string): string[] {
  return Array.from(value);
}

/** Splits `value` so its last `keep` characters stay; a value that short needs no cut. */
export function middleCut(value: string, keep = VALUE_KEEP): MiddleCut {
  const list = chars(value);
  if (list.length <= keep) return { head: value, tail: "" };
  return { head: list.slice(0, -keep).join(""), tail: list.slice(-keep).join("") };
}

/**
 * A hostname keeps its domain (its last two labels, "example.com") when it has to be cut; the
 * labels before it are cut first. A short hostname is never split.
 */
export function hostCut(host: string, keep = HOST_KEEP): MiddleCut {
  const list = chars(host);
  if (list.length <= keep) return { head: host, tail: "" };
  // An IPv6 literal or an address with a port has no domain: keep its end.
  const labels = host.split(".");
  if (host.startsWith("[") || labels.length < 3) return middleCut(host, keep);
  const domain = `.${labels.slice(-2).join(".")}`;
  if (chars(domain).length > keep) return middleCut(host, keep);
  return { head: host.slice(0, host.length - domain.length), tail: domain };
}

export interface PathCut extends MiddleCut {
  /** The query string and fragment ("?…", "#…"), drawn after the kept end and cut before it. */
  rest: string;
}

/**
 * A path keeps its last segment, the file name (with its slash), or the last `keep` characters
 * of it when it's longer; the directories before it are cut from their end, so the cut sits in
 * the middle of the path. The query string is kept apart, after the file name.
 */
export function pathCut(path: string, keep = PATH_KEEP): PathCut {
  const at = path.search(/[?#]/);
  const name = at < 0 ? path : path.slice(0, at);
  const rest = at < 0 ? "" : path.slice(at);
  if (chars(name).length <= keep) return { head: name, tail: "", rest };
  // The last segment; a trailing slash belongs to it ("/docs/guide/" keeps "/guide/").
  const slash = name.lastIndexOf("/", name.length - 2);
  const segment = slash < 0 ? name : name.slice(slash);
  if (chars(segment).length > keep) return { ...middleCut(name, keep), rest };
  return { head: name.slice(0, name.length - segment.length), tail: segment, rest };
}

function piece(text: string, order: CutOrder, dim = false): CutPiece[] {
  if (!text) return [];
  const item: CutPiece = { text, order };
  if (dim) item.dim = true;
  if (order < 4 && chars(text).length >= LONG_HEAD) item.long = true;
  return [item];
}

/**
 * A request as the log's Request cell draws it: the hostname (dim), then the path. `full` is the
 * full URL when it's given (the hover title), else the hostname and path.
 */
export function requestText(host: string, path: string, full?: string): CutText {
  const h = hostCut(oneLine(host));
  const p = pathCut(oneLine(path));
  return {
    pieces: [
      ...piece(h.head, h.tail ? 3 : 5, true),
      ...piece(h.tail, 5, true),
      ...piece(p.head, p.tail ? 1 : 4),
      ...piece(p.tail, 4),
      ...piece(p.rest, 2),
    ],
    full: full ?? `${host}${path}`,
  };
}

/** A hostname alone (the Busy hosts card): its domain is kept. */
export function hostText(host: string): CutText {
  const h = hostCut(oneLine(host));
  return { pieces: [...piece(h.head, h.tail ? 3 : 5), ...piece(h.tail, 5)], full: host };
}

/** Any other long value (a client address, a user agent): its end is kept. */
export function valueText(value: string, keep = VALUE_KEEP): CutText {
  const v = middleCut(oneLine(value), keep);
  return { pieces: [...piece(v.head, v.tail ? 1 : 4), ...piece(v.tail, 4)], full: value };
}

/**
 * The full URL of a logged request, for Copy and the hover title: the scheme the router saw
 * (https when it isn't logged but TLS was used), the hostname and the path as logged, query
 * string and all. Without a hostname it's the path alone.
 */
export function requestUrl(entry: {
  host: string;
  path: string;
  fields?: Record<string, unknown>;
}): string {
  const path = entry.path || "/";
  if (!entry.host) return path;
  const logged = entry.fields?.RequestScheme;
  const scheme =
    logged === "http" || logged === "https" ? logged : entry.fields?.TLSVersion ? "https" : "http";
  return `${scheme}://${entry.host}${path.startsWith("/") ? path : `/${path}`}`;
}
