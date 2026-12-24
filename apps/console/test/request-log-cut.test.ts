import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CutText,
  hostCut,
  hostText,
  middleCut,
  oneLine,
  PATH_KEEP,
  pathCut,
  requestText,
  requestUrl,
  VALUE_KEEP,
  valueText,
} from "../src/lib/long-text.ts";

/**
 * Spec 32.19: in the Analytics request log a long path never spills into other columns. The
 * Request cell is one line with the hostname kept and the path cut in its middle so the file
 * name's end stays readable; the whole request shows on hover, keyboard focus and in the
 * drawer, and Copy URL copies the full URL. The same rule for long hostnames and other values.
 * The layout itself is measured in a browser by e2e/request-log.e2e.ts; these check the pieces
 * and the rules that make it.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const FILE =
  "Tum_Prem_Ho_Tum_Preet_Ho_Meri_Tum_Prem_Ho_Tum_Preet_Ho_Full_Song_With_Lyrics_From_The_Album_Radha_Krishna_Official_Video_By_Saregama_Records_dOA98jg.mp3";
const PATH = `/assets/aistudio/${FILE}`;

/** The text a line shows, in order. */
const shown = (text: CutText) => text.pieces.map((piece) => piece.text).join("");

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new RegExp(`\\n\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`).exec(
    text,
  );
  if (!found) throw new Error(`No rule for ${selector}`);
  const at = found.index;
  const start = text.indexOf("{", at) + 1;
  return text.slice(start, text.indexOf("}", start));
}

describe("the middle cut (spec 32.19)", () => {
  test("a long path keeps its file name's end; the directories before it are cut first", () => {
    expect(FILE.length).toBeGreaterThan(140);
    const cut = pathCut(PATH);
    expect(cut.head + cut.tail + cut.rest).toBe(PATH);
    expect(cut.tail).toBe("_Records_dOA98jg.mp3");
    expect(cut.tail.endsWith("Records_dOA98jg.mp3")).toBe(true);
    expect(cut.head.startsWith("/assets/aistudio/Tum_Prem_Ho")).toBe(true);
    expect(cut.rest).toBe("");
  });

  test("a short file name is kept whole, with its slash", () => {
    const cut = pathCut("/assets/aistudio/very/deep/folders/for/the/album/cover.jpg");
    expect(cut).toEqual({
      head: "/assets/aistudio/very/deep/folders/for/the/album",
      tail: "/cover.jpg",
      rest: "",
    });
    // A trailing slash belongs to the last segment.
    expect(pathCut("/docs/a-very-long-section-name/and-another-one/guide/").tail).toBe("/guide/");
  });

  test("a query string is kept apart, after the file name", () => {
    const cut = pathCut(`${PATH}?utm_source=whatsapp&utm_campaign=launch#t=30`);
    expect(cut.tail.endsWith("Records_dOA98jg.mp3")).toBe(true);
    expect(cut.rest).toBe("?utm_source=whatsapp&utm_campaign=launch#t=30");
    const search = pathCut("/search?q=a+very+long+query+string+that+goes+on+and+on");
    expect(search).toEqual({
      head: "/search",
      tail: "",
      rest: "?q=a+very+long+query+string+that+goes+on+and+on",
    });
    expect(pathCut("#top")).toEqual({ head: "", tail: "", rest: "#top" });
  });

  test("short values are untouched", () => {
    expect(pathCut("/")).toEqual({ head: "/", tail: "", rest: "" });
    expect(pathCut("/api/items/12")).toEqual({ head: "/api/items/12", tail: "", rest: "" });
    expect(pathCut("")).toEqual({ head: "", tail: "", rest: "" });
    expect(hostCut("sp.example.in")).toEqual({ head: "sp.example.in", tail: "" });
    expect(middleCut("203.0.113.7")).toEqual({ head: "203.0.113.7", tail: "" });
    expect(shown(requestText("sp.example.in", "/"))).toBe("sp.example.in/");
    expect(requestText("sp.example.in", "/").pieces).toEqual([
      { text: "sp.example.in", order: 5, dim: true },
      { text: "/", order: 4 },
    ]);
  });

  test("a long hostname keeps its domain; the labels before it are cut first", () => {
    const host = "preview-feature-branch-1234-checkout-redesign.apps.staging.example.com";
    expect(hostCut(host)).toEqual({
      head: "preview-feature-branch-1234-checkout-redesign.apps.staging",
      tail: ".example.com",
    });
    // No domain to keep (an IPv6 literal, a name without dots): its end is kept.
    const literal = "[2001:db8:85a3:0000:0000:8a2e:0370:7334]:8443";
    expect(hostCut(literal).tail).toBe(literal.slice(-24));
    expect(hostCut("a".repeat(40)).tail).toBe("a".repeat(24));
    const text = hostText(host);
    expect(shown(text)).toBe(host);
    expect(text.full).toBe(host);
    expect(text.pieces.map((piece) => piece.order)).toEqual([3, 5]);
  });

  test("the Request cell: hostname, the path's middle, its kept end, then the query", () => {
    const text = requestText("sp.example.in", `${PATH}?v=2`, `https://sp.example.in${PATH}?v=2`);
    expect(shown(text)).toBe(`sp.example.in${PATH}?v=2`);
    expect(text.full).toBe(`https://sp.example.in${PATH}?v=2`);
    expect(text.pieces.map((piece) => [piece.order, piece.dim === true])).toEqual([
      [5, true],
      [1, false],
      [4, false],
      [2, false],
    ]);
    // The pieces that give way keep room for their ellipsis; the kept ones need none.
    expect(text.pieces.map((piece) => piece.long === true)).toEqual([false, true, false, true]);
    // Without the full URL the title is the hostname and path.
    expect(requestText("sp.example.in", PATH).full).toBe(`sp.example.in${PATH}`);
  });

  test("odd input: no hostname, no path, line breaks and emoji", () => {
    expect(shown(requestText("", PATH))).toBe(PATH);
    expect(requestText("", PATH).pieces[0]?.order).toBe(1);
    expect(shown(requestText("sp.example.in", ""))).toBe("sp.example.in");
    expect(requestText("", "").pieces).toEqual([]);
    expect(oneLine("Mozilla/5.0\n(X11;\tLinux)\u0007  Firefox")).toBe(
      "Mozilla/5.0 (X11; Linux) Firefox",
    );
    // Characters, not UTF-16 units: an emoji at the cut is never split in half.
    const emoji = `/${"x".repeat(30)}/${"🎵".repeat(30)}.mp3`;
    const cut = pathCut(emoji);
    expect(cut.head + cut.tail).toBe(emoji);
    expect(Array.from(cut.tail)).toHaveLength(PATH_KEEP);
    expect(cut.tail.startsWith("\udfb5")).toBe(false);
  });

  test("other long values keep their end", () => {
    const agent =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const text = valueText(agent);
    expect(shown(text)).toBe(agent);
    expect(text.full).toBe(agent);
    expect(text.pieces[1]?.text).toBe(agent.slice(-VALUE_KEEP));
    expect(valueText("203.0.113.7").pieces).toEqual([{ text: "203.0.113.7", order: 4 }]);
  });
});

describe("the full URL (spec 32.19)", () => {
  test("the scheme the router saw, the hostname and the path with its query", () => {
    expect(
      requestUrl({
        host: "sp.example.in",
        path: `${PATH}?v=2`,
        fields: { RequestScheme: "https" },
      }),
    ).toBe(`https://sp.example.in${PATH}?v=2`);
    expect(requestUrl({ host: "a.test", path: "/", fields: { RequestScheme: "http" } })).toBe(
      "http://a.test/",
    );
  });

  test("https when TLS was used and no scheme was logged, else http", () => {
    expect(requestUrl({ host: "a.test", path: "/x", fields: { TLSVersion: "1.3" } })).toBe(
      "https://a.test/x",
    );
    expect(requestUrl({ host: "a.test", path: "/x", fields: {} })).toBe("http://a.test/x");
    expect(
      requestUrl({ host: "a.test", path: "/x", fields: { RequestScheme: "javascript" } }),
    ).toBe("http://a.test/x");
  });

  test("no hostname: the path alone; no path: the root", () => {
    expect(requestUrl({ host: "", path: "/x?y=1" })).toBe("/x?y=1");
    expect(requestUrl({ host: "a.test", path: "" })).toBe("http://a.test/");
    expect(requestUrl({ host: "a.test", path: "*" })).toBe("http://a.test/*");
  });
});

describe("the rules that make it (spec 32.19)", () => {
  const css = read("styles/m10.css");
  const page = read("pages/[workspace]/dashboard/analytics/index.astro");
  const drawer = read("components/analytics/AnalyticsDialogs.astro");
  const client = read("client/analytics.ts");

  test("a line is one flex row that clips; each piece is cut with an ellipsis", () => {
    const line = rule(css, ".nz-cut");
    expect(line).toContain("display: flex");
    expect(line).toContain("overflow: hidden");
    expect(line).toContain("white-space: pre");
    const piece = rule(css, ".nz-cut > [data-cut]");
    expect(piece).toContain("min-width: 0");
    expect(piece).toContain("text-overflow: ellipsis");
    const order = [1, 2, 3, 4].map((n) =>
      Number(/flex-shrink: (\d+)/.exec(rule(css, `.nz-cut > [data-cut="${n}"]`))?.[1]),
    );
    // Each gives way well before the next; the hostname (5) keeps the default of 1.
    for (let index = 1; index < order.length; index++) {
      expect((order[index - 1] as number) / (order[index] as number)).toBeGreaterThanOrEqual(100);
    }
    expect(order[3]).toBeGreaterThanOrEqual(100);
  });

  test("keyboard focus on a row shows the whole request, wrapped", () => {
    const focus = rule(css, ".nz-request-row:focus-visible:not([data-quiet-focus]) .nz-cut");
    expect(focus).toContain("display: block");
    expect(focus).toContain("white-space: pre-wrap");
    expect(focus).toContain("overflow-wrap: anywhere");
  });

  test("the Request cell never widens the table; phones get two lines (spec 51.3)", () => {
    const list = read("styles/refresh-analytics.css");
    expect(rule(list, ".nz-logs-table td.nz-request-cell")).toContain("max-width: 0");
    expect(list).toContain("@media (max-width: 639.98px)");
    expect(rule(list, ".nz-logs-table .nz-table tbody tr")).toContain("display: grid");
  });

  test("the page, the drawer and the busy hosts use the one-line rule", () => {
    const row = read("components/logs/LogRequestRow.astro");
    expect(row).toContain("<CutText text={requestText(entry.host, entry.path, full)} />");
    // Analytics and a project's Logs show the same rows (spec 51.1).
    for (const list of [page, read("components/logs/ProjectLogs.astro")]) {
      expect(list).toContain("<VisitsTable");
    }
    expect(page).toContain("<CutText text={hostText(host.host)} />");
    expect(drawer).toContain("data-request-copy-url");
    expect(client).toContain("copyText(requestUrl(current)");
    expect(client).toContain('["URL", url]');
  });
});
