import type { Redactor } from "../access/redact.ts";

/**
 * Links in a shared chat (spec 32.23a): a link to something the viewer wasn't given, such as a
 * hidden service's hostname or a console page of a project they weren't given, isn't shown as
 * a link to them. What it said stays as words and is redacted like any other.
 */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Every form of link the chat draws, in the order they stand: a Markdown link or picture
 * ([words](address), ![words](address)), an <address> autolink, and a bare web address, which
 * the chat's Markdown turns into a link by itself.
 */
const LINK =
  /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)|<((?:https?:\/\/|mailto:)[^>\s]+)>|((?:https?:\/\/|www\.)[^\s<>()[\]"'`]+)/gi;

/** An address kept as words: without the start that would make the chat draw it as a link. */
function asWords(address: string): string {
  return address.replace(/^(?:https?:\/\/|mailto:)/i, "").replace(/^www\./i, "");
}

/**
 * `redact` that first turns links to what the viewer wasn't given into words. A link is to
 * something not given when its address names something the redaction takes out (a hostname, a
 * server's name or address), or holds the id of something the viewer wasn't given (a page in
 * the console).
 */
export function linkRedactor(redact: Redactor, hiddenIds: ReadonlySet<string>): Redactor {
  const hides = (address: string): boolean =>
    redact(address) !== address ||
    [...address.matchAll(UUID)].some((match) => hiddenIds.has(match[0].toLowerCase()));
  return (text) => {
    if (text === "") return text;
    const unlinked = text.replace(
      LINK,
      (
        whole: string,
        _picture: string | undefined,
        words: string | undefined,
        address: string | undefined,
        angled: string | undefined,
        bare: string | undefined,
      ) => {
        if (angled !== undefined) return hides(angled) ? asWords(angled) : whole;
        if (bare !== undefined) return hides(bare) ? asWords(bare) : whole;
        return hides(address ?? "") ? (words ?? "") : whole;
      },
    );
    return redact(unlinked);
  };
}
