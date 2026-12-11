/**
 * Number fields in forms (spec 32.29d). A form field marked `data-json="number"` is sent as a
 * number (client/api.ts), a field marked `data-port` is checked as a port before it is sent
 * (client/forms.ts), and one marked `data-whole="<message>"` as a whole number within its own
 * `min` and `max` ("Versions kept for rollback", 33.2a).
 *
 * An empty field still sends null, which some fields mean as "automatic" (the service port) or
 * "none" (keep every backup). Anything else that isn't a plain number is sent as typed, so the API
 * refuses it under the field; it never becomes null, which once turned "8O80" into "automatic".
 */

export const PORT_RANGE_MESSAGE = "Enter a port from 1 to 65535.";

/** Digits with an optional sign and decimal part: what a person types as a number. */
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * What a number field sends, from its trimmed text: null when empty, the number when the text is
 * one, else the text itself. `unreadable` is a number input the browser couldn't read ("1e",
 * whose value it reports as empty): its empty text is sent, not null.
 */
export function jsonNumber(text: string, unreadable = false): number | string | null {
  if (text === "") return unreadable ? "" : null;
  return DECIMAL.test(text) ? Number(text) : text;
}

/** A port field's problem: none when empty or a whole number from 1 to 65535. */
export function portFieldProblem(text: string, unreadable = false): string | null {
  const value = text.trim();
  if (unreadable) return PORT_RANGE_MESSAGE;
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return PORT_RANGE_MESSAGE;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? null : PORT_RANGE_MESSAGE;
}

/**
 * A whole-number field's check (`data-whole`): true for a whole number from `min` to `max`.
 * Empty fails too, since such a field always holds a value; so does text the browser couldn't
 * read, and a decimal ("2.5").
 */
export function wholeNumberInRange(
  text: string,
  min: number,
  max: number,
  unreadable = false,
): boolean {
  const value = text.trim();
  if (unreadable || !/^\d+$/.test(value)) return false;
  const number = Number(value);
  return number >= min && number <= max;
}
