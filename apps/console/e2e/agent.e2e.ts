import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { generateKeyPair } from "../../control/src/ssh-keys/format.ts";
import { phoneProblems } from "../sweep/phone.ts";
import { type AgentStack, startAgentStack } from "../test-support/agent-stack.ts";

/**
 * The Agent chat end to end (spec 19.3–19.9) against a real control plane and the scripted
 * model server (test-support/fake-model.ts; no real provider is called):
 * - a turn with three steps shows three rows in order with their targets, and the same after a
 *   reload;
 * - Stop mid-turn, and Retry on a failed turn;
 * - closing the page mid-turn and opening the session again replays, then follows live;
 * - the variables form saves straight to the service, and no stored message, model request or
 *   audit record holds the values;
 * - the permission card's "Allow and continue";
 * - a Git import with no provider: Connect links that come back to the chat's own address;
 * - attachments (a text file, a refused env file);
 * - renaming, moving (menu and drag) and deleting sessions;
 * - the phone slide-over, with the chat behind it out of reach of pointer, keys and screen
 *   readers until it closes (spec 32.23c);
 * - a running turn's last step: scrolled up to while text streams in fast, it shows clear of
 *   the chat bar and the message box and stays there, at every width the sweep checks (spec
 *   32.23c).
 *
 *   bun test e2e/agent.e2e.ts             (builds the console and runs the production build)
 *   E2E_CONSOLE=dev bun test e2e/...      (uses the dev server instead)
 *
 * Needs the development PostgreSQL; uses ports 4250 and 4550 and a database named nz_m11b_….
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "m11b");
const ADMIN_URL =
  process.env.NEARZERO_TEST_DATABASE_URL ??
  "postgres://nearzero:nearzero-dev@127.0.0.1:55440/nearzero";

let agent: AgentStack;
let browser: Browser;
let page: Page;
let base = "";
let agentPath = "";
const problems: string[] = [];
const serverFailures: string[] = [];

function watch(target: Page): void {
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() !== "error") return;
    // 4xx are expected refusals. A 5xx is the server failing (the shared development database
    // times out under load); it is counted and printed, while the page's own errors fail.
    if (/Failed to load resource: .*status of 5\d\d/.test(message.text())) {
      serverFailures.push(message.text());
      return;
    }
    if (!/status of 4\d\d/.test(message.text())) problems.push(`console error: ${message.text()}`);
  });
}

/** Opens the Agent page, trying again while the control plane is briefly unreachable. */
async function open(target: Page, path = agentPath): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await target
      .goto(`${base}${path}`, { waitUntil: "load", timeout: 120_000 })
      .catch(() => null);
    if (response && response.status() < 500 && (await target.locator(".nz-agent").count()) > 0) {
      return;
    }
    await target.waitForTimeout(3_000);
  }
  throw new Error(`The Agent page didn't load at ${path}.`);
}

async function newPage(
  width = 1440,
  theme = "dusk",
): Promise<{ context: BrowserContext; page: Page }> {
  const created = await browser.newContext({
    viewport: { width, height: width < 700 ? 812 : 900 },
  });
  await created.addInitScript(`(() => {
    for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
      try { delete owner[name]; } catch {}
    }
  })();`);
  await created.addCookies([
    { name: "nz_session", value: agent.owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const opened = await created.newPage();
  watch(opened);
  return { context: created, page: opened };
}

async function send(target: Page, text: string): Promise<void> {
  const box = target.locator("#nz-composer-input");
  await box.fill(text);
  await box.press("Enter");
}

async function lastTurnDone(target: Page, timeout = 120_000): Promise<void> {
  await target.locator(".nz-turn").last().locator(".nz-turn-foot").waitFor({ timeout });
}

function sessionIdOf(target: Page): string {
  const id = new URL(target.url()).searchParams.get("session");
  if (!id) throw new Error(`no session in ${target.url()}`);
  return id;
}

/** Sends a message through the API and waits until its turn is finished, with its follow-ups. */
async function askAndWait(text: string): Promise<string> {
  const sent = await agent.owner.call<{ session: { id: string } }>("POST", "/agent/messages", {
    text,
  });
  for (let i = 0; i < 200; i++) {
    const detail = await agent.owner.call<{
      turns: { state: string; events: { type: string }[] }[];
    }>("GET", `/agent/sessions/${sent.session.id}`);
    const turn = detail.turns.at(-1);
    if (turn?.state === "finished" && turn.events.some((event) => event.type === "suggestions")) {
      return sent.session.id;
    }
    await Bun.sleep(300);
  }
  throw new Error(`"${text}" never finished.`);
}

interface Reach {
  name: string;
  pointer: boolean;
  keyboard: boolean;
  screenReader: boolean;
}

/**
 * The chat's controls wholly in view outside the phone slide-over, and for each whether a tap
 * at its middle lands on it, the Tab key gets to it (starting from `from` and going round the
 * whole page) and the accessibility tree has it.
 */
async function reachChat(target: Page, from: string): Promise<Reach[]> {
  const names = await target.evaluate(() => {
    for (const el of document.querySelectorAll("[data-reach]")) el.removeAttribute("data-reach");
    const scroller = document.querySelector(".nz-chat-scroll")?.getBoundingClientRect();
    const found: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      ".nz-chat a[href], .nz-chat button, .nz-chat textarea, .nz-chat input",
    )) {
      if (el.closest(".nz-sheet-layer") || (el as HTMLButtonElement).disabled) continue;
      if (!el.checkVisibility() || el.closest(".nz-visually-hidden")) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2 || box.top < 0 || box.left < 0) continue;
      if (box.bottom > innerHeight || box.right > innerWidth) continue;
      if (scroller && el.closest(".nz-chat-scroll")) {
        if (box.top < scroller.top || box.bottom > scroller.bottom) continue;
      }
      el.dataset.reach = String(found.length);
      const label = el.getAttribute("aria-label") || el.title || el.textContent || el.tagName;
      found.push(label.trim().replace(/\s+/g, " "));
    }
    return found;
  });
  const pointer = await target.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-reach]")).map((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && el.contains(hit);
    }),
  );
  const stops = await target.evaluate(
    () =>
      document.querySelectorAll("a[href], button, input, textarea, select, [tabindex]").length + 10,
  );
  // Tabbing to a control out of view scrolls the chat to it; it goes back where it was after.
  const scrolled = await target.evaluate(
    () => document.querySelector(".nz-chat-scroll")?.scrollTop ?? 0,
  );
  await target.locator(from).first().focus();
  const tabbed = new Set<string>();
  for (let press = 0; press < stops; press++) {
    await target.keyboard.press("Tab");
    const at = await target.evaluate(() => document.activeElement?.getAttribute("data-reach"));
    if (at) tabbed.add(at);
  }
  await target.evaluate((top) => {
    const scroller = document.querySelector(".nz-chat-scroll");
    if (scroller) scroller.scrollTop = top;
  }, scrolled);
  await target.waitForTimeout(100);
  const cdp = await target.context().newCDPSession(target);
  await cdp.send("DOM.enable");
  await cdp.send("Accessibility.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  const reach: Reach[] = [];
  for (const [index, name] of names.entries()) {
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: `[data-reach="${index}"]`,
    });
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
      nodeId,
      fetchRelatives: false,
    });
    reach.push({
      name,
      pointer: pointer[index] === true,
      keyboard: tabbed.has(String(index)),
      screenReader: nodes[0] !== undefined && !nodes[0].ignored,
    });
  }
  await cdp.detach();
  return reach;
}

/** Every text column of the Agent's tables and the audit record (spec 19.8 acceptance). */
async function everythingStored(): Promise<string> {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${agent.stack.databaseName}`;
  const db = new SQL(url.toString());
  try {
    const parts: string[] = [];
    for (const table of [
      "agent_session",
      "agent_message",
      "agent_turn",
      "agent_event",
      "agent_model_item",
      "audit_event",
    ]) {
      const rows = (await db.unsafe(`select row_to_json(t)::text as row from ${table} t`)) as {
        row: string;
      }[];
      for (const row of rows) parts.push(row.row);
    }
    return parts.join("\n");
  } finally {
    await db.close();
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  const dev = process.env.E2E_CONSOLE === "dev";
  if (!dev && process.env.E2E_SKIP_BUILD !== "1") await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  agent = await startAgentStack({ console: dev ? "dev" : "built", label: "e2e" });
  base = agent.stack.consoleUrl;
  agentPath = `/${agent.workspace}/dashboard/agent`;
  browser = await chromium.launch();
  ({ page } = await newPage());
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await agent?.stop();
}, 300_000);

describe("the Agent chat", () => {
  test("a three-step turn shows its steps as one list in order with targets under the work line, and the same after a reload", async () => {
    await open(page);
    await page.locator(".nz-greeting").waitFor();
    // The thinking line shows within 200ms of sending (spec 23.5), measured inside the page.
    await page.locator("#nz-composer-input").fill("Please do three steps for me");
    const shownAfter = await page.evaluate(
      () =>
        new Promise<number>((done) => {
          const box = document.querySelector("#nz-composer-input") as HTMLTextAreaElement;
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if (!document.querySelector('.nz-status[data-state="working"]')) return;
            observer.disconnect();
            done(performance.now() - start);
          });
          observer.observe(document.body, { childList: true, subtree: true });
          box.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
        }),
    );
    expect(shownAfter).toBeLessThan(200);
    expect(await page.locator('.nz-status[data-state="working"] .nz-mark').count()).toBe(1);
    await lastTurnDone(page);
    // The steps in a row are one list under a hairline, each with its target (spec 35.2).
    const turn = page.locator(".nz-turn").last();
    expect(await turn.locator(".nz-steplist").count()).toBe(1);
    const rows = await turn.locator(".nz-action-row").allTextContents();
    expect(rows).toEqual([
      "Listed projects1 project",
      "Listed servers1 server",
      "Read projectShop",
    ]);
    // The work line leads the answer; the words come before and after the steps.
    const order = await turn
      .locator(".nz-answer > *")
      .evaluateAll((nodes) => nodes.map((node) => node.className.split(" ")[0]));
    expect(order[0]).toBe("nz-status");
    expect(order.indexOf("nz-answer-text")).toBeLessThan(order.indexOf("nz-steplist"));
    expect(order.lastIndexOf("nz-answer-text")).toBeGreaterThan(order.indexOf("nz-steplist"));
    const worked = turn.locator('.nz-status[data-state="done"] .nz-status-label');
    const footer = await worked.textContent();
    expect(footer).toMatch(/^Worked for \d+s · 3 steps$/);
    // When the question was sent and the answer finished, both shown (spec 35.2).
    expect(await turn.locator(".nz-q-time").textContent()).toMatch(/^(Just now|\d+ seconds ago)$/);
    expect(await turn.locator(".nz-turn-time").textContent()).toMatch(
      /^(Just now|\d+ seconds ago)$/,
    );
    expect(await turn.locator(".nz-turn-time").getAttribute("title")).toMatch(/\d{4}/);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(0);
    expect(await page.locator('.nz-turn-actions button[aria-label="Edit"]').count()).toBe(1);
    await page.waitForTimeout(400);
    expect(await page.locator('.nz-status[data-state="working"]').count()).toBe(0);
    await page.locator(".nz-md-table table").waitFor();
    await page.locator(".nz-suggested").waitFor({ timeout: 15_000 });
    await page.screenshot({ path: resolve(SHOTS, "e2e-three-steps.png") });

    // Reply quotes the answer into the message box (spec 35.2).
    await turn.locator('.nz-turn-actions button[aria-label="Reply"]').click();
    await page.locator(".nz-quote-chip").waitFor();
    expect(await page.locator(".nz-quote-text").textContent()).toContain(
      "Let me look at your projects",
    );
    await page.locator('.nz-quote-chip button[aria-label="Remove the quote"]').click();
    await page.locator(".nz-quote-chip").waitFor({ state: "hidden" });
    // Selected words bring up the toolbar above them: Ask Agent quotes them, Copy copies them.
    await page.evaluate(() => {
      const text = document.querySelector(".nz-answer-text");
      if (!text) throw new Error("no answer text");
      const range = document.createRange();
      range.selectNodeContents(text);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    });
    const bar = page.locator(".nz-ask-selection");
    await bar.waitFor();
    expect(await bar.locator("button").allTextContents()).toEqual(["Ask Agent", "Copy"]);
    const words = await page.locator(".nz-answer-text").first().boundingBox();
    const barBox = await bar.boundingBox();
    expect((barBox?.y ?? 0) + (barBox?.height ?? 0)).toBeLessThanOrEqual((words?.y ?? 0) + 1);
    await bar.locator("button", { hasText: "Ask Agent" }).click();
    await bar.waitFor({ state: "hidden" });
    expect(await page.locator(".nz-quote-text").textContent()).toContain(
      "Let me look at your projects",
    );
    await page.locator('.nz-quote-chip button[aria-label="Remove the quote"]').click();

    await open(page, `${agentPath}?session=${sessionIdOf(page)}`);
    const again = page.locator(".nz-turn").last();
    await again.locator(".nz-action-row").first().waitFor();
    expect(await again.locator(".nz-action-row").allTextContents()).toEqual(rows);
    expect(
      await again.locator('.nz-status[data-state="done"] .nz-status-label').textContent(),
    ).toBe(footer);
    expect(rows.join(" ")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  }, 300_000);

  test("Stop ends a running answer; a failed one offers Retry", async () => {
    await open(page);
    await send(page, "Give me a slow answer");
    await page.locator(".nz-answer-text").nth(1).waitFor({ timeout: 90_000 });
    await page.locator("[data-stop]").click();
    await lastTurnDone(page, 90_000);
    expect(
      await page
        .locator(".nz-turn")
        .last()
        .locator('.nz-status[data-state="done"] .nz-status-label')
        .textContent(),
    ).toMatch(/^Stopped after \d+s$/);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(1);

    await open(page);
    await send(page, "This one is broken");
    await page.locator(".nz-answer-error").waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(1);
    // Errors stay red after a reload.
    await open(page, `${agentPath}?session=${sessionIdOf(page)}`);
    await page.locator(".nz-answer-error").waitFor();
  }, 300_000);

  test("closing the page mid-turn and opening the session again replays, then follows live", async () => {
    const first = await newPage();
    await open(first.page);
    await send(first.page, "Another slow answer please");
    await first.page.locator(".nz-answer-text").nth(1).waitFor({ timeout: 90_000 });
    const sessionId = sessionIdOf(first.page);
    const before = (await first.page.locator(".nz-answer-text").nth(1).textContent()) ?? "";
    await first.context.close();

    const second = await newPage();
    await open(second.page, `${agentPath}?session=${sessionId}`);
    const text = second.page.locator(".nz-answer-text").nth(1);
    await text.waitFor();
    expect(((await text.textContent()) ?? "").startsWith(before.slice(0, 30))).toBe(true);
    await second.page.locator('.nz-status[data-state="working"]').waitFor();
    const replayed = ((await text.textContent()) ?? "").length;
    await second.page.waitForFunction(
      (count) =>
        (document.querySelectorAll(".nz-answer-text")[1]?.textContent ?? "").length > count + 40,
      replayed,
      { timeout: 60_000 },
    );
    await second.page.screenshot({ path: resolve(SHOTS, "e2e-rejoined.png") });
    await second.page.locator("[data-stop]").click();
    await lastTurnDone(second.page, 90_000);
    await second.context.close();
  }, 300_000);

  test("the variables form saves to the service and no stored message holds the values", async () => {
    await open(page);
    await send(page, "Set the variables for web");
    const form = page.locator(".nz-chatform-card", { hasText: "Variables for web" });
    await form.waitFor({ timeout: 90_000 });
    expect(
      await page.locator('.nz-status[data-state="waiting"] .nz-status-label').textContent(),
    ).toBe("Waiting for the variables");
    const values = form.locator(".nz-chatvar-value");
    expect(await values.first().getAttribute("type")).toBe("password");
    // A pasted env file fills the rows and reports by line number only.
    await values.first().focus();
    await page.evaluate(() => {
      const target = document.activeElement as HTMLInputElement;
      const data = new DataTransfer();
      data.setData(
        "text",
        "DATABASE_URL=postgres://u:MARKER-PASTED-7731@db/app\nbroken line\nEXTRA_FLAG=on\n",
      );
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await form.locator(".nz-inline-note").waitFor();
    expect(await form.locator(".nz-inline-note").textContent()).toBe(
      "Filled 1 value and added 1 variable from the paste. Skipped line 2: not one-line NAME=value.",
    );
    await values.nth(1).fill("tok-MARKER-TYPED-5512");
    expect(await form.locator(".nz-chatvar-counter").textContent()).toBe("3 of 3 set");
    await form.locator("button", { hasText: "Show values" }).click();
    expect(await values.first().getAttribute("type")).toBe("text");
    await page.screenshot({ path: resolve(SHOTS, "e2e-variables-form.png") });
    await form.locator("button", { hasText: "Save 3 variables" }).click();
    await page
      .locator(".nz-chatform-done", { hasText: "Saved 3 variables" })
      .waitFor({ timeout: 90_000 });
    await lastTurnDone(page);

    const saved = await agent.owner.call<{ own: { variables: { name: string }[] } }>(
      "GET",
      `/services/${agent.serviceId}/variables`,
    );
    expect(saved.own.variables.map((variable) => variable.name).sort()).toEqual([
      "API_TOKEN",
      "DATABASE_URL",
      "EXTRA_FLAG",
    ]);
    const stored = await everythingStored();
    expect(stored).toContain("DATABASE_URL");
    for (const marker of ["MARKER-PASTED-7731", "MARKER-TYPED-5512"]) {
      expect(stored).not.toContain(marker);
      expect(agent.model.allText()).not.toContain(marker);
    }
    // The page forgot them too.
    expect(await page.content()).not.toContain("MARKER-");
  }, 300_000);

  test("the permission card: Allow and continue", async () => {
    await open(page);
    await send(page, "Please list my keys");
    const card = page.locator(".nz-permission");
    await card.waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await page.locator(".nz-action-chip--needs_permission").count()).toBe(1);
    expect(await card.textContent()).toContain("Read SSH keys");
    await page.screenshot({ path: resolve(SHOTS, "e2e-permission-card.png") });
    await card.locator("button", { hasText: "Allow and continue" }).click();
    await page
      .locator(".nz-bubble", { hasText: 'Allowed "Read SSH keys". Please continue.' })
      .waitFor();
    await card.locator(".nz-chatform-done", { hasText: "Allowed" }).waitFor();
    await lastTurnDone(page);
    expect(await page.locator(".nz-turn").last().textContent()).toContain(
      "You have no SSH keys yet.",
    );
    const policies = await agent.owner.call<{ switches: Record<string, boolean> }>(
      "GET",
      "/workspace/agent-policies",
    );
    expect(policies.switches["ssh-keys.read"]).toBe(true);
  }, 300_000);

  test("a Git import without a provider shows Connect links that come back to this chat", async () => {
    await open(page);
    await page.locator(".nz-starter", { hasText: "Deploy a Git repository" }).click();
    const links = page.locator(".nz-picker a.nz-picker-option");
    await links.first().waitFor({ timeout: 90_000 });
    expect(await links.allTextContents()).toEqual([
      "Connect GitHub",
      "Connect GitLab",
      "Connect Bitbucket",
      "Connect Gitea",
    ]);
    const sessionId = sessionIdOf(page);
    const href = (await links.first().getAttribute("href")) ?? "";
    expect(href).toStartWith(`/${agent.workspace}/dashboard/settings/git-providers?connect=github`);
    const back = new URL(href, base).searchParams.get("return");
    expect(back).toBe(`${agentPath}?session=${sessionId}`);
    // The chat's own address opens that chat, still waiting on the Connect form.
    const other = await newPage();
    await open(other.page, back as string);
    await other.page.locator(".nz-picker a.nz-picker-option").first().waitFor();
    expect(
      await other.page
        .locator('.nz-sessions--column .nz-session-row[aria-current="page"]')
        .evaluate((row) => row.closest(".nz-session")?.getAttribute("data-session")),
    ).toBe(sessionId);
    expect(await other.page.locator(".nz-bubble").first().textContent()).toBe(
      "Deploy a Git repository",
    );
    await other.context.close();
  }, 300_000);

  test("attachments: a text file uploads, an env file is refused with its reason", async () => {
    await open(page);
    const input = page.locator(".nz-composer input[type=file]");
    await input.setInputFiles([
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Deploy notes\n") },
      { name: ".env", mimeType: "text/plain", buffer: Buffer.from("SECRET=1\n") },
    ]);
    await page.locator('.nz-attach-chip[data-state="done"]').waitFor({ timeout: 20_000 });
    const refused = page.locator('.nz-attach-chip[data-state="failed"]');
    expect(await refused.getAttribute("title")).toContain("Env files can hold secrets");
    await refused.locator("button").click();
    await send(page, "What do these notes say?");
    await page.locator(".nz-question .nz-file-chip", { hasText: "notes.txt" }).waitFor();
    await lastTurnDone(page);
  }, 300_000);

  test("a project and a server picked from + are attached, not typed, and go with the message (spec 51.6)", async () => {
    await open(page);
    const box = page.locator("#nz-composer-input");
    const chips = page.locator(".nz-composer [data-place]");
    const pick = async (list: "Projects" | "Servers", name: string) => {
      await page.getByRole("button", { name: "Add files and more" }).click();
      await page.getByRole("menuitem", { name: list }).click();
      await page.getByRole("menu", { name: list }).getByText(name, { exact: true }).click();
      await page.locator(".nz-plus-menu").waitFor({ state: "detached" });
    };
    await pick("Projects", "Shop");
    await pick("Servers", "Nearzero host");
    expect(await chips.allTextContents()).toEqual(["Shop", "Nearzero host"]);
    expect(await box.inputValue()).toBe("");
    // Its × takes one away, and picking it again brings it back.
    await page.getByRole("button", { name: "Remove Shop" }).click();
    expect(await chips.allTextContents()).toEqual(["Nearzero host"]);
    await pick("Projects", "Shop");
    await send(page, "What runs here?");
    const sent = page.locator(".nz-question").last();
    await sent.locator('[data-place="project"]', { hasText: "Shop" }).waitFor();
    await sent.locator('[data-place="server"]', { hasText: "Nearzero host" }).waitFor();
    expect(await sent.textContent()).not.toContain("the Shop project");
    expect(await chips.count()).toBe(0);
    await lastTurnDone(page);
    await page.reload();
    await sent.locator('[data-place="project"]', { hasText: "Shop" }).waitFor();
  }, 300_000);

  test("sessions: rename, move, drag and delete", async () => {
    await open(page);
    const list = page.locator(".nz-sessions--column .nz-session-items").first();
    const rows = list.locator(":scope > .nz-session");
    const ids = async () =>
      rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-session")));
    const before = await ids();
    expect(before.length).toBeGreaterThanOrEqual(5);

    // Rename by double-click: the name opens selected; Enter saves; empty is refused.
    const first = rows.first();
    await first.locator(".nz-session-link").dblclick();
    const field = first.locator(".nz-session-rename input");
    await field.fill("");
    await field.press("Enter");
    expect(await first.locator(".nz-field-error").textContent()).toBe(
      "Enter a name for the session.",
    );
    await field.fill("Renamed in the browser");
    await field.press("Enter");
    await first.locator(".nz-session-title", { hasText: "Renamed in the browser" }).waitFor();
    const listed = await agent.owner.call<{ sessions: { id: string; title: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(listed.sessions[0]?.title).toBe("Renamed in the browser");

    // Move down from the ⋯ menu.
    await first.hover();
    await first.locator(".nz-session-more").click();
    const moved = page.waitForResponse((response) =>
      response.url().endsWith("/agent/sessions/order"),
    );
    await page.locator(".nz-session-menu [role=menuitem]", { hasText: "Move down" }).click();
    expect((await moved).status()).toBe(200);
    await page.waitForFunction(
      (id) =>
        document
          .querySelectorAll(".nz-sessions--column .nz-session-items")[0]
          ?.children[1]?.getAttribute("data-session") === id,
      before[0],
    );
    const afterMove = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterMove.sessions.slice(0, 2).map((session) => session.id)).toEqual([
      before[1] as string,
      before[0] as string,
    ]);

    // Drag the last row to the top; Escape during a drag puts it back.
    const current = await ids();
    const lastRow = rows.last().locator(".nz-session-row");
    const box = (await lastRow.boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const topBox = (await rows.first().boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2 - 2);
    await page.mouse.move(box.x + 60, topBox.y + 2, { steps: 8 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await ids()).toEqual(current);
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2 - 2);
    await page.mouse.move(box.x + 60, topBox.y + 2, { steps: 8 });
    const dragged = page.waitForResponse((response) =>
      response.url().endsWith("/agent/sessions/order"),
    );
    await page.mouse.up();
    expect((await dragged).status()).toBe(200);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(".nz-sessions--column .nz-session-items > .nz-session")
          ?.getAttribute("data-session") === id,
      current.at(-1),
    );
    const afterDrag = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterDrag.sessions[0]?.id).toBe(current.at(-1) as string);

    // Delete with the inline confirm.
    const victim = rows.nth(1);
    const victimId = await victim.getAttribute("data-session");
    const title = (await victim.locator(".nz-session-title").textContent()) ?? "";
    await victim.hover();
    await victim.locator(".nz-session-more").click();
    await page.locator(".nz-session-menu [role=menuitem]", { hasText: "Delete…" }).click();
    expect(await victim.locator(".nz-session-confirm p").textContent()).toBe(
      `Delete "${title}"? Its messages and files are deleted. This can't be undone.`,
    );
    await victim.locator(".nz-session-confirm button", { hasText: "Delete" }).click();
    await page
      .locator(`.nz-sessions--column [data-session="${victimId}"]`)
      .waitFor({ state: "detached" });
    const afterDelete = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterDelete.sessions.some((session) => session.id === victimId)).toBe(false);
  }, 300_000);

  test("phones: the list slides over the chat and picking a session closes it", async () => {
    const phone = await newPage(375);
    await open(phone.page);
    expect(await phone.page.locator(".nz-secondary--sessions").isVisible()).toBe(false);
    await phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" }).click();
    const layer = phone.page.locator(".nz-sheet-layer");
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.waitForTimeout(260);
    const panel = (await phone.page.locator(".nz-sheet-panel").boundingBox()) as { width: number };
    expect(panel.width).toBeLessThanOrEqual(Math.min(288, 375 * 0.85) + 1);
    await phone.page.screenshot({ path: resolve(SHOTS, "e2e-phone-history.png") });
    await phone.page.mouse.click(360, 400);
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" }).click();
    await phone.page.locator(".nz-sheet-panel .nz-session-link").first().click();
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.locator(".nz-turn").first().waitFor();
    const width = await phone.page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]);
    expect(width[0]).toBeLessThanOrEqual((width[1] as number) + 1);
    await phone.context.close();
  }, 300_000);

  test("phones: with the list open the chat behind it is out of reach, and closing it gives it back", async () => {
    const sessionId = await askAndWait("Please do three steps for me");
    const phone = await newPage(375, "light");
    await open(phone.page, `${agentPath}?session=${sessionId}`);
    await phone.page.locator(".nz-suggested").waitFor({ timeout: 15_000 });
    await phone.page.waitForTimeout(300);
    const layer = phone.page.locator(".nz-sheet-layer");
    const history = phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" });
    const before = await reachChat(phone.page, ".nz-chat-bar button");
    // The chat bar, the steps, Copy and Edit, the follow-ups and the message box.
    expect(before.length).toBeGreaterThanOrEqual(10);
    expect(before.map((control) => control.name)).toContain("Chat history");
    // The turn's three steps, each its own line in one list (spec 35.2).
    for (const step of ["Listed projects1 project", "Listed servers1 server", "Read projectShop"]) {
      expect(before.map((control) => control.name)).toContain(step);
    }
    expect(before.filter((c) => !(c.pointer && c.keyboard && c.screenReader))).toEqual([]);

    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.waitForTimeout(260);
    // Not one of them can be tapped, tabbed to or found by a screen reader.
    const behind = await reachChat(phone.page, ".nz-sheet-panel a");
    expect(behind.map((control) => control.name)).toEqual(before.map((control) => control.name));
    expect(behind.filter((c) => c.pointer || c.keyboard || c.screenReader)).toEqual([]);
    expect(await layer.getAttribute("data-open")).toBe("true");
    // So the sweep counts none of them as covered (sweep/phone.ts).
    const problems = await phone.page.evaluate(phoneProblems);
    expect(problems.filter((problem) => problem.startsWith("covered control"))).toEqual([]);

    // Escape closes it: focus is back on the history button and everything is reachable again.
    await phone.page.locator(".nz-sheet-panel a").first().focus();
    await phone.page.keyboard.press("Escape");
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.waitForTimeout(220);
    expect(
      await phone.page.evaluate(() => {
        const active = document.activeElement;
        // While the mouse rests on the button, its hover tip holds the title (hover-tips.ts).
        return active?.getAttribute("title") ?? active?.getAttribute("data-nz-title") ?? null;
      }),
    ).toBe("Chat history");
    const after = await reachChat(phone.page, ".nz-chat-bar button");
    expect(after).toEqual(before);

    // The header's menu sheet opened over the list takes Escape first; the list waits its turn.
    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.getByRole("button", { name: "Open menu" }).click();
    await phone.page.locator("#nz-nav-sheet[open]").waitFor();
    await phone.page.waitForTimeout(260);
    await phone.page.keyboard.press("Escape");
    await phone.page.waitForFunction(
      () => !(document.querySelector("#nz-nav-sheet") as HTMLDialogElement | null)?.open,
    );
    expect(await layer.getAttribute("data-open")).toBe("true");
    await phone.page.keyboard.press("Escape");
    expect(await layer.getAttribute("data-open")).toBe("false");

    // Widened past 720px with the list open, the list closes and leaves nothing out of reach.
    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.setViewportSize({ width: 1024, height: 812 });
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "false",
    );
    expect(await phone.page.locator(".nz-chat [inert]:not(.nz-sheet-panel)").count()).toBe(0);
    await phone.context.close();
  }, 300_000);

  test("a running turn's last step, scrolled up to while text streams in, stays clear of the bars", async () => {
    const measure = (target: Page) =>
      target.evaluate(() => {
        const scroller = document.querySelector(".nz-chat-scroll") as HTMLElement;
        const step = document.querySelector(".nz-action-row") as HTMLElement;
        const view = scroller.getBoundingClientRect();
        const box = step.getBoundingClientRect();
        const bar = document.querySelector(".nz-chat-bar")?.getBoundingClientRect();
        const dock = document.querySelector(".nz-dock")?.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          top: Math.round(box.top),
          shown: box.top >= view.top && box.bottom <= view.bottom,
          // Clear of the 34px chat bar (phones; it has no height elsewhere) and the message box.
          clear:
            (!bar || bar.height === 0 || box.top >= bar.bottom) &&
            (!dock || box.bottom <= dock.top),
          tappable: hit !== null && step.contains(hit),
          end: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
          text: document.querySelector(".nz-answer")?.textContent?.length ?? 0,
        };
      });
    for (const width of [375, 768, 1024, 1440]) {
      // A step, then an answer streaming a part every 20ms, as fast as models stream.
      agent.model.queue.push(
        { deltas: ["Working on it.\n\n"], toolCalls: [{ name: "list_projects", arguments: {} }] },
        {
          deltas: Array.from(
            { length: 3_000 },
            (_, index) => `Part ${index + 1} of a long reply. `,
          ),
          delayMs: 20,
        },
      );
      const sent = await agent.owner.call<{ session: { id: string }; turn: { id: string } }>(
        "POST",
        "/agent/messages",
        { text: "Stream a long answer" },
      );
      const viewer = await newPage(width, "light");
      try {
        await open(viewer.page, `${agentPath}?session=${sent.session.id}`);
        await viewer.page.locator("[data-stop]").waitFor({ timeout: 60_000 });
        // It follows the newest text, so the step goes up out of view.
        await viewer.page.waitForFunction(
          () => {
            const scroller = document.querySelector(".nz-chat-scroll");
            const step = document.querySelector(".nz-action-row");
            if (!scroller || !step) return false;
            return step.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top;
          },
          null,
          { timeout: 60_000 },
        );
        expect((await measure(viewer.page)).end).toBeLessThan(48);
        // Scrolling up in small steps, as a trackpad does, gets back to it.
        const chat = (await viewer.page.locator(".nz-chat-scroll").boundingBox()) as {
          x: number;
          y: number;
          width: number;
          height: number;
        };
        await viewer.page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2);
        let reached = false;
        for (let tick = 0; tick < 1_500 && !reached; tick++) {
          await viewer.page.mouse.wheel(0, -10);
          await viewer.page.waitForTimeout(16);
          reached = (await measure(viewer.page)).shown;
        }
        expect({ width, reached }).toEqual({ width, reached: true });
        await viewer.page.waitForTimeout(300);
        const there = await measure(viewer.page);
        expect({ width, shown: there.shown, clear: there.clear, tappable: there.tappable }).toEqual(
          { width, shown: true, clear: true, tappable: true },
        );
        // Text keeps streaming in below, and the step stays where the person put it.
        await viewer.page.waitForTimeout(1_500);
        const later = await measure(viewer.page);
        expect(later.text).toBeGreaterThan(there.text + 200);
        expect({ width, ...later, text: 0, end: 0 }).toEqual({ width, ...there, text: 0, end: 0 });
        // Scrolling up showed "Jump to latest" (spec 19.6), which follows the newest text again.
        await viewer.page.locator(".nz-jump").click();
        await viewer.page.waitForTimeout(500);
        expect((await measure(viewer.page)).end).toBeLessThan(48);
      } finally {
        await viewer.context.close();
        await agent.owner.call("POST", `/agent/turns/${sent.turn.id}/stop`).catch(() => null);
      }
    }
  }, 600_000);

  test("a command that changes a server waits for Run command; a dangerous one says why (spec 34.4)", async () => {
    // A server that refuses SSH, added for this test only: the suites on this stack count on
    // there being no SSH key and no server but the host, so both go again at the end.
    const keys = await generateKeyPair("ed25519", "edge-1");
    const key = await agent.owner.call<{ key: { id: string } }>("POST", "/ssh-keys", {
      name: "edge-1 key",
      ...keys,
    });
    const server = await agent.owner.call<{ server: { id: string } }>("POST", "/servers", {
      name: "edge-1",
      sshKeyId: key.key.id,
      address: "127.0.0.1",
      port: 9,
      sshUser: "deploy",
    });
    try {
      await open(page);
      await send(page, "Restart nginx on edge-1");
      const card = page.locator(".nz-command-card").last();
      await card.waitFor({ timeout: 90_000 });
      expect(await card.locator(".nz-chatform-title").textContent()).toBe(
        "Run on edge-1 as deploy?",
      );
      expect(await card.locator(".nz-command-text").textContent()).toBe(
        "sudo systemctl restart nginx && systemctl is-active nginx",
      );
      // Coloured like every command to run (spec 45.5): the programs and the operator.
      expect(await card.locator(".nz-cmd-command").allTextContents()).toEqual([
        "sudo",
        "systemctl",
        "systemctl",
      ]);
      expect(await card.locator(".nz-cmd-operator").allTextContents()).toEqual(["&&"]);
      expect(await card.textContent()).toContain(
        "Restart nginx so it loads the new configuration.",
      );
      expect(await card.locator(".nz-command-warning").count()).toBe(0);
      expect(await card.getAttribute("class")).not.toContain("nz-chatform-card--danger");
      expect(
        await page.locator('.nz-status[data-state="waiting"] .nz-status-label').textContent(),
      ).toBe("Waiting for you to run the command or not");
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-card.png") });
      await card.locator("button", { hasText: "Don't run" }).click();
      await page.locator(".nz-bubble", { hasText: "Don't run it" }).last().waitFor();
      await lastTurnDone(page);
      expect(await page.locator(".nz-turn").last().textContent()).toContain(
        "OK, I left nginx as it is.",
      );

      await send(page, "Delete the old site on edge-1");
      const danger = page.locator(".nz-command-card").last();
      await danger.locator(".nz-command-warning").waitFor({ timeout: 90_000 });
      expect(await danger.getAttribute("class")).toContain("nz-chatform-card--danger");
      expect(await danger.locator(".nz-command-warning").textContent()).toContain(
        "can't be undone",
      );
      expect(await danger.locator("button.nz-btn--danger").textContent()).toBe("Run command");
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-dangerous.png") });
      const phone = await newPage(390);
      try {
        await open(phone.page, `${agentPath}?session=${sessionIdOf(page)}`);
        const small = phone.page.locator(".nz-command-card").last();
        await small.waitFor({ timeout: 90_000 });
        const box = await small.boundingBox();
        expect(box?.width ?? 999).toBeLessThanOrEqual(390);
        await phone.page.screenshot({ path: resolve(SHOTS, "e2e-server-command-phone.png") });
      } finally {
        await phone.context.close();
      }
      await danger.locator("button", { hasText: "Run command" }).click();
      await page.locator(".nz-bubble", { hasText: "Run it" }).last().waitFor();
      await lastTurnDone(page);
      expect(await page.locator(".nz-turn").last().textContent()).toContain(
        "I couldn't sign in to edge-1, so nothing ran.",
      );
      // The command's row failed, saying why.
      expect(await page.locator(".nz-action-chip--failed").count()).toBe(1);
      expect(await page.locator(".nz-agent").textContent()).toContain(
        "Couldn't connect to your server at 127.0.0.1:9 (connection refused).",
      );
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-ran.png") });
    } finally {
      const url = new URL(ADMIN_URL);
      url.pathname = `/${agent.stack.databaseName}`;
      const db = new SQL(url.toString());
      try {
        await db`delete from server where id = ${server.server.id}`;
        await db`delete from ssh_key where id = ${key.key.id}`;
      } finally {
        await db.close();
      }
    }
  }, 400_000);

  test("no script or console errors along the way", () => {
    if (serverFailures.length > 0) {
      console.log(`${serverFailures.length} request(s) failed on the server side during the run.`);
    }
    expect(problems).toEqual([]);
  });
});
