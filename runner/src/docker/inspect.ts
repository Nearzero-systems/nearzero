import { runCommand } from "../exec/command.ts";

/**
 * Reading what `docker … inspect` answers through the Docker CLI (spec 32.22).
 *
 * The answer is the JSON list Docker prints on standard output, read whole; never a `--format`
 * template. Docker 29 leaves empty fields out of that JSON (Docker 28 gave them as `null`), and
 * the CLI evaluates a template that names a field it can't find on its typed answer against the
 * raw JSON instead, where a left-out field fails the whole template. So:
 *
 * - a field that is missing, empty or `null` reads as "none";
 * - only Docker saying there's no such object means the object is missing;
 * - any other answer that can't be read is a {@link DockerAnswerError} that quotes Docker.
 *
 * Standard error is kept apart from standard output: it is only read to tell "no such object"
 * from other failures, and to quote Docker.
 */

export type InspectKind = "image" | "container" | "volume" | "network";

/** What Docker says when there is no such object, in Docker 28's and Docker 29's words. */
const NO_SUCH: Record<InspectKind, RegExp> = {
  image: /\bno such image\b/i,
  container: /\bno such (container|object)\b/i,
  volume: /\bno such volume\b|\bvolume \S+ not found\b/i,
  network: /\bno such network\b|\bnetwork \S+ not found\b/i,
};

/** Docker answered, but not with something that says what the object is or that it's missing. */
export class DockerAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerAnswerError";
  }
}

export interface InspectAnswer {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface InspectContext {
  env: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
}

/** A plain JSON object, as Docker describes things. */
export type Described = Record<string, unknown>;

const QUOTE_LIMIT = 400;

/** Docker's own words, on one line, from the end (where the reason is) when they are long. */
export function quoteDocker(answer: Pick<InspectAnswer, "stdout" | "stderr">): string {
  const text = (answer.stderr.trim() || answer.stdout.trim()).replace(/\s+/g, " ");
  if (text === "") return "Docker printed nothing";
  return text.length > QUOTE_LIMIT ? `…${text.slice(-QUOTE_LIMIT)}` : text;
}

function isDescribed(value: unknown): value is Described {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseList(stdout: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The object Docker described, or null when Docker said there's no such object. Anything else
 * is a DockerAnswerError that quotes Docker.
 */
export function readInspectAnswer(
  kind: InspectKind,
  reference: string,
  answer: InspectAnswer,
): Described | null {
  const list = parseList(answer.stdout);
  if (answer.exitCode === 0) {
    const first = list?.[0];
    if (isDescribed(first)) return first;
  } else if (
    answer.exitCode !== null &&
    NO_SUCH[kind].test(answer.stderr) &&
    (answer.stdout.trim() === "" || list?.length === 0)
  ) {
    return null;
  }
  const code = answer.exitCode === null ? "" : ` (exit code ${answer.exitCode})`;
  throw new DockerAnswerError(
    `Docker's answer about the ${kind} ${reference} couldn't be read${code}: "${quoteDocker(answer)}". Check that Docker works on this server (docker info), then try again.`,
  );
}

/**
 * Asks the Docker CLI about one object and reads its JSON answer: the object, or null when Docker
 * says there's no such object.
 */
export async function inspectWithCli(
  context: InspectContext,
  kind: InspectKind,
  reference: string,
): Promise<Described | null> {
  let stdout = "";
  let stderr = "";
  const timeoutMs = context.timeoutMs ?? 60_000;
  const result = await runCommand({
    argv: ["docker", kind, "inspect", reference],
    env: context.env,
    timeoutMs,
    signal: context.signal,
    onOutput: (text, stream) => {
      if (stream === "stdout") stdout += text;
      else stderr += text;
    },
  });
  if (result.cancelled) {
    throw new Error(`Cancelled while asking Docker about the ${kind} ${reference}.`);
  }
  if (result.timedOut) {
    throw new DockerAnswerError(
      `Docker didn't answer about the ${kind} ${reference} within ${Math.round(timeoutMs / 1000)} seconds. Check that Docker works on this server (docker info), then try again.`,
    );
  }
  return readInspectAnswer(kind, reference, { exitCode: result.exitCode, stdout, stderr });
}

/** A JSON object field, or null when it is missing, `null` or not an object. */
export function objectField(value: unknown, key: string): Described | null {
  if (!isDescribed(value)) return null;
  const field = value[key];
  return isDescribed(field) ? field : null;
}

/** Labels as Docker gives them (`Labels` on a volume or network, `Config.Labels` on an image or
 * container): none when the field is missing, empty or `null`. Values that aren't text are
 * left out. */
export function labelsIn(holder: unknown): Record<string, string> {
  const labels = objectField(holder, "Labels");
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** An image's or container's labels (its `Config.Labels`). */
export function configLabels(described: Described): Record<string, string> {
  return labelsIn(objectField(described, "Config"));
}

/** The ports an image declares (its `Config.ExposedPorts` keys, like "8080/tcp"). */
export function exposedPorts(image: Described): string[] {
  return Object.keys(objectField(objectField(image, "Config"), "ExposedPorts") ?? {});
}

/** A text field, or null when it is missing, empty, `null` or not text. */
export function textField(value: unknown, key: string): string | null {
  if (!isDescribed(value)) return null;
  const field = value[key];
  return typeof field === "string" && field !== "" ? field : null;
}
