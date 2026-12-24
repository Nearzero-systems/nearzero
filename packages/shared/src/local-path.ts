/**
 * A path on this console that is safe to send someone to: it starts with one slash, never
 * names another host, and holds only plain path and query characters.
 */
export function safeLocalPath(value: string | null | undefined): string | null {
  if (!value || value.length > 600) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  if (!/^\/[\w\-./~%?=&+]*$/.test(value)) return null;
  // Never back to the forms that sent them here.
  if (/^\/(sign-in|sign-up|sign-out)(\/|\?|$)/.test(value)) return null;
  return value;
}
