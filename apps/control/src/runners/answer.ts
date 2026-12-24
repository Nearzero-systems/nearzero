import { AppError } from "@nearzero/shared";
import type { z } from "zod";

/**
 * A runner's answer, checked. A runner of another version can answer in a shape this one doesn't
 * know, for the minutes between an upgrade and its own update (spec 32.25): the person reads what
 * that means, never the checker's own words.
 */
export function readAnswer<T extends z.ZodType>(schema: T, answer: unknown): z.output<T> {
  const read = schema.safeParse(answer);
  if (read.success) return read.data;
  throw new AppError(
    "unavailable",
    "The server's runner answered in a way Nearzero doesn't know. It updates itself after an upgrade: try again in a few minutes.",
  );
}
