import { shellTokens } from "../lib/shell-tokens.ts";

/**
 * Fills `target` with `command`, coloured (spec 45.5). Built from text nodes only, never HTML, and
 * the text is exactly `command`, so it always matches what Copy puts on the clipboard.
 */
export function paintCommand(target: HTMLElement, command: string): void {
  target.replaceChildren(
    ...shellTokens(command).map((token) => {
      if (token.kind === "text") return document.createTextNode(token.text);
      const span = document.createElement("span");
      span.className = `nz-cmd-${token.kind}`;
      span.textContent = token.text;
      return span;
    }),
  );
}
