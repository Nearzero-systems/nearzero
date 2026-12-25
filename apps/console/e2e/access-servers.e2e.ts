import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Spec 32.11 in the browser: the access dialog, for a member and for a policy, lists every
 * server in the workspace and the Nearzero host (the first workspace may use it), where it used
 * to say "No servers yet". Ticking Nolimit gives the member exactly Nolimit, and "All servers,
 * including new ones" still saves. Checked in Light, Dark and Dusk at 375 and 1440px, with
 * nothing scrolling sideways.
 *
 *   bun test e2e/access-servers.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …             (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4196 and 4496 and a database named nz_as_….
 * Screenshots go to test-artifacts/access-servers/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "access-servers");
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 1440] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "owner@example.com", password: "access-password-1" };
const MEMBER = { email: "mia@example.com", password: "member-password-1" };
const LISTED = ["Nearzero host", "Nolimit", "Superblocks"];

let stack: Stack;
let owner: ApiSession;
let browser: Browser;
let workspace = "";
let personId = "";
let nolimit = "";
const problems: string[] = [];

async function newPage(
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const base = stack.consoleUrl;
  await context.addCookies([
    { name: "nz_session", value: owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => problems.push(`${theme} ${width}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${theme} ${width}: ${message.text()}`);
    }
  });
  return { context, page };
}

async function membersPage(page: Page, tab: "people" | "policies"): Promise<void> {
  const query = tab === "policies" ? "?tab=policies" : "";
  const response = await page.goto(
    `${stack.consoleUrl}/${workspace}/dashboard/settings/members${query}`,
    { waitUntil: "load", timeout: 120_000 },
  );
  expect(response?.status()).toBe(200);
}

/** The server rows an access editor shows, by name. */
async function serverRows(page: Page, editor: string): Promise<string[]> {
  const rows = page.locator(`${editor} [data-servers] label`);
  const names: string[] = [];
  for (let index = 0; index < (await rows.count()); index++) {
    names.push(((await rows.nth(index).locator("span").first().textContent()) ?? "").trim());
  }
  return names;
}

/** Nothing wider than the screen inside `selector`. */
async function sideways(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((within) => {
    const wide: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) wide.push(`page ${root.scrollWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>(`${within}, ${within} *`)) {
      if (element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
    }
    return wide;
  }, selector);
}

async function memberScope() {
  const access = await owner.call<{
    direct: { scope: { allServers: boolean; serverIds: string[] } };
  }>("GET", `/workspace/members/${personId}/access`);
  return access.direct.scope;
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "as",
    controlPort: 4196,
    consolePort: 4496,
    databasePrefix: "nz_as",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await owner.call("POST", "/onboarding/workspace", { name: "Ana Ortiz", workspaceName: "Acme" });
  await owner.call("POST", "/onboarding/finish");
  workspace = (await owner.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace
    .slug;
  const pair = await owner.call<{ publicKey: string; privateKey: string }>(
    "POST",
    "/ssh-keys/generate",
    { type: "ed25519", name: "deploy" },
  );
  const key = await owner.call<{ key: { id: string } }>("POST", "/ssh-keys", {
    name: "deploy",
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
  });
  for (const [name, address] of [
    ["Nolimit", "198.51.100.41"],
    ["Superblocks", "198.51.100.42"],
  ] as const) {
    const created = await owner.call<{ server: { id: string } }>("POST", "/servers", {
      name,
      sshKeyId: key.key.id,
      address,
      sshUser: "root",
    });
    if (name === "Nolimit") nolimit = created.server.id;
  }
  const added = await owner.call<{ member: { person: { id: string } } }>(
    "POST",
    "/workspace/members",
    { email: MEMBER.email, role: "member", policyIds: [], password: MEMBER.password },
  );
  personId = added.member.person.id;
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await stack?.stop();
});

describe("the access dialog lists the servers (spec 32.11)", () => {
  test("for a member, in each theme at 375 and 1440px: every server and the host; ticking Nolimit gives exactly Nolimit", async () => {
    let saved = false;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(theme, width);
        try {
          await membersPage(page, "people");
          await page.locator("[data-member-access]").first().dispatchEvent("click");
          const dialog = page.locator("#nz-member-access");
          await dialog.waitFor({ state: "visible" });
          await dialog.locator("[data-access-body]").waitFor({ state: "visible" });
          const editor = "#nz-member-access-editor";
          expect(await serverRows(page, editor)).toEqual(LISTED);
          expect(await page.locator(`${editor} >> text=No servers yet`).count()).toBe(0);
          const tick = page.locator(`${editor} input[data-server][value="${nolimit}"]`);
          if (!saved) {
            await tick.scrollIntoViewIfNeeded();
            await tick.check();
            await dialog.evaluate((element) => element.setAttribute("data-before-save", ""));
            await dialog.locator("[data-access-save]").click();
            await dialog.waitFor({ state: "hidden" });
            expect(await memberScope()).toMatchObject({ allServers: false, serverIds: [nolimit] });
            saved = true;
            // Saving reads the page again, which puts a new dialog in the old one's place.
            await page
              .locator("#nz-member-access:not([data-before-save])")
              .waitFor({ state: "attached" });
            await page.locator("[data-member-access]").first().dispatchEvent("click");
            await dialog.locator("[data-access-body]").waitFor({ state: "visible" });
          }
          // What was saved shows ticked, and only that.
          await page
            .locator(`${editor} input[data-server][value="${nolimit}"]:checked`)
            .waitFor({ state: "attached", timeout: 10_000 });
          expect(await page.locator(`${editor} input[data-server]:checked`).count()).toBe(1);
          await page.locator(`${editor} [data-servers]`).scrollIntoViewIfNeeded();
          expect(await sideways(page, "#nz-member-access"), `${theme} ${width} member`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `member-${width}-${theme}.png`) });
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);

  test('for a policy, in each theme at 375 and 1440px: every server and the host; "All servers, including new ones" still saves', async () => {
    let saved = false;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(theme, width);
        try {
          await membersPage(page, "policies");
          await page.locator("[data-policy-new]").first().click();
          const dialog = page.locator("#nz-policy");
          await dialog.waitFor({ state: "visible" });
          const editor = "#nz-policy-editor";
          expect(await serverRows(page, editor)).toEqual(LISTED);
          expect(await page.locator(`${editor} >> text=No servers yet`).count()).toBe(0);
          await page.locator(`${editor} [data-servers]`).scrollIntoViewIfNeeded();
          expect(await sideways(page, "#nz-policy"), `${theme} ${width} policy`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `policy-${width}-${theme}.png`) });
          if (!saved) {
            await page.fill("#nz-policy-name", "Every server");
            const all = page.locator(`${editor} input[data-all="servers"]`);
            await all.scrollIntoViewIfNeeded();
            await all.check();
            await dialog.locator('button[type="submit"]').click();
            await dialog.waitFor({ state: "hidden" });
            const { policies } = await owner.call<{
              policies: { name: string; scope: { allServers: boolean; serverIds: string[] } }[];
            }>("GET", "/workspace/policies");
            expect(policies.find((policy) => policy.name === "Every server")?.scope).toMatchObject({
              allServers: true,
              serverIds: [],
            });
            saved = true;
          }
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);
});
