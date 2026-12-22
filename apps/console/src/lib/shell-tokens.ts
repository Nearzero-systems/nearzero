/**
 * Colours for a shell command shown to be copied and run (spec 45.5): the program, its flags, quoted
 * text, numbers, variables and the operators between commands. Display only: the pieces join back
 * into exactly the command given, so what is shown is always what Copy puts on the clipboard.
 */
export type ShellTokenKind =
  | "command"
  | "flag"
  | "string"
  | "number"
  | "variable"
  | "operator"
  | "comment"
  | "text";

export interface ShellToken {
  kind: ShellTokenKind;
  text: string;
}

// Longest first. `2>&1` needs no file after it; the other redirections name one.
const OPERATORS = ["2>&1", "&&", "||", ">>", "2>", "&>", ">&", "|", ";", "&", ">", "<", "(", ")"];
const REDIRECTS = new Set([">>", "2>", "&>", ">&", ">", "<"]);
// Words after which the next word is still the program being run, as in `sudo nearzero status`.
const PREFIXES = new Set(["sudo", "env", "exec", "nohup", "time"]);

export function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const push = (kind: ShellTokenKind, text: string) => {
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && (kind === "text" || kind === "string")) last.text += text;
    else tokens.push({ kind, text });
  };
  // Expecting a program: at the start, after an operator that starts a new command, after sudo.
  let expectCommand = true;
  // The word after a redirection names a file, not a program.
  let afterRedirect = false;
  let i = 0;
  while (i < command.length) {
    const rest = command.slice(i);
    const space = /^\s+/.exec(rest);
    if (space) {
      push("text", space[0]);
      i += space[0].length;
      // A new line starts a new command.
      if (space[0].includes("\n")) {
        expectCommand = true;
        afterRedirect = false;
      }
      continue;
    }
    // A line that goes on below (`\` at the end) is spacing, not text.
    if (rest.startsWith("\\\n")) {
      push("text", "\\\n");
      i += 2;
      continue;
    }
    if (rest.startsWith("#")) {
      const comment = /^#[^\n]*/.exec(rest)?.[0] ?? "#";
      push("comment", comment);
      i += comment.length;
      continue;
    }
    const operator = OPERATORS.find((op) => rest.startsWith(op));
    if (operator) {
      push("operator", operator);
      i += operator.length;
      afterRedirect = REDIRECTS.has(operator);
      expectCommand = !afterRedirect && operator !== ")" && operator !== "2>&1";
      continue;
    }
    // One shell word: unquoted runs, '…' and "…" pieces and \x escapes, up to a space or operator.
    const pieces: ShellToken[] = [];
    let word = "";
    while (i < command.length) {
      const ch = command[i] as string;
      if (/\s/.test(ch) || OPERATORS.some((op) => command.startsWith(op, i))) break;
      if (ch === "'" || ch === '"') {
        let end = i + 1;
        while (end < command.length && command[end] !== ch) {
          if (ch === '"' && command[end] === "\\") end += 1;
          end += 1;
        }
        const quoted = command.slice(i, Math.min(end + 1, command.length));
        pieces.push({ kind: "string", text: quoted });
        word += quoted;
        i += quoted.length;
        continue;
      }
      if (ch === "\\" && command[i + 1] === "\n") break;
      if (ch === "\\") {
        const escaped = command.slice(i, i + 2);
        pieces.push({ kind: "string", text: escaped });
        word += escaped;
        i += escaped.length;
        continue;
      }
      const run = /^[^\s'"\\]+/.exec(command.slice(i))?.[0] ?? ch;
      // Stop the run at an operator inside it (`a&&b`).
      let cut = run.length;
      for (const op of OPERATORS) {
        const at = run.indexOf(op);
        if (at >= 0 && at < cut) cut = at;
      }
      const piece = run.slice(0, Math.max(cut, 1));
      pieces.push({ kind: "text", text: piece });
      word += piece;
      i += piece.length;
    }
    const plain = pieces.every((piece) => piece.kind === "text");
    let kind: ShellTokenKind = "text";
    if (plain && afterRedirect) kind = "text";
    else if (plain && expectCommand) kind = "command";
    else if (plain && /^--?[A-Za-z0-9]/.test(word)) kind = "flag";
    else if (plain && /^\d+$/.test(word)) kind = "number";
    else if (plain && /^\$[A-Za-z_{]/.test(word)) kind = "variable";
    if (plain || kind !== "text") push(kind, word);
    else for (const piece of pieces) push(piece.kind, piece.text);
    if (afterRedirect) afterRedirect = false;
    else if (expectCommand) expectCommand = plain && PREFIXES.has(word);
  }
  return tokens;
}
