/**
 * A small, strict XML reader and exclusive canonicalization, for SAML messages (spec 49.4). It
 * reads only what SAML needs and refuses the rest, because the attacks on SAML live in the
 * features: document types and entities, comments that split a name in two, processing
 * instructions, CDATA. There is one text for each element and one meaning for each name.
 */

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XmlError";
  }
}

export interface XmlAttribute {
  prefix: string;
  local: string;
  /** "" for an attribute without a prefix, which is in no namespace. */
  ns: string;
  value: string;
}

export interface XmlElement {
  prefix: string;
  local: string;
  ns: string;
  attributes: XmlAttribute[];
  /** Every prefix in scope here, "" for the default namespace. */
  scope: ReadonlyMap<string, string>;
  children: (XmlElement | string)[];
  parent: XmlElement | null;
}

export const XML_MAX_BYTES = 512 * 1024;
const MAX_DEPTH = 100;
const MAX_ELEMENTS = 20_000;
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const NAME = /[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/y;
const SPACE = /[ \t\n]*/y;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Characters XML 1.0 allows. */
function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

export interface ParseOptions {
  /** For metadata files an administrator pastes: comments and instructions are skipped over. */
  skipComments?: boolean;
}

export function parseXml(input: Uint8Array | string, options: ParseOptions = {}): XmlElement {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (bytes.length > XML_MAX_BYTES) throw new XmlError("The XML is larger than 512 KB.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new XmlError("The XML isn't UTF-8.");
  }
  // Line ends are one character before anything else is read (XML 1.0, 2.11).
  text = text.replace(/\r\n?/g, "\n");
  for (const char of text) {
    if (!isXmlChar(char.codePointAt(0) as number)) {
      throw new XmlError("The XML holds a character that isn't allowed.");
    }
  }

  let at = 0;
  let elements = 0;
  const fail = (message: string): never => {
    throw new XmlError(message);
  };
  const space = (): boolean => {
    SPACE.lastIndex = at;
    const found = SPACE.exec(text)?.[0].length ?? 0;
    at += found;
    return found > 0;
  };
  const name = (): { prefix: string; local: string } => {
    NAME.lastIndex = at;
    const found = NAME.exec(text)?.[0];
    if (!found) return fail("The XML holds a name Nearzero can't read.");
    at += found.length;
    const [first, second] = found.split(":") as [string, string | undefined];
    return second === undefined ? { prefix: "", local: first } : { prefix: first, local: second };
  };
  const decode = (raw: string): string =>
    raw.replace(/&([^;&]*)(;?)/g, (_whole, body: string, end: string) => {
      if (!end) return fail("The XML holds a lone & sign.");
      const known = ENTITIES[body];
      if (known !== undefined) return known;
      const code = /^#(\d{1,7})$/.exec(body)?.[1];
      const hex = /^#x([0-9A-Fa-f]{1,6})$/.exec(body)?.[1];
      const value = code ? Number(code) : hex ? Number.parseInt(hex, 16) : Number.NaN;
      if (!Number.isFinite(value) || !isXmlChar(value)) {
        return fail("The XML uses an entity, which isn't accepted.");
      }
      return String.fromCodePoint(value);
    });
  /** Skips comments and instructions where they are allowed; refuses them where they aren't. */
  const skipExtras = (): boolean => {
    for (const [open, close] of [
      ["<!--", "-->"],
      ["<?", "?>"],
    ] as const) {
      if (!text.startsWith(open, at)) continue;
      if (!options.skipComments) {
        return fail("The XML holds a comment or an instruction, which isn't accepted.");
      }
      const end = text.indexOf(close, at + open.length);
      if (end < 0) return fail("The XML ends in the middle.");
      at = end + close.length;
      return true;
    }
    if (text.startsWith("<!", at)) {
      return fail("The XML holds a document type or CDATA, which isn't accepted.");
    }
    return false;
  };

  if (text.startsWith("\uFEFF")) at = 1;
  if (/^<\?xml[ \t\n]/.test(text.slice(at, at + 6))) {
    const end = text.indexOf("?>", at);
    const declared = end < 0 ? null : text.slice(at, end + 2);
    if (
      !declared ||
      !/^<\?xml[ \t\n]+version[ \t\n]*=[ \t\n]*(["'])1\.0\1([ \t\n]+encoding[ \t\n]*=[ \t\n]*(["'])utf-8\3)?([ \t\n]+standalone[ \t\n]*=[ \t\n]*(["'])(yes|no)\5)?[ \t\n]*\?>$/i.test(
        declared,
      )
    ) {
      throw new XmlError("The XML must be version 1.0 in UTF-8.");
    }
    at += declared.length;
  }

  const between = (): void => {
    do space();
    while (text[at] === "<" && skipExtras());
    space();
  };

  const element = (parent: XmlElement | null): { node: XmlElement; empty: boolean } => {
    if (++elements > MAX_ELEMENTS) fail("The XML holds too many elements.");
    at += 1; // "<"
    const tag = name();
    const raw: { prefix: string; local: string; value: string }[] = [];
    let empty = false;
    for (;;) {
      const spaced = space();
      if (text.startsWith("/>", at)) {
        at += 2;
        empty = true;
        break;
      }
      if (text[at] === ">") {
        at += 1;
        break;
      }
      if (!spaced) fail("The XML isn't well formed.");
      const key = name();
      space();
      if (text[at] !== "=") fail("The XML isn't well formed.");
      at += 1;
      space();
      const quote = text[at];
      if (quote !== '"' && quote !== "'") fail("The XML isn't well formed.");
      const end = text.indexOf(quote as string, at + 1);
      if (end < 0) fail("The XML ends in the middle.");
      const value = text.slice(at + 1, end);
      if (value.includes("<")) fail("The XML isn't well formed.");
      at = end + 1;
      if (raw.some((item) => item.prefix === key.prefix && item.local === key.local)) {
        fail("The XML gives one attribute twice.");
      }
      // Line ends and tabs typed in a value read as spaces; written as references they stay.
      raw.push({ ...key, value: decode(value.replace(/[\t\n]/g, " ")) });
    }

    let scope: ReadonlyMap<string, string> = parent?.scope ?? new Map([["xml", XML_NS]]);
    const declarations = raw.filter(
      (item) => item.prefix === "xmlns" || (item.prefix === "" && item.local === "xmlns"),
    );
    if (declarations.length > 0) {
      const next = new Map(scope);
      for (const item of declarations) {
        const prefix = item.prefix === "xmlns" ? item.local : "";
        if (prefix === "xmlns" || item.value === XMLNS_NS) fail("The XML redefines xmlns.");
        if ((prefix === "xml") !== (item.value === XML_NS)) fail("The XML redefines xml.");
        if (prefix !== "" && item.value === "") fail("The XML removes a namespace prefix.");
        if (prefix === "" && item.value === "") next.delete("");
        else next.set(prefix, item.value);
      }
      scope = next;
    }
    const nsOf = (prefix: string): string =>
      scope.get(prefix) ?? fail(`The XML uses the prefix ${prefix} without declaring it.`);
    const attributes: XmlAttribute[] = raw
      .filter((item) => !declarations.includes(item))
      .map((item) => ({ ...item, ns: item.prefix ? nsOf(item.prefix) : "" }));
    const seen = new Set<string>();
    for (const item of attributes) {
      const key = `${item.ns}\n${item.local}`;
      if (seen.has(key)) fail("The XML gives one attribute twice.");
      seen.add(key);
    }
    const node: XmlElement = {
      prefix: tag.prefix,
      local: tag.local,
      ns: tag.prefix ? nsOf(tag.prefix) : (scope.get("") ?? ""),
      attributes,
      scope,
      children: [],
      parent,
    };
    return { node, empty };
  };

  between();
  if (text[at] !== "<") throw new XmlError("This isn't XML.");
  const { node: root, empty } = element(null);
  let current: XmlElement | null = empty ? null : root;
  let depth = 1;
  const addText = (value: string): void => {
    if (!current || !value) return;
    const last = current.children.length - 1;
    // One run of text is one child, also around a comment that was skipped.
    if (typeof current.children[last] === "string") current.children[last] += value;
    else current.children.push(value);
  };
  while (current) {
    const open = text.indexOf("<", at);
    if (open < 0) throw new XmlError("The XML ends in the middle.");
    const raw = text.slice(at, open);
    if (raw.includes("]]>")) fail("The XML isn't well formed.");
    addText(decode(raw));
    at = open;
    if (text.startsWith("</", at)) {
      at += 2;
      const tag = name();
      space();
      if (text[at] !== ">" || tag.prefix !== current.prefix || tag.local !== current.local) {
        fail("The XML isn't well formed.");
      }
      at += 1;
      current = current.parent;
      depth -= 1;
      continue;
    }
    if (skipExtras()) continue;
    const child = element(current);
    current.children.push(child.node);
    if (!child.empty) {
      if (++depth > MAX_DEPTH) fail("The XML is nested too deeply.");
      current = child.node;
    }
  }
  between();
  if (at !== text.length) throw new XmlError("The XML has something after its end.");
  return root;
}

// ---- Reading

export function isElement(
  node: XmlElement | string,
  ns: string,
  local: string,
): node is XmlElement {
  return typeof node !== "string" && node.ns === ns && node.local === local;
}

export function childrenOf(parent: XmlElement, ns: string, local: string): XmlElement[] {
  return parent.children.filter((child) => isElement(child, ns, local)) as XmlElement[];
}

/** The one child with this name; null when there is none, and refused when there are several. */
export function onlyChild(parent: XmlElement, ns: string, local: string): XmlElement | null {
  const found = childrenOf(parent, ns, local);
  if (found.length > 1) throw new XmlError(`The XML holds more than one ${local}.`);
  return found[0] ?? null;
}

/** An attribute without a namespace, which all of SAML's own are. */
export function attributeOf(element: XmlElement, local: string): string | null {
  return element.attributes.find((item) => item.ns === "" && item.local === local)?.value ?? null;
}

/** An element's text, which must be all it holds. */
export function textOf(element: XmlElement): string {
  if (element.children.some((child) => typeof child !== "string")) {
    throw new XmlError(`${element.local} holds more than text.`);
  }
  return element.children.join("").trim();
}

export function* everyElement(root: XmlElement): Generator<XmlElement> {
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    yield node;
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (child !== undefined && typeof child !== "string") stack.push(child);
    }
  }
}

// ---- Exclusive canonicalization (https://www.w3.org/TR/xml-exc-c14n/)

const escapeText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");

const escapeAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;")
    .replaceAll("\r", "&#xD;");

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface CanonicalOptions {
  /** An element left out: the signature inside what it signs. */
  without?: XmlElement;
  /** InclusiveNamespaces' prefix list, "#default" for the default namespace. */
  inclusivePrefixes?: readonly string[];
}

export function canonicalize(root: XmlElement, options: CanonicalOptions = {}): string {
  const inclusive = (options.inclusivePrefixes ?? []).map((item) =>
    item === "#default" ? "" : item,
  );
  const parts: string[] = [];
  const write = (node: XmlElement, rendered: ReadonlyMap<string, string>): void => {
    if (node === options.without) return;
    const tag = node.prefix ? `${node.prefix}:${node.local}` : node.local;
    const prefixes = new Set([
      node.prefix,
      ...node.attributes.map((item) => item.prefix).filter((prefix) => prefix !== ""),
      ...inclusive.filter((prefix) => prefix === "" || node.scope.has(prefix)),
    ]);
    prefixes.delete("xml");
    const now = new Map(rendered);
    parts.push("<", tag);
    for (const prefix of [...prefixes].sort(order)) {
      const uri = node.scope.get(prefix) ?? "";
      // A missing default namespace is only written where it takes an outer one away.
      if ((rendered.get(prefix) ?? "") === uri) continue;
      now.set(prefix, uri);
      parts.push(prefix ? ` xmlns:${prefix}="` : ' xmlns="', escapeAttribute(uri), '"');
    }
    for (const item of [...node.attributes].sort(
      (a, b) => order(a.ns, b.ns) || order(a.local, b.local),
    )) {
      const key = item.prefix ? `${item.prefix}:${item.local}` : item.local;
      parts.push(" ", key, '="', escapeAttribute(item.value), '"');
    }
    parts.push(">");
    for (const child of node.children) {
      if (typeof child === "string") parts.push(escapeText(child));
      else write(child, now);
    }
    parts.push("</", tag, ">");
  };
  write(root, new Map());
  return parts.join("");
}
