import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Spec 21.9a, principle 1: nothing has a shadow, in any theme or state (owner's request again,
 * 2026-12-15). The browser's own tooltip has one, so titles show as the console's flat hover tips
 * (client/hover-tips.ts), and the sidebar's links name themselves that way only in the rail.
 */

const SRC = join(import.meta.dir, "..", "src");

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else if (/\.(css|astro|tsx?)$/.test(name)) out.push(path);
  }
  return out;
}

/** The text without comments, so a comment saying "no shadow" doesn't count. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("no shadows anywhere (spec 21.9a)", () => {
  test("no box, text or drop shadow in any style, component or script", () => {
    const found: string[] = [];
    for (const file of files(SRC)) {
      const text = code(readFileSync(file, "utf8"));
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        if (
          /box-shadow\s*:(?!\s*none\b)|text-shadow\s*:(?!\s*none\b)|drop-shadow\(|boxShadow/.test(
            line,
          )
        ) {
          found.push(`${file.slice(SRC.length + 1)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(found).toEqual([]);
  });

  test("the Agent's message box is flat, focused or not", () => {
    const css = readFileSync(join(SRC, "styles", "agent.css"), "utf8");
    const composer = code(css).match(/\.nz-composer\s*\{[^}]*\}/)?.[0] ?? "";
    expect(composer).toContain("border:");
    expect(composer).not.toContain("shadow");
  });

  test("titles show as flat hover tips, and sidebar links only name themselves in the rail", () => {
    const boot = readFileSync(join(SRC, "client", "boot.ts"), "utf8");
    expect(boot).toContain("initHoverTips();");
    const tips = readFileSync(join(SRC, "styles", "components.css"), "utf8");
    const rule = code(tips).match(/\.nz-hover-tip\s*\{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("border: 1px solid");
    expect(rule).toContain("pointer-events: none");
    const nav = readFileSync(join(SRC, "components", "shell", "NavList.astro"), "utf8");
    expect(nav).not.toMatch(/\btitle=\{item\.label\}/);
    expect(nav).toContain("data-nav-tip={item.label}");
    const script = readFileSync(join(SRC, "client", "hover-tips.ts"), "utf8");
    expect(script).toContain(".nz-nav[data-state='closed'] [data-nav-tip]");
  });

  test("a project's Logs and the log panel have no Follow", () => {
    const logs = readFileSync(join(SRC, "components", "logs", "ProjectLogs.astro"), "utf8");
    expect(logs).not.toContain("<span>Follow</span>");
    expect(logs).not.toContain('name="follow"');
    const panel = readFileSync(join(SRC, "components", "services", "LogsPanel.astro"), "utf8");
    expect(panel).not.toContain("data-logs-follow");
    const analytics = readFileSync(join(SRC, "client", "analytics.ts"), "utf8");
    expect(analytics).not.toContain("data-logs-follow-requests");
  });
});
