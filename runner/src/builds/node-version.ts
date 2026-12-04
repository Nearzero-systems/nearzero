/**
 * Builds that fail because of their Node.js version (spec 32.15, 30b R2-08). A Railpack or
 * Nixpacks build whose package manager, or Next.js, stops because the Node.js it runs on is older
 * than the project or one of its packages needs is tried once more with the next Node.js major
 * the builder supports, set through the builder's own version variable, and the log says so.
 *
 * Only the messages below count, and only as errors (npm's EBADENGINE warning, printed when
 * engine-strict is off, never does): a compile error, a failing test or anything else is never
 * tried again. The person's own choice wins: when the service's variables set the builder's
 * version variable, nothing is retried.
 */

/** The builders whose Node.js version Nearzero can choose, through their documented variable. */
export type NodeBuilder = "railpack" | "nixpacks";

/**
 * The Node.js majors each builder installs, as their documentation lists them: Nixpacks 1.41
 * offers 16 to 23 (only a major can be given), Railpack installs any release through mise. Only
 * long-term-support lines are picked.
 */
export const NODE_BUILDERS: Record<NodeBuilder, { variable: string; majors: readonly number[] }> = {
  nixpacks: { variable: "NIXPACKS_NODE_VERSION", majors: [16, 18, 20, 22] },
  railpack: { variable: "RAILPACK_NODE_VERSION", majors: [18, 20, 22, 24] },
};

export function isNodeBuilder(builder: string): builder is NodeBuilder {
  return builder === "railpack" || builder === "nixpacks";
}

/** What a failing build said about its Node.js version. */
export interface NodeVersionFailure {
  /** Who said so: "npm", "Yarn", "pnpm" or "Next.js". */
  tool: string;
  /** The Node.js version the build ran on, like "18.20.4". */
  found: string;
  /** The versions asked for, as printed, like ">=20" or "^20.19.0 || >=22.12.0". */
  wanted: string;
}

const VERSION = String.raw`v?(\d+\.\d+\.\d+)`;

/** "v18.20.4" → "18.20.4"; ">= v16.14.0" → ">= 16.14.0". */
function plain(text: string): string {
  return text.trim().replace(/(^|[\s=<>^~|])v(?=\d)/g, "$1");
}

/** The node entry of npm's `Required: {...}` / `Actual: {...}` objects. */
function npmNode(json: string): string | null {
  try {
    const value = (JSON.parse(json) as Record<string, unknown>).node;
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Each recognised message, matched anywhere in a line (BuildKit puts "#12 3.456 " in front of a
 * step's output). Every one is the tool stopping, not a warning.
 */
const RECOGNISERS: ((text: string) => NodeVersionFailure | null)[] = [
  // npm with engine-strict (npm 7 and later; "npm ERR!" before npm 10, "npm error" since):
  //   npm error code EBADENGINE
  //   npm error notsup Required: {"node":">=20"}
  //   npm error notsup Actual:   {"npm":"10.8.2","node":"v18.20.4"}
  (text) => {
    if (!/npm (?:ERR!|error) code EBADENGINE\b/.test(text)) return null;
    const required = /npm (?:ERR!|error) notsup Required: (\{.*\})/.exec(text)?.[1];
    const actual = /npm (?:ERR!|error) notsup Actual: +(\{.*\})/.exec(text)?.[1];
    const wanted = required ? npmNode(required) : null;
    const found = actual ? npmNode(actual) : null;
    // An npm version requirement alone isn't the Node.js version's doing.
    if (!wanted || !found || !new RegExp(`^${VERSION}$`).test(found)) return null;
    return { tool: "npm", found: plain(found), wanted: plain(wanted) };
  },
  // Yarn 1:
  //   error vite@7.0.0: The engine "node" is incompatible with this module. Expected version "^20.19.0 || >=22.12.0". Got "18.20.4"
  //   error Found incompatible module.
  (text) => {
    if (!/error Found incompatible module/.test(text)) return null;
    const match = new RegExp(
      String.raw`error \S+: The engine "node" is incompatible with this module\. Expected version "([^"]+)"\. Got "${VERSION}"`,
    ).exec(text);
    return match
      ? { tool: "Yarn", found: match[2] as string, wanted: plain(match[1] as string) }
      : null;
  },
  // Yarn 2 and later, checking the Node.js it runs on:
  //   Usage Error: This tool requires a Node version compatible with >=18.12.0 (got 16.20.2). Upgrade Node, or set `YARN_IGNORE_NODE=1` in your environment.
  (text) => {
    const match = new RegExp(
      String.raw`This tool requires a Node version compatible with (\S+) \(got ${VERSION}\)`,
    ).exec(text);
    return match
      ? { tool: "Yarn", found: match[2] as string, wanted: plain(match[1] as string) }
      : null;
  },
  // pnpm, for a package's engines.node:
  //    ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)
  //   Your Node version is incompatible with "next@16.0.0".
  //   Expected version: >=20.9.0
  //   Got: v18.20.4
  (text) => {
    if (!/ERR_PNPM_UNSUPPORTED_ENGINE/.test(text)) return null;
    if (!/Your Node version is incompatible with/.test(text)) return null;
    const wanted = /Expected version: (.+)/.exec(text)?.[1];
    const found = new RegExp(`Got: ${VERSION}`).exec(text)?.[1];
    return wanted && found ? { tool: "pnpm", found, wanted: plain(wanted) } : null;
  },
  // pnpm itself, too new for the Node.js it runs on:
  //   ERROR: This version of pnpm requires at least Node.js v18.12
  //   The current version of Node.js is v16.20.2
  (text) => {
    const wanted = /This version of pnpm requires at least Node\.js v?(\d+(?:\.\d+){0,2})/.exec(
      text,
    )?.[1];
    const found = new RegExp(`The current version of Node\\.js is ${VERSION}`).exec(text)?.[1];
    return wanted && found ? { tool: "pnpm", found, wanted: `>=${wanted}` } : null;
  },
  // Next.js, which stops before building on a Node.js it doesn't support:
  //   You are using Node.js 18.17.0. For Next.js, Node.js version "^18.18.0 || ^19.8.0 || >= 20.0.0" is required.
  //   You are using Node.js 16.13.0. For Next.js, Node.js version >= v16.14.0 is required.
  (text) => {
    const match = new RegExp(
      String.raw`You are using Node\.js ${VERSION}\. For Next\.js, Node\.js version "?([^"\n]+?)"? is required\.`,
    ).exec(text);
    return match
      ? { tool: "Next.js", found: match[1] as string, wanted: plain(match[2] as string) }
      : null;
  },
];

/** How much of the end of the output is read: the failing step and BuildKit's summary of it. */
const TAIL_LINES = 400;

/** The Node.js version failure a build's output ends with, or null for any other failure. */
export function nodeVersionFailure(output: string): NodeVersionFailure | null {
  const tail = output.split("\n").slice(-TAIL_LINES).join("\n");
  for (const recognise of RECOGNISERS) {
    const found = recognise(tail);
    if (found) return found;
  }
  return null;
}

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

/** Whether a version range can be read at all: some Node.js release meets it. */
function readable(range: string): boolean {
  for (let major = 0; major <= 40; major++) {
    if (satisfies(`${major}.0.0`, range) || meets(major, range)) return true;
  }
  return false;
}

/** Whether the newest release of a major, which is what a builder installs, meets a range. */
function meets(major: number, range: string): boolean {
  return satisfies(`${major}.99.99`, range);
}

export type NodeRetry =
  | { kind: "retry"; variable: string; major: number; failure: NodeVersionFailure }
  /** The person set the builder's variable: their choice stands. */
  | { kind: "theirs"; variable: string; failure: NodeVersionFailure }
  /** No newer major the builder supports would do. */
  | { kind: "none"; failure: NodeVersionFailure };

/**
 * What to do about a failed build of `builder` with this output: retry once with the next
 * supported Node.js major above the one it ran on (the first that meets what was asked for, when
 * that can be read), or say why not. Null when the failure isn't about the Node.js version, or
 * the builder's Node.js can't be chosen.
 */
export function nodeRetryFor(
  builder: string,
  output: string,
  variables: Readonly<Record<string, string>>,
): NodeRetry | null {
  if (!isNodeBuilder(builder)) return null;
  const failure = nodeVersionFailure(output);
  if (!failure) return null;
  const { variable, majors } = NODE_BUILDERS[builder];
  if (Object.hasOwn(variables, variable)) return { kind: "theirs", variable, failure };
  const current = Number(failure.found.split(".")[0]);
  const higher = majors.filter((major) => major > current);
  const major = readable(failure.wanted)
    ? higher.find((candidate) => meets(candidate, failure.wanted))
    : higher[0];
  return major === undefined
    ? { kind: "none", failure }
    : { kind: "retry", variable, major, failure };
}

/** "npm needs Node.js >=20, and the build ran on 18.20.4" */
export function failureWords(failure: NodeVersionFailure): string {
  return `${failure.tool} needs Node.js ${failure.wanted}, and the build ran on ${failure.found}`;
}
