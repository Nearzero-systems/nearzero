import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { CAPABILITIES, CAPABILITY_KEYS } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { connectFakeHost, type FakeHost, handoffFolder } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Round U2 in the browser, on the production build (spec 32.5, 32.6, 32.7, 32.9):
 * - Add user: inviting with two existing policies and one made with "New policy" (after an
 *   invitation that failed, which leaves the new policy in place and says so); "Set a password"
 *   with a new policy; an invalid email refused under the field before anything is sent; a
 *   member, who may not manage policies, never sees "New policy";
 * - API keys: the Resend card saves, shows only "Added" and the last 4 characters, and shows in
 *   Members & access (and the other way round), and Remove turns it off in both;
 * - Settings → Domain: the console's domain with its record, Copy and "Check again", reached
 *   from the Domains page's More menu and from About Nearzero, which has no checklist any more;
 *   Remove before it has HTTPS, and correcting a mistyped hostname on onboarding's address
 *   step (spec 45.4);
 * - the Add user dialog and the keys page at 375px in Light, Dark and Dusk: measured for
 *   sideways scrolling, clipped text and controls that can't be reached or pressed.
 *
 *   bun test e2e/round-u2.e2e.ts      (builds the console and runs the production build)
 *   E2E_SKIP_BUILD=1 bun test …       (runs the build already in dist/, after `bun run build`)
 *
 * Needs the development PostgreSQL; uses ports 4184 and 4484 (or NEARZERO_TEST_CONTROL_PORT and
 * NEARZERO_TEST_CONSOLE_PORT) and databases nz_u2_… (or NEARZERO_TEST_DATABASE_PREFIX). Resend
 * is a pretend one on a free local port (NEARZERO_RESEND_API_URL), so nothing leaves the
 * machine. Screenshots go to U2_SHOTS, or test-artifacts/round-u2/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = process.env.U2_SHOTS ?? resolve(CONSOLE_ROOT, "test-artifacts", "round-u2");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const MIA = { email: "mia@example.com", password: "mia's long password 1" };
const THEMES = ["light", "dark", "dusk"] as const;
type Theme = (typeof THEMES)[number];
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };
const RESEND_KEY = "re_e2e_card_key_77f0abcd";

interface SentEmail {
  to: string;
  from: string;
  subject: string;
  apiKey: string;
}

let stack: Stack;
let browser: Browser;
let host: FakeHost | null = null;
let resend: ReturnType<typeof Bun.serve> | null = null;
const emails: SentEmail[] = [];
let owner: ApiSession;
let ownerToken = "";
let miaToken = "";
const problems: string[] = [];

/** A pretend Resend: records what would have been sent and answers like the real API. */
function startResend(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.pathname !== "/emails") {
        return new Response("not found", { status: 404 });
      }
      const body = (await request.json()) as { from: string; to: string[]; subject: string };
      emails.push({
        to: body.to[0] ?? "",
        from: body.from,
        subject: body.subject,
        apiKey: (request.headers.get("authorization") ?? "").replace(/^Bearer /, ""),
      });
      return Response.json({ id: `email_${emails.length}` });
    },
  });
}

async function context(
  token: string,
  theme: Theme = "light",
  viewport = DESKTOP,
): Promise<BrowserContext> {
  const made = await browser.newContext({ viewport });
  await made.addCookies([
    { name: "nz_session", value: token, url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
  ]);
  made.on("page", (page) => watch(page));
  return made;
}

function watch(page: Page): void {
  page.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
  // Secrets never ride in an address (spec 21.9, 23.4).
  page.on("request", (request) => {
    const url = new URL(request.url());
    for (const name of ["password", "key", "apiKey"]) {
      if (url.searchParams.has(name)) problems.push(`${name} in an address: ${url.pathname}`);
    }
  });
}

async function open(token: string, path: string, theme: Theme = "light", viewport = DESKTOP) {
  const made = await context(token, theme, viewport);
  const page = await made.newPage();
  await page.goto(`${stack.consoleUrl}${path}`, { waitUntil: "networkidle" });
  return { context: made, page };
}

async function toast(page: Page, text: string): Promise<string> {
  const match = page.locator(".nz-toast", { hasText: text }).last();
  await match.waitFor();
  return ((await match.textContent()) ?? "").trim();
}

async function shot(page: Page, name: string, fullPage = false): Promise<void> {
  // Past an in-app refresh's cross-fade, so the picture is the settled page.
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(600);
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage });
}

/** Back to the top of the page, with nothing focused, for a picture of it as it opens. */
async function top(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    for (const el of [document.scrollingElement, ...document.querySelectorAll("main, .nz-main")]) {
      if (el) el.scrollTop = 0;
    }
  });
}

async function openAddUser(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Add user" }).click();
  await page.locator("#nz-add-user").waitFor({ state: "visible" });
  // Past the dialog's short opening fade.
  await page.waitForTimeout(250);
}

/** Opens New policy, names it and ticks the given capabilities by their labels. */
async function newPolicy(page: Page, name: string, capabilities: string[]): Promise<void> {
  const dialog = page.locator("#nz-add-user");
  await dialog.getByRole("button", { name: "New policy" }).click();
  const form = dialog.locator("[data-inline-policy]");
  await form.waitFor({ state: "visible" });
  await form.locator("#nz-add-user-policy-name").fill(name);
  for (const label of capabilities) {
    const box = form.getByRole("checkbox", { name: new RegExp(`^${label}`) });
    // A folded group (phones) opens to show its capabilities.
    if (!(await box.isVisible())) {
      const group = form.locator("[data-capability-fold]", { has: box });
      await group.locator("summary").click();
    }
    await box.check();
  }
  await form.getByRole("button", { name: "Save policy" }).click();
  await form.waitFor({ state: "hidden" });
}

/**
 * What 32.9 asks of a page or dialog at phone width, measured inside `root`: nothing scrolls
 * sideways, no text is cut off, and every control can be reached and pressed (scrolled to, it
 * is the element under its own centre, not covered by the sticky footer or anything else).
 */
async function phoneProblems(page: Page, root: string): Promise<string[]> {
  return page.evaluate(async (selector) => {
    const found: string[] = [];
    const scope = document.querySelector<HTMLElement>(selector);
    if (!scope) return [`${selector} isn't on the page`];
    const width = window.innerWidth;
    const doc = document.scrollingElement ?? document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) {
      found.push(`the page scrolls sideways (${doc.scrollWidth}px in ${doc.clientWidth}px)`);
    }
    const name = (el: Element) =>
      `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${
        typeof el.className === "string" && el.className
          ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : ""
      }> "${(el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30)}"`;
    // Screen-reader-only labels are clipped to a pixel on purpose.
    const shown = (el: Element) => {
      const box = el.getBoundingClientRect();
      return (
        !el.closest(".nz-visually-hidden") &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        box.width > 0 &&
        box.height > 0
      );
    };
    // Rows built to scroll sideways on purpose (the settings links, spec 18.1).
    const inSideScroller = (el: Element) => {
      for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (
          (style.overflowX === "auto" || style.overflowX === "scroll") &&
          up.scrollWidth > up.clientWidth + 1 &&
          up.closest("[data-scroll-current], .nz-tabs")
        ) {
          return true;
        }
      }
      return false;
    };
    const all = [scope, ...scope.querySelectorAll<HTMLElement>("*")];
    for (const el of all) {
      if (!shown(el) || inSideScroller(el)) continue;
      const style = getComputedStyle(el);
      if (style.overflowX !== "visible" && el.scrollWidth > el.clientWidth + 1) {
        const scrolls = style.overflowX === "auto" || style.overflowX === "scroll";
        found.push(`${scrolls ? "scrolls sideways" : "clips its content"}: ${name(el)}`);
      }
      const box = el.getBoundingClientRect();
      if (box.left < -0.5 || box.right > width + 0.5) {
        found.push(`off screen (${Math.round(box.left)}..${Math.round(box.right)}): ${name(el)}`);
      }
    }
    // Every text in it is whole: no ellipsis and nothing cut by its box.
    for (const el of all) {
      if (!shown(el) || inSideScroller(el)) continue;
      const style = getComputedStyle(el);
      if (style.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1) {
        found.push(`text cut short: ${name(el)}`);
      }
    }
    const controls = scope.querySelectorAll<HTMLElement>(
      "button, a[href], input:not([type=hidden]), select, textarea, summary",
    );
    for (const control of controls) {
      if (!shown(control) || inSideScroller(control)) continue;
      control.scrollIntoView({ block: "center", inline: "nearest" });
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      const box = control.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      const label = control.closest("label");
      const reached =
        hit !== null && (hit === control || control.contains(hit) || label?.contains(hit) === true);
      if (!reached)
        found.push(
          `can't be pressed (covered by ${hit ? name(hit) : "nothing"}): ${name(control)}`,
        );
      if (box.width < 1 || box.height < 1) found.push(`has no size: ${name(control)}`);
    }
    return found;
  }, root);
}

/** Puts the owner back at one step of the setup, which the console never does once it has ended. */
async function backInSetup(step: string): Promise<void> {
  const db = new SQL(stack.env.DATABASE_URL as string, { max: 1 });
  await db`update person set onboarding_step = ${step}, onboarding_completed_at = null
    where email = ${OWNER.email}`;
  await db.close();
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  resend = startResend();
  const handoff = await handoffFolder("round-u2");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "u2",
    controlPort: 4184,
    consolePort: 4484,
    databasePrefix: "nz_u2",
    env: {
      NEARZERO_RESEND_API_URL: `http://127.0.0.1:${resend.port}`,
      NEARZERO_RUNNER_HANDOFF_DIR: handoff,
      NEARZERO_PUBLIC_IP: "203.0.113.10",
      // DNS lookups go nowhere, so checks say they couldn't look the name up.
      NEARZERO_DNS_RESOLVERS: "127.0.0.1:9",
    },
  });
  host = await connectFakeHost(stack.controlUrl, handoff);
  await stack.createOwner(OWNER.email, OWNER.password);
  owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  const named = await owner.call<{ workspace: { slug: string } }>("POST", "/onboarding/workspace", {
    name: "Maya Lopez",
    workspaceName: "Acme",
  });
  expect(named.workspace.slug).toBe("acme");
  await owner.call("POST", "/onboarding/finish");
  await owner.call("POST", "/workspace/policies", {
    name: "Developers",
    capabilities: ["projects.create", "services.create"],
    scope: { allServers: true },
  });
  await owner.call("POST", "/workspace/policies", { name: "Support", capabilities: [] });
  await owner.call("POST", "/workspace/members", {
    email: MIA.email,
    role: "member",
    policyIds: [],
    password: MIA.password,
  });
  const mia = await ApiSession.signIn(stack.consoleUrl, MIA.email, MIA.password);
  await mia.call("POST", "/onboarding/name", { name: "Mia Member" });
  ownerToken = owner.sessionToken();
  miaToken = mia.sessionToken();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  host?.runner.releaseBuilds();
  await host?.close();
  await stack?.stop();
  resend?.stop(true);
}, 120_000);

interface PolicyRow {
  id: string;
  name: string;
  capabilities: string[];
  holders: { email: string }[];
}

describe("Add user with policies (spec 32.6)", () => {
  test("inviting with two existing policies and one new one; a failed try keeps the new policy", async () => {
    const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings/members");
    await openAddUser(page);
    const dialog = page.locator("#nz-add-user");
    // The workspace's policies, any number of them.
    expect(await dialog.locator("[data-add-policy-list] label").allTextContents()).toEqual([
      "Developers",
      "Support",
    ]);
    await dialog.getByRole("checkbox", { name: "Developers" }).check();
    await dialog.getByRole("checkbox", { name: "Support" }).check();

    // New policy: the same groups, capabilities and one-line explanations as Access policies.
    await dialog.getByRole("button", { name: "New policy" }).click();
    const form = dialog.locator("[data-inline-policy]");
    const rows = form.locator(".nz-check--hinted");
    expect(await rows.count()).toBe(CAPABILITY_KEYS.length);
    for (const [index, key] of CAPABILITY_KEYS.entries()) {
      const row = rows.nth(index);
      expect(await row.locator(".nz-check-hint").textContent()).toBe(CAPABILITIES[key].hint);
      expect((await row.locator(".nz-check-body > span").first().textContent())?.trim()).toBe(
        CAPABILITIES[key].label,
      );
    }
    expect(await form.locator(".nz-capability-fold-title").allTextContents()).toEqual([
      "Projects and services",
      "Git and SSH",
      "Servers",
      "Backups",
      "Notifications",
      "Workspace settings",
    ]);
    // Its own rules, from the server: a name that's taken is refused under the field.
    await form.locator("#nz-add-user-policy-name").fill("developers");
    await form.locator("#nz-add-user-policy-name").press("Enter");
    await form.locator("#nz-add-user-policy-name-error").waitFor({ state: "visible" });
    expect(await form.locator("#nz-add-user-policy-name-error").textContent()).toBe(
      'There is already a policy called "developers".',
    );
    // Cancel discards only the new policy.
    await dialog.locator("#nz-add-user-email").fill(MIA.email);
    await form.getByRole("button", { name: "Cancel" }).click();
    await form.waitFor({ state: "hidden" });
    expect(await dialog.locator("#nz-add-user-email").inputValue()).toBe(MIA.email);
    expect(await dialog.locator("[data-add-policy-list] input:checked").count()).toBe(2);
    expect((await owner.call<{ count: number }>("GET", "/workspace/policies")).count).toBe(2);

    await newPolicy(page, "Release managers", ["Delete projects", "Delete services"]);
    // Saved, chosen for this person, and the rest of the dialog as it was.
    expect(await dialog.locator("[data-add-policy-list] label").allTextContents()).toEqual([
      "Developers",
      "Release managers",
      "Support",
    ]);
    expect(await dialog.locator("[data-add-policy-list] input:checked").count()).toBe(3);
    expect(await dialog.locator("#nz-add-user-email").inputValue()).toBe(MIA.email);
    await shot(page, "add-user-new-policy-desktop-light");

    // Mia is already a member: the invitation fails, and the new policy stays.
    await dialog.getByRole("button", { name: "Create invitation" }).click();
    await dialog.locator("#nz-add-user-email-error").waitFor({ state: "visible" });
    expect(await dialog.locator("#nz-add-user-email-error").textContent()).toBe(
      "User is already a member of this workspace",
    );
    expect(await dialog.locator("[data-add-policy-kept]").textContent()).toBe(
      'The policy "Release managers" was created and stays in Access policies.',
    );
    const kept = await owner.call<{ policies: PolicyRow[] }>("GET", "/workspace/policies");
    expect(
      kept.policies.find((policy) => policy.name === "Release managers")?.capabilities,
    ).toEqual(["projects.delete", "services.delete"]);
    await shot(page, "add-user-failed-keeps-policy-desktop-light");

    await dialog.locator("#nz-add-user-email").fill("dev@example.com");
    await dialog.getByRole("button", { name: "Create invitation" }).click();
    await dialog.locator("[data-add-result]").waitFor({ state: "visible" });
    expect(await dialog.locator("[data-add-result-title]").textContent()).toBe(
      "Invitation created for dev@example.com",
    );
    const { invitations } = await owner.call<{
      invitations: { email: string; policies: { name: string }[] }[];
    }>("GET", "/workspace/invitations");
    expect(
      invitations.find((item) => item.email === "dev@example.com")?.policies.map((p) => p.name),
    ).toEqual(["Developers", "Release managers", "Support"]);
    // Closing brings the page's lists up to date.
    await dialog.getByRole("button", { name: "Done" }).click();
    await page.getByRole("tab", { name: /Access policies\s*3/ }).waitFor();
    await made.close();
  }, 120_000);

  test("set a password with a new policy", async () => {
    const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings/members");
    await openAddUser(page);
    const dialog = page.locator("#nz-add-user");
    await dialog.getByRole("radio", { name: "Set a password" }).check();
    await dialog.locator("#nz-add-user-email").fill("nora@example.com");
    await dialog.getByRole("button", { name: "Generate" }).click();
    const password = await dialog.locator("#nz-add-user-password").inputValue();
    expect(password).toHaveLength(16);
    await newPolicy(page, "Night shift", ["Manage notification channels"]);
    await dialog.locator("[data-add-submit]").click();
    await dialog.locator("[data-add-result]").waitFor({ state: "visible" });
    expect(await dialog.locator("[data-add-result-title]").textContent()).toBe(
      "nora@example.com can sign in now",
    );
    const nora = await ApiSession.signIn(stack.consoleUrl, "nora@example.com", password);
    const workspace = await nora.call<{ role: string; capabilities: string[] }>(
      "GET",
      "/workspace",
    );
    expect(workspace).toMatchObject({ role: "member", capabilities: ["notifications.manage"] });
    const { policies } = await owner.call<{ policies: PolicyRow[] }>("GET", "/workspace/policies");
    expect(policies.find((policy) => policy.name === "Night shift")?.holders).toEqual([
      expect.objectContaining({ email: "nora@example.com" }),
    ]);
    await made.close();
  }, 90_000);

  test("a release that lands while the tab is open: the next page loads afresh once, and Show and the sidebar button work (spec 32.38)", async () => {
    // Only a built console names its script by build; the dev server's never changes.
    if (process.env.E2E_CONSOLE === "dev") return;
    for (const older of [false, true]) {
      const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings/general");
      // The next pages come from the new release: the console script under a new address.
      await page.route(/\/acme\/dashboard\/(settings\/members|agent)$/, async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(
          /(Document\.astro_astro_type_script_index_0_lang\.[\w-]+\.js)/g,
          "$1?release=next",
        );
        await route.fulfill({ response, body });
      });
      await page.evaluate((older) => {
        Object.assign(window, { nzBeforeRelease: true });
        // An older release (1.2.0 and before) doesn't say its script is running.
        if (older) Reflect.deleteProperty(window, "nzConsoleScript");
      }, older);
      // An in-app page never fires load; the fresh load does.
      const loaded = page.waitForEvent("load", { timeout: 15_000 });
      await page.locator('a[href$="/settings/members"]:visible').first().click();
      await loaded;
      await page.waitForURL(/\/settings\/members$/);
      await page.waitForLoadState("networkidle");
      const after = await page.evaluate(() => ({
        fresh: !("nzBeforeRelease" in window),
        scripts: document.querySelectorAll('script[src*="?release=next"]').length,
      }));
      expect(after, `older ${older}`).toEqual({ fresh: true, scripts: 1 });

      await openAddUser(page);
      const dialog = page.locator("#nz-add-user");
      await dialog.getByRole("radio", { name: "Set a password" }).check();
      const input = dialog.locator("#nz-add-user-password");
      // The eye is there once something is typed (spec 50.2).
      const show = dialog.locator("[data-secret-eye]");
      expect(await show.isVisible()).toBe(false);
      const state = async () => ({
        type: await input.getAttribute("type"),
        label: await show.getAttribute("aria-label"),
      });
      await input.fill("a long password 1");
      await show.click();
      expect(await state()).toEqual({ type: "text", label: "Hide password" });
      await show.click();
      expect(await state()).toEqual({ type: "password", label: "Show password" });
      // Generate shows what it made, and the button says so.
      await dialog.getByRole("button", { name: "Generate" }).click();
      expect(await state()).toEqual({ type: "text", label: "Hide password" });
      // Opened again, the password is hidden and the button says Show.
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await openAddUser(page);
      await dialog.getByRole("radio", { name: "Set a password" }).check();
      expect(await state()).toEqual({ type: "password", label: "Show password" });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });

      // On to the Agent page in the same release: no fresh load, and the sidebar button works.
      await page.evaluate(() => Object.assign(window, { nzSameRelease: true }));
      await page.locator('a[href$="/dashboard/agent"]:visible').first().click();
      await page.waitForURL(/\/dashboard\/agent$/);
      await page.waitForLoadState("networkidle");
      expect(await page.evaluate(() => "nzSameRelease" in window)).toBe(true);
      const nav = page.locator("[data-primary-nav]");
      const want = (await nav.getAttribute("data-state")) === "open" ? "closed" : "open";
      await page.locator("[data-nav-toggle]").click();
      await page.waitForFunction(
        (want) => document.querySelector("[data-primary-nav]")?.getAttribute("data-state") === want,
        want,
        { timeout: 2_000 },
      );
      // And it stays: a second handler would have put it back.
      await page.waitForTimeout(500);
      expect(await nav.getAttribute("data-state")).toBe(want);
      await made.close();
    }
  }, 120_000);

  test("an email that isn't one is refused under the field, before anything is sent", async () => {
    const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings/members");
    let sent = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/api\/v1\/workspace\/(invitations|members)$/.test(request.url())
      ) {
        sent++;
      }
    });
    await openAddUser(page);
    const dialog = page.locator("#nz-add-user");
    for (const wrong of ["not-an-email", "dev@example", "a@b.c", "dev <dev@example.com>"]) {
      await dialog.locator("#nz-add-user-email").fill(wrong);
      await dialog.getByRole("button", { name: "Create invitation" }).click();
      const error = dialog.locator("#nz-add-user-email-error");
      await error.waitFor({ state: "visible" });
      expect({ wrong, message: await error.textContent() }).toEqual({
        wrong,
        message: "Use a valid email address.",
      });
      expect(await dialog.locator("#nz-add-user-email").getAttribute("aria-invalid")).toBe("true");
    }
    // The message sits right under the field.
    const field = await dialog.locator("#nz-add-user-email").boundingBox();
    const message = await dialog.locator("#nz-add-user-email-error").boundingBox();
    expect(field && message && message.y >= field.y + field.height - 1).toBe(true);
    expect(message && field && message.y - (field.y + field.height) < 12).toBe(true);
    await page.waitForTimeout(300);
    expect(sent).toBe(0);
    await made.close();
  }, 60_000);

  test("a member, who may not manage policies, never sees New policy", async () => {
    const { context: made, page } = await open(miaToken, "/acme/dashboard/settings/members");
    expect(await page.locator(".nz-empty-title").textContent()).toBe(
      "You do not have access to this section.",
    );
    expect(await page.locator("[data-add-policy-new]").count()).toBe(0);
    expect(await page.getByRole("button", { name: "New policy" }).count()).toBe(0);
    const refused = await page.request.post(`${stack.consoleUrl}/api/v1/workspace/policies`, {
      data: { name: "Mine", capabilities: [] },
      headers: { origin: stack.consoleUrl },
    });
    expect(refused.status()).toBe(403);
    const me = await page.request.get(`${stack.consoleUrl}/api/v1/workspace`);
    expect(((await me.json()) as { can: { managePolicies: boolean } }).can.managePolicies).toBe(
      false,
    );
    // The owner, who may, does see it.
    const ownerPage = await open(ownerToken, "/acme/dashboard/settings/members");
    await openAddUser(ownerPage.page);
    expect(await ownerPage.page.locator("[data-add-policy-new]").isVisible()).toBe(true);
    await ownerPage.context.close();
    await made.close();
  }, 60_000);
});

describe("Resend in API keys (spec 32.7)", () => {
  test("saved on the card, it shows in Members, and back; Remove turns both off", async () => {
    const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings/api-keys");
    const card = page.locator('[data-key-card="email"]');
    expect(await card.locator(".nz-key-title").textContent()).toBe("Resend");
    expect(await card.textContent()).toContain(
      "Sends this workspace's invitation and notification email.",
    );
    expect(await card.textContent()).toContain("Get a key at resend.com");
    await card.getByText("Not added", { exact: true }).waitFor();
    // Who may edit it is Members' own rule: owners and admins.
    await card.locator("#nz-key-input-email").fill(RESEND_KEY);
    await card.locator("#nz-key-sender-email").fill("Acme <team@acme.test>");
    await card.getByRole("button", { name: "Add key" }).click();
    expect(await toast(page, "Saved.")).toContain(
      "Saved. A test email was sent to owner@example.com. Check that it arrived.",
    );
    await card.getByText("Added", { exact: true }).waitFor();
    expect(await card.locator("[data-resend-last-four]").textContent()).toBe("…abcd");
    expect(await page.content()).not.toContain("e2e_card_key");
    expect(emails.at(-1)).toMatchObject({
      to: OWNER.email,
      from: "Acme <team@acme.test>",
      apiKey: RESEND_KEY,
      subject: "Nearzero invitation emails are working",
    });
    await shot(page, "keys-resend-added-desktop-light");

    // The same setting in Members & access.
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/members`, {
      waitUntil: "networkidle",
    });
    const strip = page.locator("[data-email-strip]");
    expect(await strip.textContent()).toContain("Invitation emails are on");
    expect(await strip.textContent()).toContain(
      "Sent from Acme <team@acme.test> with your Resend key re_…abcd.",
    );
    // Changed there (a new sender, the key kept), it shows on the card.
    await strip.getByRole("button", { name: "Change" }).click();
    const dialog = page.locator("#nz-email-dialog");
    await dialog.locator("#nz-email-from").fill("Acme Team <hello@acme.test>");
    await dialog.getByRole("button", { name: "Save and send a test" }).click();
    await toast(page, "A test email was sent");
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/api-keys`, {
      waitUntil: "networkidle",
    });
    expect(await card.locator("[data-resend-last-four]").textContent()).toBe("…abcd");
    expect(await card.locator("#nz-key-sender-email").inputValue()).toBe(
      "Acme Team <hello@acme.test>",
    );
    expect(await card.textContent()).toContain("From Acme Team <hello@acme.test>");

    // Remove, with the same second click as the other keys.
    await card.getByRole("button", { name: "Remove" }).click();
    await card.getByRole("button", { name: "Confirm remove" }).click();
    await toast(page, "Key removed");
    await card.getByText("Not added", { exact: true }).waitFor();
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/members`, {
      waitUntil: "networkidle",
    });
    expect(await page.locator("[data-email-strip]").textContent()).toContain(
      "Invitation emails are off",
    );
    await made.close();
  }, 120_000);
});

describe("Settings → Domain and About Nearzero (spec 32.5)", () => {
  test("About has no checklist; the domain is set up under Settings → Domain", async () => {
    const { context: made, page } = await open(ownerToken, "/acme/dashboard/settings");
    const about = (await page.locator(".nz-settings-body").textContent()) ?? "";
    for (const gone of [
      "First-time setup",
      "Finish connecting",
      "Deploy the first application",
      "management URL",
    ]) {
      expect(about).not.toContain(gone);
    }
    expect(about).toContain("Version");
    expect(about).toContain("Server IP");
    expect(await page.locator(".nz-settings-links a").allTextContents()).toContain("Domain");
    await shot(page, "about-desktop-light");
    await page.getByRole("link", { name: "Configure domain" }).click();
    await page.waitForURL(/\/acme\/dashboard\/settings\/domain$/);

    // The Domains page's More menu leads here too.
    await page.goto(`${stack.consoleUrl}/acme/dashboard/domains`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: /Console domain/ }).click();
    await page.waitForURL(/\/acme\/dashboard\/settings\/domain$/);
    await page.locator("[data-console-domain]").waitFor();
    expect(
      await page.locator("[data-console-domain-state]").getAttribute("data-console-domain-state"),
    ).toBe("needs_setup");

    await page.locator("#nz-public-host").fill("console.acme.test");
    await page.locator("#nz-public-email").fill("ops@acme.test");
    await page.getByRole("button", { name: "Save and request HTTPS" }).click();
    expect(await toast(page, "Saved.")).toContain(
      "Saved. Add the record console.acme.test A 203.0.113.10; HTTPS starts once it points here.",
    );
    await page.locator("[data-console-domain-record]").waitFor();
    expect(
      await page.locator("[data-console-domain-state]").getAttribute("data-console-domain-state"),
    ).toBe("dns");
    const record = page.locator("[data-console-domain-record] .nz-record-field");
    expect(await record.locator("dd").allTextContents()).toEqual([
      "A",
      "console.acme.test",
      "203.0.113.10",
    ]);
    // Until it has HTTPS, the hostname can still be changed or removed (spec 45.4).
    expect(await page.locator("[data-console-domain-change-note]").textContent()).toBe(
      "Until it has HTTPS, you can change this hostname or remove it.",
    );
    expect(await page.locator("[data-console-domain-certificate]").textContent()).toBe(
      "Requested once DNS points here",
    );
    // Copy gives the record's name and value.
    await made.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: stack.consoleUrl,
    });
    await page.getByRole("button", { name: "Copy record name" }).click();
    await toast(page, "Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("console.acme.test");
    await page.getByRole("button", { name: "Copy record value" }).click();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("203.0.113.10");
    // Check again asks DNS now. The answer is held back so the button's own "Checking DNS…" shows
    // for as long as it takes: the 15-second watch asks too, but never writes that.
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const check = "**/api/v1/about/address/check";
    const answered: Promise<void>[] = [];
    await page.route(check, (route) => {
      // Already let through if the route is taken away first.
      const done = held.then(() => route.continue()).catch(() => {});
      answered.push(done);
      return done;
    });
    await page.getByRole("button", { name: "Check again" }).click();
    await page
      .locator("[data-console-domain-checked]", { hasText: "Checking DNS…" })
      .waitFor({ timeout: 5_000 });
    release();
    await Promise.all(answered);
    await page.unroute(check);
    await page.locator("[data-console-domain-checked]", { hasText: "Checked just now" }).waitFor();
    expect(await page.locator("[data-console-domain-summary]").textContent()).toBe(
      "Couldn't look up console.acme.test just now. Try again in a moment.",
    );
    await shot(page, "domain-desktop-light");

    // Remove asks first, then forgets the hostname and keeps the certificate email (spec 45.4).
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    const remove = page.locator("#nz-console-domain-remove");
    await remove.waitFor();
    expect(await remove.locator("p").first().textContent()).toContain(
      "Nearzero stops answering at console.acme.test and forgets it",
    );
    await remove.getByRole("button", { name: "Remove hostname" }).click();
    expect(await toast(page, "Removed")).toContain(
      "Removed console.acme.test. Nearzero no longer answers there.",
    );
    await page.locator('[data-console-domain-state="needs_setup"]').waitFor();
    expect(await page.locator("#nz-public-host").inputValue()).toBe("");
    expect(await page.locator("#nz-public-email").inputValue()).toBe("ops@acme.test");
    expect(await page.getByRole("button", { name: "Remove", exact: true }).count()).toBe(0);

    // The setup's address step, for an owner who got that far (it doesn't open once the setup has
    // ended, spec 49.9): a mistyped hostname is corrected where it was typed.
    await page.goto(`${stack.consoleUrl}/onboarding/address`);
    await page.waitForURL(/\/acme\/dashboard\/agent$/);
    await backInSetup("address");
    await page.goto(`${stack.consoleUrl}/onboarding/address`, { waitUntil: "networkidle" });
    await page.locator("#nz-public-host").fill("consle.acme.test");
    await page.getByRole("button", { name: "Save and request HTTPS" }).click();
    await page.locator("[data-console-domain-record]").waitFor();
    // Saving reloads this page in full: its scripts load before the buttons work.
    await page.waitForLoadState("networkidle");
    expect(await page.locator(".nz-gate-title").textContent()).toContain("Point your domain here");
    const redo = page.getByRole("button", { name: "Use a different hostname" });
    await redo.click();
    expect(await redo.getAttribute("aria-expanded")).toBe("true");
    const field = page.locator("#nz-public-host");
    expect(await field.inputValue()).toBe("consle.acme.test");
    await field.fill("console.acme.test");
    await page.getByRole("button", { name: "Save and request HTTPS" }).click();
    await page
      .locator("[data-console-domain-record] .nz-record-value", { hasText: "console.acme.test" })
      .waitFor();
    // Both of the console's routes on the host now answer for the corrected name.
    for (const key of ["nearzero-console", "nearzero-console-runner"]) {
      expect(
        (host?.runner.routes.get(key) as { hostnames: string[] } | undefined)?.hostnames,
      ).toEqual(["console.acme.test"]);
    }
    // It doesn't have to be live before the setup moves on; the last page says where it stands.
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Continue while it's checked" }).click();
    await page.waitForURL(/\/onboarding\/ready$/);
    expect(await page.locator(".nz-setup-list").textContent()).toContain("console.acme.test");
    await owner.call("POST", "/onboarding/finish");
    await owner.call("DELETE", "/about/public-domain");
    expect(host?.runner.routes.has("nearzero-console")).toBe(false);
    // Saved again for the phone width checks below, which show its record.
    await owner.call("PUT", "/about/public-domain", {
      hostname: "console.acme.test",
      email: "ops@acme.test",
    });

    // The old checklist link leads here, with or without the workspace in the address.
    const address = await owner.call<{ checklist: { consoleAddress: { link: string } } }>(
      "GET",
      "/about/address",
    );
    expect(address.checklist.consoleAddress.link).toBe("/dashboard/settings/domain");
    await page.goto(`${stack.consoleUrl}${address.checklist.consoleAddress.link}`);
    await page.waitForURL(/\/acme\/dashboard\/settings\/domain$/);
    await made.close();

    // Members aren't administrators of the install: no Domain entry, and a refusal by address.
    const member = await open(miaToken, "/acme/dashboard/settings");
    expect(await member.page.locator(".nz-settings-links a").allTextContents()).toEqual([
      "About Nearzero",
      "Profile",
    ]);
    const refused = await member.page.goto(`${stack.consoleUrl}/acme/dashboard/settings/domain`);
    expect(refused?.status()).toBe(403);
    await member.context.close();
  }, 120_000);
});

describe("phone width, every theme (spec 32.9)", () => {
  for (const theme of THEMES) {
    test(`Add user and the keys page at 375px in ${theme}`, async () => {
      const { context: made, page } = await open(
        ownerToken,
        "/acme/dashboard/settings/members",
        theme,
        PHONE,
      );
      await openAddUser(page);
      const dialog = page.locator("#nz-add-user");
      // A full-height sheet.
      const sheet = await dialog.boundingBox();
      expect(sheet).toMatchObject({ x: 0, y: 0, width: PHONE.width, height: PHONE.height });
      await dialog.locator("#nz-add-user-email").fill("phone@example.com");
      await dialog.getByRole("button", { name: "New policy" }).click();
      const folds = dialog.locator("[data-capability-fold]");
      // The capability groups fold on phones.
      expect(await folds.count()).toBe(6);
      for (let index = 0; index < 6; index++) {
        expect(await folds.nth(index).evaluate((fold) => (fold as HTMLDetailsElement).open)).toBe(
          false,
        );
      }
      await shot(page, `add-user-phone-${theme}`);
      expect(await phoneProblems(page, "#nz-add-user")).toEqual([]);
      // Opened, every capability is reachable too.
      for (let index = 0; index < 6; index++) {
        await folds.nth(index).locator("summary").click();
      }
      await dialog.getByRole("checkbox", { name: /^Manage DNS/ }).check();
      expect(await folds.nth(5).locator("[data-capability-count]").textContent()).toBe("1 chosen");
      expect(await phoneProblems(page, "#nz-add-user")).toEqual([]);
      await dialog.locator("[data-inline-policy]").evaluate((el) => el.scrollIntoView());
      await shot(page, `add-user-phone-${theme}-groups-open`);
      // Set a password's fields too.
      await dialog.getByRole("button", { name: "Cancel" }).first().click();
      await dialog.getByRole("radio", { name: "Set a password" }).check();
      expect(await phoneProblems(page, "#nz-add-user")).toEqual([]);
      await page.keyboard.press("Escape");

      await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/api-keys`, {
        waitUntil: "networkidle",
      });
      expect(await phoneProblems(page, ".nz-settings-main")).toEqual([]);
      await top(page);
      await shot(page, `keys-phone-${theme}`);
      await page.locator('[data-key-card="email"]').evaluate((card) => card.scrollIntoView());
      await shot(page, `keys-phone-${theme}-resend`);

      await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/domain`, {
        waitUntil: "networkidle",
      });
      expect(await phoneProblems(page, ".nz-settings-main")).toEqual([]);
      await top(page);
      await shot(page, `domain-phone-${theme}`);
      await page
        .locator("[data-console-domain-record]")
        .evaluate((record) => record.scrollIntoView());
      await shot(page, `domain-phone-${theme}-record`);

      await page.goto(`${stack.consoleUrl}/acme/dashboard/settings`, { waitUntil: "networkidle" });
      expect(await phoneProblems(page, ".nz-about-facts")).toEqual([]);
      await top(page);
      await shot(page, `about-phone-${theme}`);
      await made.close();
    }, 120_000);
  }

  test("desktop screenshots in Dusk", async () => {
    const { context: made, page } = await open(
      ownerToken,
      "/acme/dashboard/settings/members",
      "dusk",
    );
    await openAddUser(page);
    await page.locator("#nz-add-user").getByRole("button", { name: "New policy" }).click();
    await shot(page, "add-user-new-policy-desktop-dusk");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    for (const [path, name] of [
      ["/acme/dashboard/settings/api-keys", "keys-desktop-dusk"],
      ["/acme/dashboard/settings/domain", "domain-desktop-dusk"],
      ["/acme/dashboard/settings", "about-desktop-dusk"],
    ] as const) {
      await page.goto(`${stack.consoleUrl}${path}`, { waitUntil: "networkidle" });
      await shot(page, name);
    }
    await made.close();
  });

  test("no script or console errors, and no secret in an address", () => {
    expect(problems).toEqual([]);
  });
});
