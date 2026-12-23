import { isStatusCheckAgent, type RequestEntry, userAgentOf } from "@nearzero/shared";
import type { SecretBox } from "../security/secret-box.ts";
import { hmac } from "../security/tokens.ts";

/**
 * How Nearzero knows its own status checks in a router's request log (spec 47.4): each check's
 * user agent ends in a mark made from the install's secret and the host it asks. Without it, any
 * visitor could stay out of Analytics by sending the check's user agent. A host's mark is worth
 * nothing on another host, since the app that is checked sees it.
 */

const keys = new WeakMap<SecretBox, { key: Buffer; marks: Map<string, string> }>();

export function statusCheckMark(services: { secrets: SecretBox }, host: string): string {
  let own = keys.get(services.secrets);
  if (!own) {
    own = { key: services.secrets.deriveKey("status check mark v1"), marks: new Map() };
    keys.set(services.secrets, own);
  }
  const name = host.toLowerCase();
  let mark = own.marks.get(name);
  if (!mark) {
    mark = hmac(own.key, name).toString("hex").slice(0, 20);
    if (own.marks.size >= 10_000) own.marks.clear();
    own.marks.set(name, mark);
  }
  return mark;
}

/** Whether a logged request is one of this install's own status checks. */
export function ownStatusCheck(services: {
  secrets: SecretBox;
}): (entry: Pick<RequestEntry, "host" | "fields">) => boolean {
  return (entry) => {
    const agent = userAgentOf(entry);
    return agent !== "" && isStatusCheckAgent(agent, statusCheckMark(services, entry.host));
  };
}
