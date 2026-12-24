/**
 * The address on the other end of the connection. Astro throws when it can't tell, which it can't
 * once the visitor has gone, so pages read it here: a page nobody waits for isn't an error.
 */
export function peerOf(host: { clientAddress?: string }): string | undefined {
  try {
    return host.clientAddress;
  } catch {
    return undefined;
  }
}
