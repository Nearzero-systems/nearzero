import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { FLAT_SCOPE_INFO, PROJECT_SCOPE_COVERS } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { NO_ACCESS_MESSAGE } from "../src/lib/routes.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Spec 32.13 in the browser. The access dialog, for a member and for a policy, lists every kind
 * of thing that can be given (projects, servers, Git accounts, backup destinations,
 * notification channels, DNS zones, SSH keys), each with "All …, including new ones", its items
 * one by one, and one sentence on what giving it covers; ticking one of each new kind saves
 * exactly those. A member with nothing given has no Servers, Deployments or Projects in the
 * sidebar, and opening Servers by address shows the standard no-access page; once a server is
 * given, the item is back. Checked in Light, Dark and Dusk at 375 and 1440px, with nothing
 * scrolling sideways.
 *
 *   bun test e2e/access-every-kind.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …                (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4197 and 4497 and a database named nz_ak_….
 * Screenshots go to test-artifacts/access-every-kind/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "access-every-kind");
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 1440] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "owner@example.com", password: "access-password-1" };
const MEMBER = { email: "mia@example.com", password: "member-password-1" };

/** The four kinds 32.13 adds, with the item each lists. */
const NEW_KINDS = [
  { kind: "backup_destination", item: "Nightly bucket" },
  { kind: "notification_channel", item: "Ops hook" },
  { kind: "dns_zone", item: "shop.example.net" },
  { kind: "ssh_key", item: "deploy" },
] as const;

/** Every section's title and its one sentence, in the dialog's order. */
const SECTIONS: [string, string][] = [
  ["Projects and environments", PROJECT_SCOPE_COVERS],
  [FLAT_SCOPE_INFO.server.title, FLAT_SCOPE_INFO.server.covers],
  [FLAT_SCOPE_INFO.git_account.title, FLAT_SCOPE_INFO.git_account.covers],
  ...NEW_KINDS.map(({ kind }): [string, string] => [
    FLAT_SCOPE_INFO[kind].title,
    FLAT_SCOPE_INFO[kind].covers,
  ]),
];

let stack: Stack;
let owner: ApiSession;
let member: ApiSession;
let browser: Browser;
let workspace = "";
let personId = "";
let nolimit = "";
const ids: Record<string, string> = {};
const problems: string[] = [];

async function newPage(
  session: ApiSession,
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const base = stack.consoleUrl;
  await context.addCookies([
    { name: "nz_session", value: session.sessionToken(), url: base },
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

async function open(page: Page, path: string, status = 200): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/${path}`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(status);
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

/** Each section's legend and its [data-covers] sentences, in order. */
async function sections(page: Page, editor: string): Promise<[string, string[]][]> {
  return page.evaluate((root) => {
    const found: [string, string[]][] = [];
    for (const set of document.querySelectorAll<HTMLElement>(
      `${root} fieldset.nz-access-section`,
    )) {
      const legend = set.querySelector("legend")?.textContent?.trim() ?? "";
      const covers = Array.from(set.querySelectorAll<HTMLElement>("[data-covers]")).map(
        (item) => item.textContent?.trim() ?? "",
      );
      found.push([legend, covers]);
    }
    return found;
  }, editor);
}

async function checkSections(page: Page, editor: string): Promise<void> {
  const shown = await sections(page, editor);
  // The capabilities come first; then one section per kind, each with exactly one sentence.
  expect(shown.slice(1)).toEqual(SECTIONS.map(([title, covers]) => [title, [covers]]));
  for (const { kind, item } of NEW_KINDS) {
    const rows = page.locator(`${editor} input[data-thing="${kind}"]`);
    expect(await rows.count()).toBe(1);
    expect(
      await page.locator(`${editor} [data-kind="${kind}"] label`).nth(1).textContent(),
    ).toContain(item);
    expect(await page.locator(`${editor} input[data-all="${kind}"]`).count()).toBe(1);
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "ak",
    controlPort: 4197,
    consolePort: 4497,
    databasePrefix: "nz_ak",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await owner.call("POST", "/onboarding/workspace", { name: "Ana Ortiz", workspaceName: "Acme" });
  await owner.call("POST", "/onboarding/finish");
  const current = await owner.call<{ workspace: { id: string; slug: string } }>(
    "GET",
    "/workspace",
  );
  workspace = current.workspace.slug;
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
  ids.ssh_key = key.key.id;
  const server = await owner.call<{ server: { id: string } }>("POST", "/servers", {
    name: "Nolimit",
    sshKeyId: key.key.id,
    address: "198.51.100.41",
    sshUser: "root",
  });
  nolimit = server.server.id;
  // A destination, a channel and a zone, written straight to this stack's own database: adding
  // them through the API would reach out to a bucket, a webhook and DNS.
  const db = new SQL(stack.env.DATABASE_URL as string);
  const workspaceId = current.workspace.id;
  try {
    const [destination] = await db`
      insert into backup_destination (workspace_id, name, provider, endpoint, bucket, region, keys_sealed)
      values (${workspaceId}, 'Nightly bucket', 'minio', 'https://minio.example.com', 'nightly', 'us-east-1', 'nzs1.x')
      returning id`;
    const [channel] = await db`
      insert into notification_channel (workspace_id, name, type, settings, events)
      values (${workspaceId}, 'Ops hook', 'webhook', '{"url":"https://hooks.example.com/x"}', '{deploy.failed}')
      returning id`;
    const [zone] = await db`
      insert into dns_zone (workspace_id, name, admin_email, nameservers, health)
      values (${workspaceId}, 'shop.example.net', 'hostmaster@shop.example.net',
        '{ns1.shop.example.net,ns2.shop.example.net}', '{}')
      returning id`;
    ids.backup_destination = destination.id;
    ids.notification_channel = channel.id;
    ids.dns_zone = zone.id;
  } finally {
    await db.close();
  }
  const added = await owner.call<{ member: { person: { id: string } } }>(
    "POST",
    "/workspace/members",
    { email: MEMBER.email, role: "member", policyIds: [], password: MEMBER.password },
  );
  personId = added.member.person.id;
  member = await ApiSession.signIn(stack.consoleUrl, MEMBER.email, MEMBER.password);
  await member.call("POST", "/onboarding/name", { name: "Mia Member" });
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await stack?.stop();
});

describe("the access dialog gives every kind one by one (spec 32.13)", () => {
  test("for a member, in each theme at 375 and 1440px: every kind, one sentence each; ticking one of each new kind saves exactly those", async () => {
    let saved = false;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(owner, theme, width);
        try {
          await open(page, "settings/members");
          await page.locator("[data-member-access]").first().dispatchEvent("click");
          const dialog = page.locator("#nz-member-access");
          await dialog.waitFor({ state: "visible" });
          await dialog.locator("[data-access-body]").waitFor({ state: "visible" });
          const editor = "#nz-member-access-editor";
          await checkSections(page, editor);
          if (!saved) {
            for (const { kind } of NEW_KINDS) {
              const tick = page.locator(`${editor} input[data-thing="${kind}"]`);
              await tick.scrollIntoViewIfNeeded();
              await tick.check();
            }
            // Saving loads the page again, which would close a dialog opened meanwhile: the
            // buttons are marked, so the test can wait for the new ones.
            await page.evaluate(() => {
              for (const button of document.querySelectorAll("[data-member-access]"))
                button.setAttribute("data-before-save", "");
            });
            await dialog.locator("[data-access-save]").click();
            await dialog.waitFor({ state: "hidden" });
            await page
              .locator("[data-member-access]:not([data-before-save])")
              .first()
              .waitFor({ state: "attached" });
            const access = await owner.call<{ direct: { scope: Record<string, unknown> } }>(
              "GET",
              `/workspace/members/${personId}/access`,
            );
            expect(access.direct.scope).toMatchObject({
              allBackupDestinations: false,
              backupDestinationIds: [ids.backup_destination],
              allNotificationChannels: false,
              notificationChannelIds: [ids.notification_channel],
              allDnsZones: false,
              dnsZoneIds: [ids.dns_zone],
              allSshKeys: false,
              sshKeyIds: [ids.ssh_key],
              serverIds: [],
            });
            saved = true;
            await page.locator("[data-member-access]").first().dispatchEvent("click");
            await dialog.locator("[data-access-body]").waitFor({ state: "visible" });
          }
          // What was saved shows ticked.
          for (const { kind } of NEW_KINDS) {
            expect(await page.locator(`${editor} input[data-thing="${kind}"]`).isChecked()).toBe(
              true,
            );
          }
          await page.locator(`${editor} [data-kind="ssh_key"]`).scrollIntoViewIfNeeded();
          expect(await sideways(page, "#nz-member-access"), `${theme} ${width} member`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `member-${width}-${theme}.png`) });
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);

  test('for a policy, in each theme at 375 and 1440px: every kind, one sentence each; "All DNS zones, including new ones" saves', async () => {
    let saved = false;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(owner, theme, width);
        try {
          await open(page, "settings/members?tab=policies");
          await page.locator("[data-policy-new]").first().click();
          const dialog = page.locator("#nz-policy");
          await dialog.waitFor({ state: "visible" });
          const editor = "#nz-policy-editor";
          await checkSections(page, editor);
          await page.locator(`${editor} [data-kind="dns_zone"]`).scrollIntoViewIfNeeded();
          expect(await sideways(page, "#nz-policy"), `${theme} ${width} policy`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `policy-${width}-${theme}.png`) });
          if (!saved) {
            await page.fill("#nz-policy-name", "Every zone");
            const all = page.locator(`${editor} input[data-all="dns_zone"]`);
            await all.scrollIntoViewIfNeeded();
            await all.check();
            // "All" covers the list: its item can't be ticked on its own.
            expect(await page.locator(`${editor} input[data-thing="dns_zone"]`).isDisabled()).toBe(
              true,
            );
            await dialog.locator('button[type="submit"]').click();
            await dialog.waitFor({ state: "hidden" });
            const { policies } = await owner.call<{
              policies: { name: string; scope: Record<string, unknown> }[];
            }>("GET", "/workspace/policies");
            expect(policies.find((policy) => policy.name === "Every zone")?.scope).toMatchObject({
              allDnsZones: true,
              dnsZoneIds: [],
              allSshKeys: false,
              sshKeyIds: [],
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

describe("a sidebar item with nothing in it is hidden (spec 32.13)", () => {
  test("in each theme at 375 and 1440px: no Servers for a member given no server; its address is the no-access page; given one, it is back", async () => {
    const serversLink = `a[href="/${workspace}/dashboard/servers"]`;
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(member, theme, width);
        try {
          // The member was given a key, a destination, a channel and a zone, but no right to use
          // any of them, and no server.
          await open(page, "profile");
          // The sidebar is there (Agent is always in it), without Servers or Deployments.
          expect(
            await page.locator(`a[href="/${workspace}/dashboard/agent"]`).count(),
          ).toBeGreaterThan(0);
          expect(await page.locator(serversLink).count(), `${theme} ${width}`).toBe(0);
          expect(await page.locator(`a[href="/${workspace}/dashboard/deployments"]`).count()).toBe(
            0,
          );
          await open(page, "servers", 403);
          await expect(page.getByText(NO_ACCESS_MESSAGE).first().isVisible()).resolves.toBe(true);
          expect(await page.locator("[data-server-card]").count()).toBe(0);
          expect(await sideways(page, "body"), `${theme} ${width} no access`).toEqual([]);
          await page.screenshot({ path: resolve(SHOTS, `no-access-${width}-${theme}.png`) });
        } finally {
          await context.close();
        }
      }
    }
    // Given Nolimit, Servers is in the sidebar again and its page opens.
    await owner.call("PUT", `/workspace/members/${personId}/access`, {
      policyIds: [],
      capabilities: [],
      scope: { serverIds: [nolimit] },
    });
    const { context, page } = await newPage(member, "light", 1440);
    try {
      await open(page, "profile");
      expect(await page.locator(serversLink).count()).toBeGreaterThan(0);
      await open(page, "servers");
      expect(await page.getByText("Nolimit").count()).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  }, 600_000);
});
