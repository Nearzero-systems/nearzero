import { describe, expect, test } from "bun:test";
import { authorizeKeyCommand } from "../src/lib/servers.ts";
import { shellTokens } from "../src/lib/shell-tokens.ts";

// Plain runs hold several words and the spaces between them; list them word by word.
const shown = (command: string) =>
  shellTokens(command).flatMap((token) =>
    token.kind === "text"
      ? token.text
          .split(/\s+/)
          .filter(Boolean)
          .map((word) => `text:${word}`)
      : [`${token.kind}:${token.text}`],
  );

describe("command colours (spec 45.5)", () => {
  test("never changes a character, so Copy matches what is shown", () => {
    for (const command of [
      authorizeKeyCommand("ssh-ed25519 AAAAC3Nza maya's laptop"),
      "sudo nearzero-runner join https://console.example.com --fingerprint sha256:AbC+/=",
      "curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash",
      `echo "a \\" b" 2>&1 >> /tmp/x; (cd ~ && ls)&`,
      "unterminated 'quote",
      "",
    ]) {
      expect(
        shellTokens(command)
          .map((token) => token.text)
          .join(""),
      ).toBe(command);
    }
  });

  test("programs, flags, numbers, quoted text and operators each get their colour", () => {
    expect(shown(authorizeKeyCommand("ssh-ed25519 AAAAC3Nza maya's laptop"))).toEqual([
      "command:mkdir",
      "flag:-p",
      "text:~/.ssh",
      "operator:&&",
      "command:chmod",
      "number:700",
      "text:~/.ssh",
      "operator:&&",
      "command:touch",
      "text:~/.ssh/authorized_keys",
      "operator:&&",
      "command:chmod",
      "number:600",
      "text:~/.ssh/authorized_keys",
      "operator:&&",
      "command:grep",
      "flag:-qxF",
      "string:'ssh-ed25519 AAAAC3Nza maya'\\''s laptop'",
      "text:~/.ssh/authorized_keys",
      "operator:||",
      "command:printf",
      "string:'\\n%s\\n'",
      "string:'ssh-ed25519 AAAAC3Nza maya'\\''s laptop'",
      "operator:>>",
      "text:~/.ssh/authorized_keys",
    ]);
  });

  test("the program after sudo is a program too; a URL and a value stay plain", () => {
    expect(
      shown("sudo nearzero-runner join https://console.example.com --fingerprint sha256:AbC"),
    ).toEqual([
      "command:sudo",
      "command:nearzero-runner",
      "text:join",
      "text:https://console.example.com",
      "flag:--fingerprint",
      "text:sha256:AbC",
    ]);
    expect(shown("curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash")).toEqual([
      "command:curl",
      "flag:-fsSL",
      "text:https://cdn.nearzero.dev/install.sh",
      "operator:|",
      "command:sudo",
      "command:bash",
    ]);
    expect(shown("journalctl -u app 2>&1 | tail -n 50")).toEqual([
      "command:journalctl",
      "flag:-u",
      "text:app",
      "operator:2>&1",
      "operator:|",
      "command:tail",
      "flag:-n",
      "number:50",
    ]);
    expect(shown("echo $HOME > out.txt")).toEqual([
      "command:echo",
      "variable:$HOME",
      "operator:>",
      "text:out.txt",
    ]);
  });

  test("a script: each line is its own command, comments are dim, a \\ line goes on", () => {
    const script = "# Free some space\ndocker system prune -f \\\n  --volumes\ndf -h /";
    expect(
      shellTokens(script)
        .map((token) => token.text)
        .join(""),
    ).toBe(script);
    expect(shown(script)).toEqual([
      "comment:# Free some space",
      "command:docker",
      "text:system",
      "text:prune",
      "flag:-f",
      "text:\\",
      "flag:--volumes",
      "command:df",
      "flag:-h",
      "text:/",
    ]);
  });
});
