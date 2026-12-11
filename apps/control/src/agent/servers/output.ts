import { redactOutput } from "../redact.ts";

/**
 * How command output reaches the model and the step row (spec 34.2): secrets hidden first, then
 * long output cut to its start and its end at line breaks, so a secret is never split in half and
 * the error at the bottom stays; then wrapped as untrusted data from that server.
 */

/** What the model reads of one command's output. */
export const OUTPUT_FOR_MODEL = { head: 3_000, tail: 7_000 } as const;
/** What the step row shows. */
export const OUTPUT_FOR_STEP = { head: 1_500, tail: 4_000 } as const;

/** Keeps the first `head` and last `tail` characters, cut at line breaks, saying what was cut. */
export function clipMiddle(text: string, limits: { head: number; tail: number }): string {
  if (text.length <= limits.head + limits.tail) return text;
  let headEnd = text.lastIndexOf("\n", limits.head);
  if (headEnd < limits.head / 3) headEnd = limits.head;
  let tailStart = text.indexOf("\n", text.length - limits.tail);
  if (tailStart === -1 || tailStart > text.length - limits.tail / 3)
    tailStart = text.length - limits.tail;
  else tailStart += 1;
  const cut = tailStart - headEnd;
  return `${text.slice(0, headEnd)}\n[… ${cut.toLocaleString("en-US")} characters cut …]\n${text.slice(tailStart)}`;
}

/** Output a server sent can't close the wrapper it is shown in. */
function neutralize(text: string): string {
  return text.replace(/<\/?\s*untrusted_data[^>]*>/gi, "[tag removed]");
}

export function wrapUntrusted(source: string, text: string): string {
  return `<untrusted_data source="${source.replace(/["<>]/g, "")}">\n${neutralize(text)}\n</untrusted_data>`;
}

/** The output with secrets hidden, cut for the model or the step row. */
export function shownOutput(raw: string, limits: { head: number; tail: number }): string {
  return clipMiddle(redactOutput(raw.replace(/\r\n/g, "\n")), limits);
}
