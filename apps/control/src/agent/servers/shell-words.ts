/**
 * A small shell lexer for classifying commands the Agent wants to run (spec 34.2). It splits a
 * command into simple commands (segments) the way sh would, keeping quotes in mind, and notes
 * everything that makes a command more than a plain look: substitutions, subshells, here-docs,
 * redirections and background jobs. It never runs or expands anything; anything it can't follow
 * makes the command count as a change, never as a read.
 */

export interface Redirect {
  /** ">", ">>", "<", "&>", ">&", "<&", ">|", "<<", "<<<" (without a leading descriptor). */
  op: string;
  /** The file or descriptor after it, unquoted. */
  target: string;
}

export interface Segment {
  /** Words with quotes removed; `$NAME` stays as written. */
  words: string[];
  redirects: Redirect[];
  /** Ends with "|": its output goes to the next segment. */
  pipesOut: boolean;
  /** Ends with "&": runs in the background. */
  background: boolean;
}

export interface Lexed {
  segments: Segment[];
  /** `$(…)`, backticks, `<(…)` or `>(…)` somewhere outside single quotes. */
  substitution: boolean;
  /** An unquoted `(`, `)`, `{` or `}` word: a subshell, a group or a function. */
  grouping: boolean;
  /** Quotes that never close: the command can't be read reliably. */
  unbalanced: boolean;
}

const OPERATOR_CHARS = new Set([";", "&", "|", "\n"]);

export function lexShell(command: string): Lexed {
  const segments: Segment[] = [];
  let words: string[] = [];
  let redirects: Redirect[] = [];
  let word = "";
  let inWord = false;
  let pendingRedirect: string | null = null;
  let substitution = false;
  let grouping = false;
  let unbalanced = false;

  const endWord = () => {
    if (!inWord) return;
    if (pendingRedirect !== null) {
      redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = null;
    } else if (["(", ")", "{", "}"].includes(word) && words.length === 0) {
      grouping = true;
    } else {
      words.push(word);
    }
    word = "";
    inWord = false;
  };
  const endSegment = (pipesOut: boolean, background: boolean) => {
    endWord();
    if (pendingRedirect !== null) {
      // A redirection with nothing after it: sh would refuse it; treat it as unreadable.
      unbalanced = true;
      pendingRedirect = null;
    }
    if (words.length > 0 || redirects.length > 0) {
      segments.push({ words, redirects, pipesOut, background });
    } else if (background || pipesOut) {
      unbalanced = true;
    }
    words = [];
    redirects = [];
  };

  let i = 0;
  while (i < command.length) {
    const c = command[i] as string;
    const next = command[i + 1];
    if (c === "\\") {
      if (next === "\n") {
        i += 2;
        continue;
      }
      word += next ?? "";
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) {
        unbalanced = true;
        word += command.slice(i + 1);
        inWord = true;
        break;
      }
      word += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let text = "";
      let closed = false;
      while (j < command.length) {
        const d = command[j] as string;
        if (d === "\\" && j + 1 < command.length) {
          const escaped = command[j + 1] as string;
          text += ['"', "\\", "$", "`", "\n"].includes(escaped) ? escaped : `\\${escaped}`;
          j += 2;
          continue;
        }
        if (d === '"') {
          closed = true;
          break;
        }
        if (d === "`" || (d === "$" && command[j + 1] === "(")) substitution = true;
        text += d;
        j++;
      }
      if (!closed) unbalanced = true;
      word += text;
      inWord = true;
      i = closed ? j + 1 : command.length;
      continue;
    }
    if (c === "`") {
      substitution = true;
      word += c;
      inWord = true;
      i++;
      continue;
    }
    if (c === "$" && next === "(") {
      substitution = true;
      word += c;
      inWord = true;
      i++;
      continue;
    }
    if ((c === "<" || c === ">") && next === "(") {
      substitution = true;
      endWord();
      i += 2;
      continue;
    }
    if (c === "#" && !inWord) {
      // A comment runs to the end of the line.
      const newline = command.indexOf("\n", i);
      i = newline === -1 ? command.length : newline;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      grouping = true;
      endWord();
      i++;
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && next === ">")) {
      // A descriptor number written right before it (2>, 1>>) belongs to the redirection.
      if (inWord && /^\d+$/.test(word) && pendingRedirect === null) {
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      let op = c;
      let j = i + 1;
      if (c === "&") {
        op = "&>";
        j = i + 2;
        if (command[j] === ">") {
          op = "&>>";
          j++;
        }
      } else if (c === ">") {
        if (command[j] === ">") {
          op = ">>";
          j++;
        } else if (command[j] === "&") {
          op = ">&";
          j++;
        } else if (command[j] === "|") {
          op = ">|";
          j++;
        }
      } else if (c === "<") {
        if (command[j] === "<") {
          op = "<<";
          j++;
          if (command[j] === "<") {
            op = "<<<";
            j++;
          } else if (command[j] === "-") {
            j++;
          }
        } else if (command[j] === "&") {
          op = "<&";
          j++;
        } else if (command[j] === ">") {
          op = "<>";
          j++;
        }
      }
      pendingRedirect = op;
      i = j;
      continue;
    }
    if (OPERATOR_CHARS.has(c)) {
      if (c === "|") {
        const or = next === "|";
        endSegment(!or, false);
        i += or ? 2 : next === "&" ? 2 : 1;
        continue;
      }
      if (c === "&") {
        const and = next === "&";
        endSegment(false, !and);
        i += and ? 2 : 1;
        continue;
      }
      endSegment(false, false);
      i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  endSegment(false, false);
  return { segments, substitution, grouping, unbalanced };
}
