import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Copies of the audit log through the console (spec 52.4): the closed section on Settings →
 * Audit log and the Export menu's line that opens it; a storage copy added, tested and sent to a
 * pretend S3 store that keeps what it is given; a webhook copy whose signing secret is shown
 * once; a copy that fails, which opens the section by itself and says why; then an edit, a new
 * secret and a removal. The control plane's own tests cover the signatures and the retries.
 *
 *   bun test e2e/audit-copies.e2e.ts        (builds the console and runs the production build)
 *   E2E_CONSOLE=dev bun test e2e/...        (uses the dev server instead)
 *
 * Needs the development PostgreSQL; uses ports 4195 and 4495 and a database named nz_ac_….
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "audit-copies");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const KEYS = { accessKeyId: "e2e-access-key", secretAccessKey: "e2e-secret-key-value" };
const HEADER_TOKEN = "e2e-collector-token-0123";
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;

let stack: Stack;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let api: ApiSession;
let store: ReturnType<typeof Bun.serve>;
/** What the pretend store was given: "/bucket/key" and the bytes. */
const objects = new Map<string, Uint8Array>();
const unsigned: string[] = [];
const problems: string[] = [];
let auditPath = "";
let shownSecret = "";

function watch(target: Page): void {
  target.on("request", (request) => {
    const url = new URL(request.url());
    for (const name of ["secret", "header", "secretAccessKey", "password"]) {
      if (url.searchParams.has(name)) problems.push(`${name} in an address: ${url.pathname}`);
    }
  });
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
}

async function toast(text: string | RegExp): Promise<string> {
  const match = page.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor({ timeout: 20_000 });
  return ((await match.textContent()) ?? "").trim();
}

/** An element's words, with runs of space as one. */
const words = async (target: Locator): Promise<string> =>
  ((await target.textContent()) ?? "").replace(/\s+/g, " ").trim();
const section = (): Locator => page.locator("details#copies");
const row = (name: string): Locator => page.locator("[data-audit-copy]", { hasText: name });
const lines = (key: string): Record<string, unknown>[] => {
  const body = objects.get(key);
  if (!body)
    throw new Error(`No ${key}; the store has ${[...objects.keys()].join(", ") || "nothing"}`);
  return gunzipSync(body)
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
};

/** A fresh load of the page, with the section opened by hand when it is closed. */
async function openCopies(): Promise<void> {
  await page.goto(`${stack.consoleUrl}${auditPath}`);
  await section().waitFor({ state: "attached" });
  if (!(await section().evaluate((fold) => (fold as HTMLDetailsElement).open))) {
    await section().locator("summary").click();
  }
  await section().locator(".nz-fold-body").waitFor({ state: "visible" });
}

/** Loads the page again until the row says what is waited for. */
async function untilRow(name: string, state: string, timeoutMs = 90_000): Promise<Locator> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.goto(`${stack.consoleUrl}${auditPath}`);
    const found = row(name).locator(`[data-audit-copy-state="${state}"]`);
    if ((await found.count()) > 0) return found;
    if (Date.now() > deadline) {
      throw new Error(`${name} never became ${state}: ${await row(name).textContent()}`);
    }
    await Bun.sleep(1500);
  }
}

async function noSidewaysScroll(): Promise<void> {
  const [wide, room] = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    document.documentElement.clientWidth,
  ]);
  expect(wide).toBeLessThanOrEqual(room as number);
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  // A pretend S3 compatible store: it keeps every signed PUT.
  store = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "PUT") return new Response("", { status: 405 });
      const signature = request.headers.get("authorization") ?? "";
      if (!signature.startsWith(`AWS4-HMAC-SHA256 Credential=${KEYS.accessKeyId}/`)) {
        unsigned.push(url.pathname);
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      }
      objects.set(url.pathname, new Uint8Array(await request.arrayBuffer()));
      return new Response("", { status: 200 });
    },
  });
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "copies",
    controlPort: 4195,
    consolePort: 4495,
    databasePrefix: "nz_ac",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  auditPath = "/acme/dashboard/settings/audit-log";

  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await stack?.stop();
  await store?.stop(true);
});

describe("copies of the audit log through the console", () => {
  test("the section is closed, and the Export menu's last line opens it", async () => {
    await page.goto(`${stack.consoleUrl}${auditPath}`);
    await section().waitFor({ state: "attached" });
    expect(await section().evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(false);
    expect(await section().locator(".nz-fold-title").textContent()).toBe("Copies");
    // What it is for is behind the ⓘ, not on the page.
    expect(await page.getByText("Nothing is sent to Nearzero").first().isVisible()).toBe(false);

    await page.getByRole("button", { name: "Export", exact: true }).click();
    await page.getByRole("menuitem", { name: "Keep a copy in your own storage" }).click();
    await section().locator("text=No copies yet.").waitFor({ state: "visible" });
    expect(await section().evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(true);
    expect(new URL(page.url()).hash).toBe("#copies");
    expect(
      await page.locator("#nz-audit-export").evaluate((menu) => menu.matches(":popover-open")),
    ).toBe(false);
    await page.screenshot({ path: resolve(SHOTS, "e2e-empty.png") });
  }, 120_000);

  test("storage asks for a backup destination first, and says where to add one", async () => {
    await section().getByRole("button", { name: "Add a copy", exact: true }).click();
    const dialog = page.locator("#nz-audit-copy");
    await dialog.waitFor({ state: "visible" });
    expect(await dialog.locator(".nz-dialog-title").textContent()).toBe("Add a copy");
    expect(await dialog.locator("#nz-audit-copy-kind").inputValue()).toBe("storage");
    const note = dialog.locator("[data-audit-copy-no-destination]");
    expect(await words(note)).toBe("Add a backup destination first, in Settings → Backups.");
    expect(await note.locator("a").getAttribute("href")).toBe("/acme/dashboard/settings/backups");
    const submit = dialog.getByRole("button", { name: "Add copy", exact: true });
    expect(await submit.isDisabled()).toBe(true);
    // A webhook needs no destination.
    await dialog.locator("#nz-audit-copy-kind").selectOption("webhook");
    expect(await submit.isDisabled()).toBe(false);
    expect(await note.isVisible()).toBe(false);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  }, 120_000);

  test("a storage copy is added, tested, and gets the whole log", async () => {
    await api.call("POST", "/backup-destinations", {
      name: "Offsite backups",
      provider: "minio",
      endpoint: `http://127.0.0.1:${store.port}`,
      bucket: "acme-audit",
      region: "us-east-1",
      ...KEYS,
    });
    // A link to #copies from anywhere opens the section as the page loads.
    await page.goto(`${stack.consoleUrl}/acme/dashboard`);
    await page.goto(`${stack.consoleUrl}${auditPath}#copies`);
    await section().getByRole("button", { name: "Add a copy", exact: true }).click();
    const dialog = page.locator("#nz-audit-copy");
    await dialog.waitFor({ state: "visible" });
    // Storage shows a destination and a folder, and nothing of a webhook.
    expect(await dialog.locator("#nz-audit-copy-destination option").allTextContents()).toEqual([
      "Offsite backups (MinIO, acme-audit)",
    ]);
    expect(await dialog.locator("#nz-audit-copy-folder").inputValue()).toBe("audit-log");
    expect(await dialog.locator("#nz-audit-copy-url").isVisible()).toBe(false);
    // The name is asked for before anything is sent.
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();
    expect(await dialog.locator("#nz-audit-copy-name-error").textContent()).toBe(
      "Enter a name for this copy.",
    );
    await dialog.locator("#nz-audit-copy-name").fill("Security archive");
    await dialog.locator("#nz-audit-copy-folder").fill("../outside");
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();
    await dialog.locator("#nz-audit-copy-folder-error", { hasText: "Use letters" }).waitFor();
    await dialog.locator("#nz-audit-copy-folder").fill("audit-log");
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();
    expect(await toast("Copy added")).toContain("Copy added");
    await dialog.waitFor({ state: "hidden" });
    // No secret for storage: the page just shows the copy, in the section that stayed open.
    await row("Security archive").waitFor();
    expect(await page.locator("#nz-audit-copy-secret").isVisible()).toBe(false);
    expect(await words(row("Security archive"))).toContain("Offsite backups, in audit-log");

    await row("Security archive").getByRole("button", { name: "Send a test" }).click();
    expect(await toast(/^Sent\./)).toBe(
      "Sent. Look for audit-log/nearzero-test.jsonl.gz in the bucket.",
    );
    const [line] = lines("/acme-audit/audit-log/nearzero-test.jsonl.gz");
    expect(line).toMatchObject({
      id: "test",
      action: "audit-copy.tested",
      actor: { name: "Maya Lopez", email: OWNER.email },
    });
    // The page loads again after a test, and the keyboard is still on the button that was used.
    await page.waitForFunction(
      () => document.activeElement?.id.startsWith("nz-audit-copy-test-") === true,
      null,
      { timeout: 20_000 },
    );

    // The history arrives by itself: files named by day and by their first and last ids.
    const sent = await untilRow("Security archive", "sent");
    expect(await words(sent)).toMatch(/^Last sent .+, \d+ events so far$/);
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "/");
    const files = [...objects.keys()].filter((key) => key.includes(`/audit-log/${day}/`)).sort();
    expect(files[0]).toMatch(
      new RegExp(`^/acme-audit/audit-log/${day}/000000000001-\\d{12}\\.jsonl\\.gz$`),
    );
    const history = files.flatMap((key) => lines(key));
    expect(history.map((event) => Number(event.id))).toEqual(history.map((_, index) => index + 1));
    expect(history.map((event) => event.summary)).toContain(
      "Added the audit log copy Security archive",
    );
    expect(unsigned).toEqual([]);
    // With nothing failing the section is closed again on a fresh visit.
    expect(await section().evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(false);
  }, 240_000);

  test("a webhook copy's signing secret is shown once", async () => {
    await openCopies();
    await section().getByRole("button", { name: "Add a copy", exact: true }).click();
    const dialog = page.locator("#nz-audit-copy");
    await dialog.waitFor({ state: "visible" });
    await dialog.locator("#nz-audit-copy-name").fill("SIEM");
    await dialog.locator("#nz-audit-copy-kind").selectOption("webhook");
    expect(await dialog.locator("#nz-audit-copy-destination").isVisible()).toBe(false);
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();
    expect(await dialog.locator("#nz-audit-copy-url-error").textContent()).toContain(
      "Enter the address events are sent to",
    );
    await dialog.locator("#nz-audit-copy-url").fill("http://127.0.0.1/in");
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();
    await dialog
      .locator("#nz-audit-copy-url-error", { hasText: "The address starts with https://." })
      .waitFor();
    // Nothing listens for HTTPS there: this copy is the one that fails.
    await dialog.locator("#nz-audit-copy-url").fill(`https://127.0.0.1:${store.port}/in`);
    const header = dialog.locator("#nz-audit-copy-header");
    expect(await header.getAttribute("type")).toBe("password");
    await header.fill(`Authorization: Bearer ${HEADER_TOKEN}`);
    await page.waitForTimeout(400);
    await page.screenshot({ path: resolve(SHOTS, "e2e-add-webhook.png") });
    await dialog.getByRole("button", { name: "Add copy", exact: true }).click();

    const secret = page.locator("#nz-audit-copy-secret");
    await secret.waitFor({ state: "visible" });
    await dialog.waitFor({ state: "hidden" });
    shownSecret = (await secret.locator("[data-audit-copy-secret]").textContent()) ?? "";
    expect(shownSecret).toMatch(/^nzas_[A-Za-z0-9_-]{43}$/);
    expect(await secret.locator("[data-audit-copy-secret-copy]").getAttribute("data-copy")).toBe(
      shownSecret,
    );
    expect(await words(secret)).toContain("The secret is shown once.");
    await page.waitForTimeout(400);
    await page.screenshot({ path: resolve(SHOTS, "e2e-secret.png") });
    await secret.getByRole("button", { name: "Done", exact: true }).click();
    await secret.waitFor({ state: "hidden" });
    await row("SIEM").waitFor();
    expect(await words(row("SIEM"))).toContain("127.0.0.1");
    // Gone with its dialog, and never on the page or in what the API answers again.
    const html = await page.content();
    expect(html).not.toContain(shownSecret);
    expect(html).not.toContain(HEADER_TOKEN);
    const listed = JSON.stringify(await api.call("GET", "/audit-copies"));
    expect(listed).not.toContain(shownSecret);
    expect(listed).not.toContain(HEADER_TOKEN);
    expect(listed).not.toContain(KEYS.secretAccessKey);
  }, 120_000);

  test("a failing copy opens the section by itself and says why", async () => {
    const failing = await untilRow("SIEM", "failing");
    expect(await words(failing)).toMatch(/^Failing since .+\. Couldn't connect to 127\.0\.0\.1\.$/);
    // A fresh visit, no #copies in the address: it is open because something needs a look.
    expect(new URL(page.url()).hash).toBe("");
    expect(await section().evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(true);
    await section().scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(SHOTS, "e2e-failing.png") });
    await row("SIEM").getByRole("button", { name: "Send a test" }).click();
    expect(await toast("Couldn't connect")).toBe("Couldn't connect to 127.0.0.1.");
    // The log has the failure once, by Nearzero itself, and the test that didn't arrive.
    await page.goto(`${stack.consoleUrl}${auditPath}?area=security`);
    const events = await page.locator(".nz-audit-what").allTextContents();
    expect(
      events.filter((event) => event.startsWith("The audit log copy SIEM is failing")),
    ).toEqual(["The audit log copy SIEM is failing: Couldn't connect to 127.0.0.1"]);
    expect(events).toContain("Sent a test to the audit log copy SIEM, and it didn't arrive");
    expect(events).toContain("Sent a test to the audit log copy Security archive");
  }, 240_000);

  test("Edit keeps the kind, the secret and the header, and New secret shows a new one once", async () => {
    await openCopies();
    await row("SIEM").getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.locator("#nz-audit-copy");
    await dialog.waitFor({ state: "visible" });
    expect(await dialog.locator(".nz-dialog-title").textContent()).toBe("Edit copy");
    expect(await dialog.locator("#nz-audit-copy-kind").isVisible()).toBe(false);
    expect(await dialog.locator("#nz-audit-copy-name").inputValue()).toBe("SIEM");
    expect(await dialog.locator("#nz-audit-copy-url").inputValue()).toBe(
      `https://127.0.0.1:${store.port}/in`,
    );
    const header = dialog.locator("#nz-audit-copy-header");
    expect(await header.inputValue()).toBe("");
    expect(await header.getAttribute("placeholder")).toBe("Saved, leave blank to keep");
    await dialog.locator("#nz-audit-copy-name").fill("Collector");
    await dialog.getByRole("button", { name: "Save copy", exact: true }).click();
    expect(await toast("Copy saved")).toContain("Copy saved");
    await row("Collector").waitFor();
    expect(await page.locator("#nz-audit-copy-secret").isVisible()).toBe(false);
    const saved = await api.call<{ copies: { name: string; hasHeader: boolean }[] }>(
      "GET",
      "/audit-copies",
    );
    expect(saved.copies.find((copy) => copy.name === "Collector")?.hasHeader).toBe(true);

    await row("Collector").getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    await dialog.getByRole("button", { name: "New secret", exact: true }).click();
    const confirm = page.locator("#nz-audit-copy-new-secret");
    await confirm.waitFor({ state: "visible" });
    await dialog.waitFor({ state: "hidden" });
    expect(await words(confirm)).toContain("The secret in use now stops working at once.");
    await confirm.getByRole("button", { name: "Make a new secret", exact: true }).click();
    const secret = page.locator("#nz-audit-copy-secret");
    await secret.waitFor({ state: "visible" });
    const next = (await secret.locator("[data-audit-copy-secret]").textContent()) ?? "";
    expect(next).toMatch(/^nzas_[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(shownSecret);
    await secret.getByRole("button", { name: "Done", exact: true }).click();
    await secret.waitFor({ state: "hidden" });
    await row("Collector").waitFor();
    expect(await page.content()).not.toContain(next);

    // A storage copy's Edit has its own fields and no New secret.
    await row("Security archive").getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    expect(await dialog.getByRole("button", { name: "New secret" }).isVisible()).toBe(false);
    expect(await dialog.locator("#nz-audit-copy-url").isVisible()).toBe(false);
    expect(await dialog.locator("#nz-audit-copy-folder").inputValue()).toBe("audit-log");
    // A storage copy has no header, so nothing offers to remove one.
    const tick = dialog.getByRole("checkbox", { name: "Remove the saved header" });
    expect(await tick.isVisible()).toBe(false);
    await dialog.locator("#nz-audit-copy-folder").fill("security/audit");
    await dialog.getByRole("button", { name: "Save copy", exact: true }).click();
    expect(await toast("Copy saved")).toContain("Copy saved");
    await row("Security archive").locator("text=Offsite backups, in security/audit").waitFor();

    // A saved header can be taken away: the tick turns the field off, and the header is gone.
    await row("Collector").getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    await tick.check();
    expect(await header.isDisabled()).toBe(true);
    await tick.uncheck();
    expect(await header.isDisabled()).toBe(false);
    await tick.check();
    await dialog.getByRole("button", { name: "Save copy", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await row("Collector").waitFor();
    const without = await api.call<{ copies: { name: string; hasHeader: boolean }[] }>(
      "GET",
      "/audit-copies",
    );
    expect(without.copies.find((copy) => copy.name === "Collector")?.hasHeader).toBe(false);
    // With none saved the tick isn't offered, and the field is open again.
    await row("Collector").getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    expect(await tick.isVisible()).toBe(false);
    expect(await header.isDisabled()).toBe(false);
    expect(await header.getAttribute("placeholder")).not.toBe("Saved, leave blank to keep");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  }, 240_000);

  test("at five copies Add a copy is off and the ⓘ beside it says why", async () => {
    const address = `https://127.0.0.1:${store.port}/in`;
    const made: string[] = [];
    for (const name of [
      "Third",
      "Fourth",
      "Fifth, with a name long enough to need a second line on a phone",
    ]) {
      const added = await api.call<{ copy: { id: string } }>("POST", "/audit-copies", {
        kind: "webhook",
        name,
        url: address,
      });
      made.push(added.copy.id);
    }
    try {
      await openCopies();
      const add = section().getByRole("button", { name: "Add a copy", exact: true });
      expect(await add.isDisabled()).toBe(true);
      expect(await add.getAttribute("title")).toBeNull();
      const why = section().getByRole("button", { name: "Why a copy can't be added" });
      await why.click();
      const bubble = section().locator(".nz-audit-copies-add [data-infotip-bubble]");
      await bubble.waitFor({ state: "visible" });
      expect(await words(bubble)).toBe("A workspace can have 5 copies. Remove one to add another.");
      await page.screenshot({ path: resolve(SHOTS, "copies-limit.png") });
      await page.keyboard.press("Escape");

      // On a phone a long name wraps inside its row and the page never scrolls sideways.
      await page.setViewportSize({ width: 390, height: 844 });
      await openCopies();
      await noSidewaysScroll();
      const long = row("Fifth, with a name long enough");
      const fits = await long.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const label = element.querySelector(".nz-fold-row-label")?.getBoundingClientRect();
        return {
          inside: !!label && label.right <= box.right + 1 && label.left >= box.left - 1,
          lines: label ? Math.round(label.height / 16) : 0,
        };
      });
      expect(fits.inside).toBe(true);
      expect(fits.lines).toBeGreaterThan(1);
      await long.scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(SHOTS, "copies-long-name-390.png") });
      await page.setViewportSize({ width: 1280, height: 900 });

      // A dialog opens without what the last try said. One copy goes away behind the page's back,
      // so removing it here fails; the next Remove dialog must not show that failure again.
      await openCopies();
      await row("Third").getByRole("button", { name: "Remove", exact: true }).click();
      const remove = page.locator("#nz-audit-copy-remove");
      await remove.waitFor({ state: "visible" });
      await api.call("DELETE", `/audit-copies/${made[0]}`);
      await remove.getByRole("button", { name: "Remove copy", exact: true }).click();
      const failure = remove.locator("[data-form-error]");
      await failure.waitFor({ state: "visible" });
      expect(await words(failure)).toContain("That copy doesn't exist any more.");
      await remove.getByRole("button", { name: "Cancel", exact: true }).click();
      await remove.waitFor({ state: "hidden" });
      await row("Fourth").getByRole("button", { name: "Remove", exact: true }).click();
      await remove.waitFor({ state: "visible" });
      expect(await failure.isVisible()).toBe(false);
      expect(await words(remove)).toContain("Remove Fourth?");
      await remove.getByRole("button", { name: "Remove copy", exact: true }).click();
      expect(await toast("Copy removed")).toContain("Copy removed");
      await row("Fourth").waitFor({ state: "detached" });
    } finally {
      // Whatever happened above, the next tests start with the two copies they know.
      await page.setViewportSize({ width: 1280, height: 900 });
      for (const id of made) await api.call("DELETE", `/audit-copies/${id}`).catch(() => undefined);
    }
  }, 180_000);

  test("it reads well in every theme and on a phone", async () => {
    for (const theme of ["dusk", "light"]) {
      await context.addCookies([{ name: "nz_theme", value: theme, url: stack.consoleUrl }]);
      await page.setViewportSize({ width: 1280, height: 900 });
      await openCopies();
      await row("Collector").waitFor();
      await section().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(SHOTS, `e2e-${theme}.png`) });
      await row("Collector").getByRole("button", { name: "Edit", exact: true }).click();
      await page.locator("#nz-audit-copy").waitFor({ state: "visible" });
      // The dialog fades in: the picture is taken once it has.
      await page.waitForTimeout(400);
      await page.screenshot({ path: resolve(SHOTS, `e2e-${theme}-edit.png`) });
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 390, height: 844 });
      await openCopies();
      await row("Collector").waitFor();
      await noSidewaysScroll();
      // On a phone a copy's buttons sit under its words, inside the page.
      const [text, actions] = await Promise.all([
        row("Collector").locator(".nz-fold-row-text").boundingBox(),
        row("Collector").locator(".nz-audit-copy-actions").boundingBox(),
      ]);
      expect(actions?.y).toBeGreaterThanOrEqual((text?.y ?? 0) + (text?.height ?? 0));
      expect((actions?.x ?? 0) + (actions?.width ?? 0)).toBeLessThanOrEqual(390);
      await section().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(SHOTS, `e2e-${theme}-phone.png`) });
      await section().getByRole("button", { name: "Add a copy", exact: true }).click();
      await page.locator("#nz-audit-copy").waitFor({ state: "visible" });
      await noSidewaysScroll();
      await page.waitForTimeout(400);
      await page.screenshot({ path: resolve(SHOTS, `e2e-${theme}-phone-add.png`) });
      await page.keyboard.press("Escape");
    }
    await context.addCookies([{ name: "nz_theme", value: "dusk", url: stack.consoleUrl }]);
    await page.setViewportSize({ width: 1280, height: 900 });
  }, 180_000);

  test("removing a copy stops it and leaves what is stored", async () => {
    await openCopies();
    const stored = objects.size;
    expect(stored).toBeGreaterThan(1);
    await row("Security archive").getByRole("button", { name: "Remove", exact: true }).click();
    const dialog = page.locator("#nz-audit-copy-remove");
    await dialog.waitFor({ state: "visible" });
    expect(await words(dialog)).toContain("Remove Security archive?");
    expect(await words(dialog)).toContain(
      "Sending stops. What is already stored stays where it is.",
    );
    await dialog.getByRole("button", { name: "Remove copy", exact: true }).click();
    expect(await toast("Copy removed")).toContain("Copy removed");
    await row("Security archive").waitFor({ state: "detached" });
    expect(objects.size).toBeGreaterThanOrEqual(stored);
    await row("Collector").getByRole("button", { name: "Remove", exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    await dialog.getByRole("button", { name: "Remove copy", exact: true }).click();
    await section().locator("text=No copies yet.").waitFor();
    // With no copy left the destination can go too.
    const destinations = await api.call<{ destinations: { id: string }[] }>(
      "GET",
      "/backup-destinations",
    );
    await api.call("DELETE", `/backup-destinations/${destinations.destinations[0]?.id}`);
  }, 120_000);

  test("nothing went wrong in the browser", () => {
    expect(problems).toEqual([]);
  });
});
