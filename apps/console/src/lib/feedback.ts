/**
 * Where the Feedback dialog leads (spec 50.18): an email to write or a GitHub issue to post, with
 * the person's words and their Nearzero version filled in. They read it and send it themselves.
 */

/** The message as it is sent: the person's words, then the version they run. */
export function feedbackBody(message: string, version: string): string {
  return `${message.trim()}\n\nNearzero ${version}`;
}

/** The first line, cut at a word so a title stays short. */
export function feedbackTitle(message: string): string {
  const line = message.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (line.length <= 70) return line;
  const cut = line.slice(0, 70);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// encodeURIComponent, not URLSearchParams: email apps read "+" as a plus sign, not a space.
export function feedbackMailto(email: string, message: string, version: string): string {
  const body = feedbackBody(message, version).replace(/\r?\n/g, "\r\n");
  return `mailto:${email}?subject=${encodeURIComponent("Nearzero feedback")}&body=${encodeURIComponent(body)}`;
}

export function feedbackIssue(issues: string, message: string, version: string): string {
  return `${issues}?title=${encodeURIComponent(feedbackTitle(message))}&body=${encodeURIComponent(feedbackBody(message, version))}`;
}
