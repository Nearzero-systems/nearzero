import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * The project area end to end (spec 05, 06 6.1, 08 8.1–8.2): the owner creates a project, adds
 * an environment, renames it, is refused "prod", deletes it; adds production, then a Postgres
 * database whose copy in production has its own password and port; reveals the password; edits
 * the service's and the environment's variables with comments and sees "(its own wins)"; is
 * blocked by a name set twice; sees a deployed app's saved variable wait for Redeploy now (spec
 * 32.27c), the banner lined up with the Variables card under it (spec 32.28a; screenshots in
 * SHOTS_32_28A, default test-artifacts/32-28a/); sees the Redeploy now toast go away once a
 * deploy starts, from the banner or elsewhere, fade after a while, and open the log of the
 * deploy it started (spec 32.29d); is refused a mistyped service port (spec 32.29d); deletes the
 * service with its copy; deletes the project. Services go
 * on a server, as new services do (spec 32.21), whose runner is a pretend one over the real
 * WebSocket (test-support/fake-runner-link.ts), so the database's first deploy finishes and
 * deleting it reaches its server.
 *
 *   bun test e2e/projects.e2e.ts            (builds the console and runs the production build)
 *   E2E_CONSOLE=dev bun test e2e/...        (uses the dev server instead)
 *
 * Needs the development PostgreSQL (docker-compose.dev.yml); uses ports 4150 and 4450.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = process.env.SHOTS_32_28A ?? resolve(CONSOLE_ROOT, "test-artifacts", "32-28a");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const INSECURE_CONTEXT = `(() => {
  for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
    try { delete owner[name]; } catch {}
  }
})();`;

let stack: Stack;
let server: FakeServer | undefined;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let api: ApiSession;
const problems: string[] = [];

function watch(target: Page): void {
  target.on("request", (request) => {
    const url = new URL(request.url());
    for (const name of ["password", "rootPassword", "confirm", "text", "value"]) {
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
  await match.waitFor({ timeout: 15_000 });
  return ((await match.textContent()) ?? "").trim();
}

/** /<ws>/dashboard/projects/<project>/<environment>/… → the ids in the address. */
function idsOf(url: string): { project: string; environment: string; service?: string } {
  const parts = new URL(url).pathname.split("/");
  return { project: parts[4] ?? "", environment: parts[5] ?? "", service: parts[7] };
}

async function openEnvironmentMenu(): Promise<void> {
  await page.locator('[popovertarget="nz-environment-menu"]').click();
  await page.locator("#nz-environment-menu").waitFor({ state: "visible" });
}

/** Pastes text into an element the way a browser does (a ClipboardEvent with its data). */
async function paste(selector: string, text: string): Promise<void> {
  await page
    .locator(selector)
    .first()
    .evaluate((element, value) => {
      const data = new DataTransfer();
      data.setData("text/plain", value);
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, text);
}

beforeAll(async () => {
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "e2e",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  // Onboarding is the people flow's business (people.e2e.ts); here it is done through the API.
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  // The server the create dialogs offer, chosen by default. A database on it has a public URL
  // at the server's address (8.2).
  server = await addFakeServer(stack.controlUrl, api);
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(INSECURE_CONTEXT);
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

describe("projects, environments, services and variables, end to end", () => {
  let project = "";
  let development = "";

  test("the owner creates a project and lands in its development environment", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/projects`);
    await page.locator("text=No projects found").first().waitFor();
    await page.getByRole("button", { name: "Create project" }).first().click();
    await page.fill("#nz-project-name", "storefront");
    await page.fill("#nz-project-description", "The shop and its database.");
    await page
      .locator("#nz-create-project")
      .getByRole("button", { name: "Create project" })
      .click();
    await page.waitForURL(/\/projects\/[^/]+\/[^/]+\/overview$/);
    expect(await toast("Project created")).toContain("Project created");
    ({ project, environment: development } = idsOf(page.url()));
    expect(await page.locator(".nz-crumb", { hasText: "development" }).count()).toBe(1);
    await page.locator("text=No services yet").waitFor();
  }, 90_000);

  test("a public repository whose branch can't be looked up continues with main (B3-29, spec 6.1)", async () => {
    const overview = page.url();
    await page.goto(overview.replace(/\/overview$/, "/new-application"));
    const url = page.locator("#nz-app-repo-url");
    await url.waitFor();
    // An address that isn't a repository URL still stays on this step.
    await url.fill("not a url");
    await page.locator("[data-app-public-url]").getByRole("button", { name: "Continue" }).click();
    await page.locator("[data-app-public-url] [data-field-error]:not([hidden])").waitFor();
    // A host that can't be asked (here one that doesn't exist): main, editable, and a note.
    await url.fill("https://git.invalid/acme/web");
    await page.locator("[data-app-public-url]").getByRole("button", { name: "Continue" }).click();
    const configure = page.locator("[data-app-configure]");
    await configure.waitFor({ state: "visible", timeout: 20_000 });
    expect(await configure.locator("#nz-app-branch").inputValue()).toBe("main");
    expect(await configure.locator("#nz-app-branch").isEditable()).toBe(true);
    expect(await configure.locator("[data-branch-note]").textContent()).toBe(
      "The default branch couldn't be looked up, so the branch is main. Change it if the repository uses another.",
    );
    expect(await configure.locator("#nz-app-repo").inputValue()).toBe(
      "https://git.invalid/acme/web",
    );
    await page.goto(overview);
  }, 60_000);

  test("an environment is added with the live hint, renamed, refused as prod, and deleted", async () => {
    await openEnvironmentMenu();
    await page.getByRole("menuitem", { name: "Add environment" }).click();
    const add = page.locator("#nz-env-add");
    await add.locator("#nz-env-add-name").fill("QA Team");
    expect(await add.locator("[data-env-hint]").textContent()).toBe("It will be called qa-team.");
    await add.locator("#nz-env-add-name").fill("prod");
    expect(await add.locator("[data-env-hint]").textContent()).toContain(
      'Name it "production" instead',
    );
    await add.getByRole("button", { name: "Create environment" }).click();
    expect(await add.evaluate((dialog: HTMLDialogElement) => dialog.open)).toBe(true);
    await add.locator("#nz-env-add-name").fill("development");
    expect(await add.locator("[data-env-hint]").textContent()).toBe(
      'This project already has an environment called "development".',
    );
    await add.locator("#nz-env-add-name").fill("QA Team");
    await add.getByRole("button", { name: "Create environment" }).click();
    expect(await toast("Created qa-team")).toContain("Created qa-team");
    await page.waitForURL((url) => idsOf(url.toString()).environment !== development);
    await page.locator(".nz-crumb", { hasText: "qa-team" }).waitFor();

    await openEnvironmentMenu();
    await page.getByRole("menuitem", { name: "Rename qa-team" }).click();
    const rename = page.locator("#nz-env-rename");
    await rename.locator("#nz-env-rename-name").fill("Staging");
    expect(await rename.locator("[data-env-hint]").textContent()).toBe(
      "It will be called staging.",
    );
    await rename.getByRole("button", { name: "Rename environment" }).click();
    expect(await toast("Renamed to staging")).toContain("Renamed to staging");
    await page.locator(".nz-crumb", { hasText: "staging" }).waitFor();

    await openEnvironmentMenu();
    await page.getByRole("menuitem", { name: "Delete staging" }).click();
    const remove = page.locator("#nz-env-delete");
    const submit = remove.getByRole("button", { name: "Delete environment" });
    expect(await submit.isDisabled()).toBe(true);
    await remove.locator("#nz-env-delete-confirm").fill("staging");
    await submit.click();
    expect(await toast("Deleted staging")).toContain("Deleted staging");
    await page.waitForURL((url) => idsOf(url.toString()).environment === development);

    // A production environment, so the database below gets a copy there.
    await openEnvironmentMenu();
    await page.getByRole("menuitem", { name: "Add environment" }).click();
    await page.locator("#nz-env-add-name").fill("production");
    expect(await page.locator("#nz-env-add [data-env-hint]").textContent()).toBe(
      "This is your production environment.",
    );
    await page.locator("#nz-env-add").getByRole("button", { name: "Create environment" }).click();
    await toast("Created production");
    await page.locator(".nz-badge--prod").first().waitFor();
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/overview`,
    );
  }, 120_000);

  let database = "";
  let developmentPort = "";
  let developmentPassword = "";

  test("a Postgres database is added, says where else it went, and its page opens", async () => {
    await page.getByRole("button", { name: "Add new" }).click();
    await page.getByRole("menuitem", { name: "Database" }).click();
    const dialog = page.locator("#nz-database-create");
    expect(await dialog.locator('input[name="kind"][value="postgres"]').isChecked()).toBe(true);
    // The type's defaults show as placeholders, never "true" (B3-04, spec 8.1).
    const placeholders = async () => [
      await dialog.locator("#nz-db-database").getAttribute("placeholder"),
      await dialog.locator("#nz-db-user").getAttribute("placeholder"),
    ];
    expect(await placeholders()).toEqual(["Default postgres", "Default postgres"]);
    await dialog.locator('label:has(input[name="kind"][value="mysql"])').click();
    expect(await placeholders()).toEqual(["Default app", "Default mysql"]);
    await dialog.locator('label:has(input[name="kind"][value="postgres"])').click();
    expect(await placeholders()).toEqual(["Default postgres", "Default postgres"]);
    await dialog.locator("#nz-db-name").fill("db");
    expect(await dialog.locator("#nz-db-app-name").inputValue()).toBe("storefront-db");
    expect(await dialog.locator("#nz-db-root-password").isHidden()).toBe(true);
    await dialog.locator("#nz-db-password").fill("has a space");
    await dialog.getByRole("button", { name: "Create database" }).click();
    expect(
      await dialog.locator("[data-field-error]:not([hidden])").first().textContent(),
    ).toContain("Leave out");
    await dialog.locator("#nz-db-password").fill("");
    await dialog.getByRole("button", { name: "Create database" }).click();
    expect(await toast("Also added to production")).toContain(
      "Also added to production, not deployed yet. Each environment has its own variables and URL.",
    );
    // The console starts the first deploy and opens the database's page (spec 08 8.1).
    expect(await toast("Deployment started")).toContain("Deployment started");
    await page.waitForURL(/\/services\/[^/]+$/);
    database = idsOf(page.url()).service ?? "";
    // The page follows the deploy and refreshes when it ends: the database is then running.
    await page
      .locator(".nz-fact", { hasText: "Status" })
      .locator("span", { hasText: /^Running$/ })
      .waitFor({ timeout: 60_000 });
    await page.locator("[data-connection]").waitFor();
    expect(
      await page.locator("text=Works once the database is deployed and running.").count(),
    ).toBe(0);
    developmentPort =
      (await page
        .locator(".nz-fact", { hasText: "External port" })
        .locator("span")
        .last()
        .textContent()) ?? "";
    expect(Number(developmentPort)).toBeGreaterThanOrEqual(20000);
    // The original's type name (B3-21), and no Deploy while it runs (B3-22, spec 8.2).
    expect(
      await page.locator(".nz-fact", { hasText: "Type" }).locator("span").last().textContent(),
    ).toBe("Postgres");
    expect(
      await page
        .locator('[data-service-action="deploy"], [data-service-action="redeploy"]')
        .count(),
    ).toBe(0);
    // Stop is an item of the title row's ⋯ menu, in red (spec 42.1).
    expect(await page.locator('.nz-menu-item--danger[data-service-action="stop"]').count()).toBe(1);
  }, 120_000);

  test("Show password reveals it in the rows and URLs, percent-encoded", async () => {
    const card = page.locator("[data-connection]");
    expect(await card.locator('[data-conn-secret="password"]').textContent()).toBe("••••••••");
    await card.getByRole("button", { name: "Show password" }).first().click();
    await card.locator('[data-conn-reveal][aria-pressed="true"]').first().waitFor();
    developmentPassword = (await card.locator('[data-conn-secret="password"]').textContent()) ?? "";
    expect(developmentPassword).toMatch(/^[A-Za-z0-9]{24}$/);
    const internal = (await card.locator('[data-conn-url="internal"]').textContent()) ?? "";
    expect(internal).toMatch(
      new RegExp(
        `^postgresql://postgres:${developmentPassword}@storefront-db-[a-z0-9]{6}:5432/postgres$`,
      ),
    );
    const outside = (await card.locator('[data-conn-url="public"]').textContent()) ?? "";
    expect(outside).toContain(`:${developmentPort}/postgres`);
    await card.getByRole("button", { name: "Copy internal URL" }).click();
    expect(await toast("Copied to clipboard")).toContain("Copied");
  }, 60_000);

  test("the copy in production has its own password and public port", async () => {
    await openEnvironmentMenu();
    await page.getByRole("menuitemradio", { name: "production" }).click();
    await page.waitForURL(/\/overview$/);
    await page
      .locator(".nz-service-row", { hasText: "db" })
      .getByRole("link", { name: "db" })
      .click();
    await page.waitForURL(/\/services\/[^/]+$/);
    expect(idsOf(page.url()).service).not.toBe(database);
    // Copies are never deployed automatically (spec 05 5.4).
    await page.locator("text=Works once the database is deployed and running.").waitFor();
    const port =
      (await page
        .locator(".nz-fact", { hasText: "External port" })
        .locator("span")
        .last()
        .textContent()) ?? "";
    expect(Number(port)).toBeGreaterThanOrEqual(20000);
    expect(port).not.toBe(developmentPort);
    await page
      .locator("[data-connection]")
      .getByRole("button", { name: "Show password" })
      .first()
      .click();
    await page.locator('[data-conn-reveal][aria-pressed="true"]').first().waitFor();
    const password = (await page.locator('[data-conn-secret="password"]').textContent()) ?? "";
    expect(password).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(password).not.toBe(developmentPassword);
  }, 60_000);

  const OWN =
    "# The API this service calls\nAPI_URL=https://own.example.com\n\n# Kept as written\nRETRIES=3\n";
  const SHARED = "# Shared by every service\nAPI_URL=https://shared.example.com\nLOG_LEVEL=info\n";

  test("the service's own variables keep their comments byte for byte; pasting merges rows", async () => {
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${database}/variables`,
    );
    const own = page.locator(`#nz-own-variables-${database}`);
    await own.locator("text=No variables yet").waitFor();
    await own.getByRole("button", { name: "Add variable" }).click();
    await own.locator("[data-row-name]").first().waitFor();
    // Pasting an env file into a box fills the rows.
    await paste(
      `#nz-own-variables-${database} [data-row-name]`,
      "FIRST=1\n# note\nSECOND=2\nnot a line\n",
    );
    await own.locator("text=Added 2 variables and updated 0 from the paste.").waitFor();
    await own.locator("text=Left out line 4: not one-line NAME=value.").waitFor();
    await own.locator("text=Comments in the paste were left out.").waitFor();
    expect(await own.locator("[data-row-name]").count()).toBe(2);

    await own.getByRole("button", { name: "Edit as .env" }).click();
    await own.locator("[data-vars-text]").fill(OWN);
    await own.getByRole("button", { name: "Save variables" }).click();
    // The database runs, so the save says to redeploy, and the page says what waits (32.27c).
    const saved = await toast("Variables saved");
    expect(saved).toContain("Redeploy to apply them.");
    expect(saved).toContain("Redeploy now");
    await page.locator(`#nz-own-variables-${database} [data-var-name="RETRIES"]`).waitFor();
    await page
      .locator("[data-pending-changes]", {
        hasText: "Variables changed since the last deploy. Redeploy to apply them.",
      })
      .waitFor();
    expect(
      await page.locator("[data-service-action][data-changes-waiting]").getAttribute("aria-label"),
    ).toBe("Deploy (changes waiting)");

    await page
      .locator(`#nz-own-variables-${database}`)
      .getByRole("button", { name: "Edit" })
      .click();
    const editor = page.locator(`#nz-own-variables-${database}`);
    await editor
      .locator("text=Comments are kept as they are. To change them, use Edit as .env.")
      .waitFor();
    await editor.getByRole("button", { name: "Edit as .env" }).click();
    expect(await editor.locator("[data-vars-text]").inputValue()).toBe(OWN);

    // A name set twice blocks saving, with its lines.
    await editor.locator("[data-vars-text]").fill("A=1\nA=2\n");
    await editor.getByRole("button", { name: "Save variables" }).click();
    await editor.locator("text=A is set twice, on lines 1 and 2. Keep one.").waitFor();
    await editor.getByRole("button", { name: "Cancel" }).click();
  }, 90_000);

  test("shared variables are edited on their page and the service's own API_URL wins", async () => {
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/variables`,
    );
    // What the page is for is behind the ⓘ beside its title (spec 50.16).
    await page.getByRole("button", { name: "About Shared variables" }).hover();
    await page
      .locator("text=Every service in development gets these on each deploy.")
      .first()
      .waitFor();
    const shared = page.locator("#nz-shared-variables");
    await shared.getByRole("button", { name: "Add variable" }).click();
    await shared.getByRole("button", { name: "Edit as .env" }).click();
    await shared.locator("[data-vars-text]").fill(SHARED);
    await shared.getByRole("button", { name: "Save variables" }).click();
    // The running database is the environment's one deployed service (spec 32.27c).
    await toast("Saved. 1 deployed service gets them on its next deploy.");
    await page.locator('#nz-shared-variables [data-var-name="LOG_LEVEL"]').waitFor();
    await page.locator(".nz-var-row", { hasText: "db" }).getByRole("link").click();
    await page.waitForURL(/\/variables$/);
    const inherited = page.locator(`#nz-shared-of-${database}`);
    expect(await inherited.locator('[data-var-name="API_URL"]').textContent()).toContain(
      "(its own wins)",
    );
    expect(await inherited.locator('[data-var-name="LOG_LEVEL"]').textContent()).not.toContain(
      "(its own wins)",
    );
  }, 60_000);

  test("Show values on the Variables card works while editing, and the .env text hides only values (spec 32.34)", async () => {
    const variables = `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${database}/variables`;
    await page.goto(variables);
    const reveal = page.locator(".nz-vars-card [data-vars-reveal]");
    const own = page.locator(`#nz-own-variables-${database}`);
    const shownCell = (name: string, value: string) =>
      own.locator(`[data-var-name="${name}"] [data-var-value]`, { hasText: value });
    await reveal.click();
    await shownCell("API_URL", "https://own.example.com").waitFor();
    expect((await reveal.textContent())?.trim()).toBe("Hide values");

    // Edit opens with the values still shown, and both buttons say so.
    await own.getByRole("button", { name: "Edit", exact: true }).click();
    await own.locator("[data-row-value]").first().waitFor();
    const toggle = own.locator("[data-vars-toggle-values]");
    expect(await toggle.textContent()).toBe("Hide values");
    const masked = () =>
      own
        .locator("[data-row-value]")
        .evaluateAll((boxes) => boxes.map((box) => box.classList.contains("nz-masked")));
    expect(await masked()).toEqual([false, false]);

    // The card's Hide values hides them in the open editor too, and the editor's button follows.
    await reveal.click();
    await own.locator('[data-vars-toggle-values][aria-pressed="false"]').waitFor();
    expect(await toggle.textContent()).toBe("Show values");
    expect(await reveal.getAttribute("aria-pressed")).toBe("false");
    expect(await masked()).toEqual([true, true]);

    // The .env text hides only the values: names and comments stay readable.
    await own.getByRole("button", { name: "Edit as .env" }).click();
    const area = own.locator("[data-vars-text]");
    await area.waitFor();
    const look = () =>
      own.locator(".nz-env-text").evaluate((field) => {
        const box = field.querySelector("textarea") as HTMLTextAreaElement;
        const drawn = field.querySelector(".nz-env-backdrop-text") as HTMLElement;
        const backdrop = field.querySelector(".nz-env-backdrop") as HTMLElement;
        const boxStyle = getComputedStyle(box);
        const drawnStyle = getComputedStyle(drawn);
        const boxRect = box.getBoundingClientRect();
        const drawnRect = drawn.getBoundingClientRect();
        const bar = drawn.querySelector(".nz-env-hidden");
        const font = (style: CSSStyleDeclaration) =>
          [
            style.fontFamily,
            style.fontSize,
            style.lineHeight,
            style.letterSpacing,
            style.tabSize,
          ].join(" | ");
        return {
          hidden: field.dataset.hidden,
          boxColor: boxStyle.color,
          backdrop: getComputedStyle(backdrop).display,
          drawn: drawn.textContent,
          bars: [...drawn.querySelectorAll(".nz-env-hidden")].map((item) => item.textContent),
          barColor: bar ? getComputedStyle(bar).color : null,
          left:
            drawnRect.left -
            (boxRect.left +
              Number.parseFloat(boxStyle.borderLeftWidth) +
              Number.parseFloat(boxStyle.paddingLeft)),
          top:
            drawnRect.top -
            (boxRect.top +
              Number.parseFloat(boxStyle.borderTopWidth) +
              Number.parseFloat(boxStyle.paddingTop)),
          sameFont: font(boxStyle) === font(drawnStyle),
        };
      });
    const hidden = await look();
    expect(hidden).toMatchObject({
      hidden: "true",
      boxColor: "rgba(0, 0, 0, 0)",
      backdrop: "block",
      drawn: OWN,
      bars: ["https://own.example.com", "3"],
      barColor: "rgba(0, 0, 0, 0)",
      sameFont: true,
    });
    // The copy underneath starts exactly where the box's own text does.
    expect(Math.abs(hidden.left)).toBeLessThan(0.5);
    expect(Math.abs(hidden.top)).toBeLessThan(0.5);
    // A value typed while hidden is hidden as it is typed.
    await area.fill(`${OWN}NEW_TOKEN=typed-secret\n`);
    expect((await look()).bars).toEqual(["https://own.example.com", "3", "typed-secret"]);

    // The editor's own Show values shows them, and the card's button follows.
    await toggle.click();
    await page.locator('.nz-vars-card [data-vars-reveal][aria-pressed="true"]').waitFor();
    expect((await reveal.textContent())?.trim()).toBe("Hide values");
    const shown = await look();
    expect(shown.hidden).toBe("false");
    expect(shown.boxColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(shown.backdrop).toBe("none");
    // Cancel shows the list as the button says: with its values.
    await own.getByRole("button", { name: "Cancel" }).click();
    await shownCell("API_URL", "https://own.example.com").waitFor();
    await shownCell("RETRIES", "3").waitFor();

    await mkdir(join(CONSOLE_ROOT, "test-artifacts", "32-34"), { recursive: true });
    for (const width of [1280, 375]) {
      for (const theme of ["light", "dark"]) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          deviceScaleFactor: 2,
          isMobile: width < 640,
          hasTouch: width < 640,
        });
        await context.addInitScript(INSECURE_CONTEXT);
        await context.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const target = await context.newPage();
        watch(target);
        try {
          await target.goto(variables);
          const panel = target.locator(`#nz-own-variables-${database}`);
          await panel.getByRole("button", { name: "Edit", exact: true }).click();
          await panel.getByRole("button", { name: "Edit as .env" }).click();
          await panel.locator('.nz-env-text[data-hidden="true"]').waitFor();
          expect(
            await target.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          ).toBeLessThanOrEqual(0);
          await target.locator(".nz-vars-card").screenshot({
            path: join(CONSOLE_ROOT, "test-artifacts", "32-34", `env-hidden-${width}-${theme}.png`),
          });
          await target.locator(".nz-vars-card [data-vars-reveal]").click();
          await panel.locator('.nz-env-text[data-hidden="false"]').waitFor();
          await target.locator(".nz-vars-card").screenshot({
            path: join(CONSOLE_ROOT, "test-artifacts", "32-34", `env-shown-${width}-${theme}.png`),
          });
        } finally {
          await context.close();
        }
      }
    }
  }, 120_000);

  test("the service is deleted together with its copy in production", async () => {
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${database}/settings`,
    );
    // Delete service sits in the Danger zone, the last fold of Settings, closed (spec 21.10).
    await page.locator("#nz-danger > summary").click();
    await page.getByRole("button", { name: "Delete service", exact: true }).click();
    const dialog = page.locator("#nz-service-delete");
    await dialog.locator("text=The same service in other environments").waitFor();
    const copy = dialog.locator("label", { hasText: "production (db)" }).locator("input");
    expect(await copy.isChecked()).toBe(false);
    await copy.check();
    await dialog.locator("#nz-sd-confirm").fill("db");
    await dialog.getByRole("button", { name: "Delete service", exact: true }).click();
    expect(await toast(/services? removed/)).toMatch(/2 services removed|Service removed/);
    await page.waitForURL(/\/services$/);
    await page.locator("text=No services yet").waitFor();
    const api = (await (
      await page.request.get(`${stack.consoleUrl}/api/v1/projects/${project}`)
    ).json()) as { project: { serviceCount: number } };
    expect(api.project.serviceCount).toBe(0);
  }, 90_000);

  test("an image app's deploy webhook: Create and Replace keep the fold open, in a registry's words (C3-03, C3-04)", async () => {
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${development}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "imaged",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const back = page.url();
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${created.service.id}/settings`,
    );
    const fold = page.locator("#nz-deploy-settings");
    await fold.locator("summary").click();
    const open = () => fold.evaluate((element) => (element as HTMLDetailsElement).open);
    expect(await open()).toBe(true);
    const card = fold.locator("[data-webhook]");
    expect(await card.textContent()).toContain(
      "Create one for your registry to call when a new image is pushed.",
    );
    expect(await card.textContent()).not.toContain("when you push.");
    await card.getByRole("button", { name: "Create URL" }).click();
    await toast(/Webhook URL/);
    // The page is drawn again with the fold as the person left it, showing the new URL.
    await fold.locator("[data-webhook-url]").waitFor({ state: "visible", timeout: 15_000 });
    expect(await open()).toBe(true);
    const first = await fold.locator("[data-webhook-url]").getAttribute("data-url");
    await fold.getByRole("button", { name: "Replace URL" }).click();
    const dialog = page.locator("#nz-replace-webhook");
    await dialog.waitFor({ state: "visible" });
    expect(await dialog.textContent()).toContain("like your registry's webhook settings.");
    await dialog.getByRole("button", { name: "Replace URL" }).click();
    await toast(/Webhook URL replaced/);
    await page.waitForFunction(
      (old) => document.querySelector("[data-webhook-url]")?.getAttribute("data-url") !== old,
      first,
    );
    expect(await open()).toBe(true);
    // A fold the person closed stays closed too.
    const domains = page.locator("#nz-domains-settings");
    await domains.locator("summary").click();
    await domains.locator("summary").click();
    await fold.getByRole("button", { name: "Replace URL" }).click();
    await dialog.getByRole("button", { name: "Replace URL" }).click();
    await toast(/Webhook URL replaced/);
    await page.waitForTimeout(500);
    expect(await domains.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
    // Deleted with its copies, so the project has no services again.
    const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
      "GET",
      `/services/${created.service.id}/delete-plan`,
    );
    await api.call("POST", `/services/${created.service.id}/delete`, {
      confirm: "imaged",
      alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
    });
    for (let tries = 0; tries < 60; tries++) {
      const left = await api.call<{ project: { serviceCount: number } }>(
        "GET",
        `/projects/${project}`,
      );
      if (left.project.serviceCount === 0) break;
      await Bun.sleep(500);
    }
    await page.goto(back);
  }, 90_000);

  test("the Overview of an app or database names no server, and the container name has no strip (spec 32.39)", async () => {
    const shots = resolve(CONSOLE_ROOT, "test-artifacts", "32-39");
    await mkdir(shots, { recursive: true });
    const placed = await api.call<{ server: { name: string; address: string } }>(
      "GET",
      `/servers/${server?.id}`,
    );
    const count = async () =>
      (await api.call<{ project: { serviceCount: number } }>("GET", `/projects/${project}`)).project
        .serviceCount;
    const before = await count();
    const app = await api.call<{ service: { id: string; appName: string } }>(
      "POST",
      `/environments/${development}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "placed",
        settings: { image: "nginx:alpine" },
      },
    );
    const database = await api.call<{ service: { id: string; appName: string } }>(
      "POST",
      `/environments/${development}/services`,
      { serverId: server?.id, kind: "postgres", name: "placed-db" },
    );
    const db = new SQL(stack.env.DATABASE_URL as string);
    try {
      const base = `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services`;
      for (const theme of ["dark", "dusk", "light"] as const) {
        const themed = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await themed.addInitScript(INSECURE_CONTEXT);
        await themed.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const view = await themed.newPage();
        for (const service of [app.service, database.service]) {
          // A project's pages name no server: servers live under Infrastructure.
          await db`UPDATE service SET status = 'idle' WHERE id = ${service.id}`;
          await view.goto(`${base}/${service.id}`);
          // An app's summary is the card beside its screenshot (spec 42.4); a database's as before.
          const summary = view.locator(".nz-app-hero, .nz-summary");
          expect(await summary.locator(".nz-fact", { hasText: "Server" }).count()).toBe(0);
          expect(await summary.textContent()).not.toContain(placed.server.name);
          expect(await summary.textContent()).not.toContain(placed.server.address);
          // Running: the container's name with no strip behind it. An app's is in the Source ⓘ
          // (spec 21.14), shown on a click; a database's is a fact of its own.
          await db`UPDATE service SET status = 'running' WHERE id = ${service.id}`;
          await view.reload();
          let container = summary
            .locator(".nz-fact", { hasText: "Container" })
            .locator("span")
            .nth(1);
          if (service === app.service) {
            expect(await summary.locator(".nz-hero-facts > .nz-hero-fact").count()).toBe(4);
            const source = summary.locator(".nz-fact--source");
            await source.locator("[data-infotip-button]").click();
            await source.locator("[data-infotip-bubble]").waitFor({ state: "visible" });
            container = source.locator("[data-container-fact] .nz-infotip-value");
            expect(await container.isVisible()).toBe(true);
          }
          expect((await container.textContent())?.trim()).toBe(service.appName);
          expect(
            await container.evaluate((element) => getComputedStyle(element).backgroundColor),
          ).toBe("rgba(0, 0, 0, 0)");
          expect(await summary.textContent()).not.toContain(placed.server.name);
          const kind = service === app.service ? "app" : "database";
          await summary.screenshot({ path: resolve(shots, `${kind}-summary-1280-${theme}.png`) });
          if (service === app.service) {
            await view.keyboard.press("Escape");
            await summary.locator(".nz-fact--source [data-infotip-bubble]").waitFor({
              state: "hidden",
            });
          }
          if (theme === "dusk") {
            await view.setViewportSize({ width: 375, height: 800 });
            await summary.screenshot({ path: resolve(shots, `${kind}-summary-375-dusk.png`) });
            await view.setViewportSize({ width: 1280, height: 900 });
          }
        }
        await themed.close();
      }
    } finally {
      // Back to never deployed, so deleting them needs nothing from the pretend server.
      await db`UPDATE service SET status = 'idle' WHERE id IN (${app.service.id}, ${database.service.id})`;
      await db.close();
      // With the copies a new service gets in the project's other environments.
      for (const [service, confirm] of [
        [app.service, "placed"],
        [database.service, "placed-db"],
      ] as const) {
        const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
          "GET",
          `/services/${service.id}/delete-plan`,
        );
        await api.call("POST", `/services/${service.id}/delete`, {
          confirm,
          alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
        });
      }
      for (let tries = 0; tries < 120 && (await count()) !== before; tries++) await Bun.sleep(500);
      expect(await count()).toBe(before);
    }
  }, 120_000);

  test("the service port: its hint, where it came from on the Overview, and left empty (32.27b)", async () => {
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${development}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "ported",
        settings: { image: "nginx:alpine", servicePort: 8080 },
      },
    );
    const back = page.url();
    const base = `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${created.service.id}`;
    const fact = page.locator("[data-service-port-fact]");
    await page.goto(base);
    expect((await fact.textContent())?.trim()).toBe("8080 · set in Settings");

    await page.goto(`${base}/settings`);
    const input = page.locator("#nz-service-port");
    expect(await input.inputValue()).toBe("8080");
    expect((await page.locator("#nz-service-port-hint").textContent())?.trim()).toBe(
      "Traffic is routed to container port 8080. Leave it empty to use your PORT variable, or the port the image declares.",
    );
    expect(await input.getAttribute("aria-describedby")).toBe("nz-service-port-hint");
    // A mistyped port is refused under the field and isn't saved (spec 32.29d): it used to be
    // sent as null, which means "automatic", with "Service port saved".
    // Domains, where the port is, starts closed (spec 50.4).
    await page.locator("#nz-domains-settings > summary").click();
    const portForm = page.locator(".nz-port-form");
    for (const typed of ["8O80", "80a", "70000"]) {
      await input.fill(typed);
      await portForm.getByRole("button", { name: "Save port" }).click();
      const error = portForm.locator("[data-field-error]");
      await error.waitFor({ state: "visible" });
      expect(await error.textContent()).toBe("Enter a port from 1 to 65535.");
      expect(await input.getAttribute("aria-invalid")).toBe("true");
    }
    await page.waitForTimeout(1000);
    expect(await page.locator(".nz-toast", { hasText: "Service port saved" }).count()).toBe(0);
    const kept = await api.call<{ service: { settings: Record<string, unknown> } }>(
      "GET",
      `/services/${created.service.id}`,
    );
    expect(kept.service.settings.servicePort).toBe(8080);
    expect(kept.service.settings.servicePortAuto).not.toBe(true);
    // Left empty, deploys work it out again: the field shows what they found as its placeholder.
    await input.fill("");
    await page.locator(".nz-port-form").getByRole("button", { name: "Save port" }).click();
    await toast(/Service port saved/);
    await page.goto(`${base}/settings`);
    expect(await input.inputValue()).toBe("");
    expect(await input.getAttribute("placeholder")).toBe("8080");
    await page.goto(base);
    expect((await fact.textContent())?.trim()).toBe("8080 · worked out at each deploy");
    // On a phone the Port is in the Source ⓘ (spec 21.14): a tap shows it whole, inside the
    // window.
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(base);
    const source = page.locator(".nz-app-hero .nz-fact--source");
    await source.locator("[data-infotip-button]").click();
    await source.locator("[data-infotip-bubble]").waitFor({ state: "visible" });
    const box = await fact.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= 375).toBe(true);
    expect(await fact.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await source.locator("[data-infotip-bubble]").waitFor({ state: "hidden" });
    // A tapped one follows its ⓘ as the page scrolls, and closes once the ⓘ is out of the window.
    await page.setViewportSize({ width: 375, height: 420 });
    await source.locator("[data-infotip-button]").click();
    await source.locator("[data-infotip-bubble]").waitFor({ state: "visible" });
    const away = await source.locator("[data-infotip-button]").evaluate((button) => {
      // Room under the page, so it can scroll that far.
      const hero = button.closest<HTMLElement>(".nz-app-hero");
      if (hero) hero.style.marginBottom = "1200px";
      for (let at = button.parentElement; at; at = at.parentElement) at.scrollTop = at.scrollHeight;
      return button.getBoundingClientRect().bottom < 0;
    });
    expect(away).toBe(true);
    await source.locator("[data-infotip-bubble]").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1280, height: 900 });

    const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
      "GET",
      `/services/${created.service.id}/delete-plan`,
    );
    await api.call("POST", `/services/${created.service.id}/delete`, {
      confirm: "ported",
      alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
    });
    for (let tries = 0; tries < 60; tries++) {
      const left = await api.call<{ project: { serviceCount: number } }>(
        "GET",
        `/projects/${project}`,
      );
      if (left.project.serviceCount === 0) break;
      await Bun.sleep(500);
    }
    await page.goto(back);
  }, 90_000);

  test("an app mounts another app's volume from its Advanced tab (G2-08)", async () => {
    const make = (name: string) =>
      api.call<{ service: { id: string } }>("POST", `/environments/${development}/services`, {
        serverId: server?.id,
        kind: "application",
        name,
        settings: { image: "nginx:alpine", servicePort: 80 },
      });
    const web = (await make("site")).service.id;
    const worker = (await make("jobs")).service.id;
    await api.call("PUT", `/services/${web}/mounts`, {
      mounts: [{ type: "volume", name: "uploads", containerPath: "/srv/uploads" }],
    });
    const back = page.url();
    await page.goto(
      `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${worker}/advanced`,
    );
    const form = page.locator("[data-mounts-form]");
    await form.getByRole("button", { name: "Add mount" }).click();
    const row = form.locator('[data-row="mount"]').last();
    await row.locator("[data-mount-kind]").selectOption("shared");
    expect(await row.locator('[name="share"] option').allTextContents()).toEqual([
      "site: uploads (/srv/uploads)",
    ]);
    await row.locator('[name="containerPath"]').fill("/uploads");
    await form.getByRole("button", { name: "Save mounts" }).click();
    await toast(/Deploy to apply the change/);
    await form.locator(".nz-badge", { hasText: "Volume of site" }).waitFor();
    const saved = await api.call<{ service: { settings: { mounts: Record<string, unknown>[] } } }>(
      "GET",
      `/services/${worker}`,
    );
    expect(saved.service.settings.mounts).toMatchObject([
      { type: "volume", name: "uploads", containerPath: "/uploads", sharedFrom: web },
    ]);
    // Cleaned up with their copies, so the project has no services again.
    for (const id of [worker, web]) {
      const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
        "GET",
        `/services/${id}/delete-plan`,
      );
      await api.call("POST", `/services/${id}/delete`, {
        confirm: id === web ? "site" : "jobs",
        alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
      });
    }
    for (let tries = 0; tries < 60; tries++) {
      const left = await api.call<{ project: { serviceCount: number } }>(
        "GET",
        `/projects/${project}`,
      );
      if (left.project.serviceCount === 0) break;
      await Bun.sleep(500);
    }
    await page.goto(back);
  }, 90_000);

  test("a variable saved on a deployed app waits for Redeploy now, which applies it (spec 32.27c)", async () => {
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${development}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "waiting",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const id = created.service.id;
    /** Waits for the service's deploy number `count` to end, and gives its status. */
    const ended = async (count: number): Promise<string> => {
      for (let tries = 0; tries < 120; tries++) {
        const { deployments } = await api.call<{ deployments: { status: string }[] }>(
          "GET",
          `/services/${id}/deployments`,
        );
        const newest = deployments[0];
        if (
          deployments.length >= count &&
          newest &&
          !["queued", "building"].includes(newest.status)
        )
          return newest.status;
        await Bun.sleep(500);
      }
      throw new Error(`Deploy ${count} of the app didn't end.`);
    };
    await api.call("PATCH", `/services/${id}/deploy-settings`, { stabilitySeconds: 1 });
    await api.call("POST", `/services/${id}/deployments`, {});
    expect(await ended(1)).toBe("active");

    const back = page.url();
    const variables = `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${id}/variables`;
    await page.goto(variables);
    const own = page.locator(`#nz-own-variables-${id}`);
    await own.locator("text=No variables yet").waitFor();
    expect(await page.locator("[data-pending-changes]").count()).toBe(0);
    expect(await page.locator("[data-changes-waiting]").count()).toBe(0);
    await own.getByRole("button", { name: "Add variable" }).click();
    await own.getByRole("button", { name: "Edit as .env" }).click();
    await own.locator("[data-vars-text]").fill("GREETING=hello\n");
    await own.getByRole("button", { name: "Save variables" }).click();
    const saved = page
      .locator(".nz-toast", { hasText: "Variables saved. Redeploy to apply them." })
      .last();
    await saved.waitFor();
    // Held under the pointer while the other widths are looked at: it fades after 10 seconds
    // otherwise (spec 32.29d).
    await saved.hover();

    // The page names what waits; an image app's variables need no build, so Reload is offered.
    const banner = page.locator("[data-pending-changes]");
    await banner
      .locator(
        "text=Variables changed since the last deploy. Redeploy to apply them. Reload applies them without rebuilding.",
      )
      .waitFor();
    expect((await banner.getByRole("button").allTextContents()).map((text) => text.trim())).toEqual(
      ["Redeploy", "Reload"],
    );
    // In the title row's ⋯ menu, which carries a dot while changes wait (spec 42.1).
    const header = page.locator("[data-service-action][data-changes-waiting]");
    expect(await header.getAttribute("aria-label")).toBe("Redeploy (changes waiting)");
    expect(await header.getAttribute("class")).toContain("nz-menu-item");
    expect(await header.locator(".nz-menu-dot").count()).toBe(1);
    expect(await page.locator(".nz-service-actions .nz-head-menu-dot").count()).toBe(1);

    // The banner lines up with the Variables cards under it, which run the page's width like
    // every other tab (spec 50.8): the same left and right edges at 1280px and at 375px, in Light
    // and Dark, and on Overview. Its own browser context, so this page keeps its toast.
    await mkdir(SHOTS, { recursive: true });
    const edges = (target: Page, below: string) =>
      target.evaluate((selector) => {
        const box = (element: Element | null) => {
          const rect = element?.getBoundingClientRect();
          return rect ? { left: Math.round(rect.left), right: Math.round(rect.right) } : null;
        };
        return {
          banner: box(document.querySelector("[data-pending-changes]")),
          below: box(document.querySelector(selector)),
        };
      }, below);
    const overview = variables.replace(/\/variables$/, "");
    for (const width of [1280, 375]) {
      for (const theme of ["light", "dark"]) {
        const own = await browser.newContext({
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
          isMobile: width < 640,
          hasTouch: width < 640,
        });
        await own.addInitScript(INSECURE_CONTEXT);
        await own.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const target = await own.newPage();
        watch(target);
        try {
          await target.goto(variables);
          await target.locator("[data-pending-changes]").waitFor();
          const lined = await edges(target, ".nz-service-body > .nz-vars-card");
          expect(lined.banner).not.toBeNull();
          expect(lined.banner).toEqual(lined.below);
          await target.screenshot({
            path: join(SHOTS, `variables-banner-${width}-${theme}.png`),
            fullPage: true,
          });
          await target.goto(overview);
          await target.locator("[data-pending-changes]").waitFor();
          const wide = await edges(target, ".nz-service-body > .nz-stack");
          expect(wide.banner).toEqual(wide.below);
        } finally {
          await own.close();
        }
      }
    }

    // Redeploy now starts the redeploy; once it succeeds nothing waits.
    await saved.getByRole("button", { name: "Redeploy now" }).click();
    expect(await ended(2)).toBe("active");
    await page.goto(variables);
    await own.locator('[data-var-name="GREETING"]').waitFor();
    expect(await page.locator("[data-pending-changes]").count()).toBe(0);
    expect(await page.locator("[data-changes-waiting]").count()).toBe(0);

    const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
      "GET",
      `/services/${id}/delete-plan`,
    );
    await api.call("POST", `/services/${id}/delete`, {
      confirm: "waiting",
      alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
    });
    for (let tries = 0; tries < 60; tries++) {
      const left = await api.call<{ project: { serviceCount: number } }>(
        "GET",
        `/projects/${project}`,
      );
      if (left.project.serviceCount === 0) break;
      await Bun.sleep(500);
    }
    await page.goto(back);
  }, 120_000);

  test('"Redeploy now" goes away once a deploy starts, fades after a while, and opens its own deploy\'s log (spec 32.29d)', async () => {
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${development}/services`,
      {
        serverId: server?.id,
        kind: "application",
        name: "offered",
        settings: { image: "nginx:alpine", servicePort: 80 },
      },
    );
    const id = created.service.id;
    type Deployment = { id: string; status: string };
    const deploymentsOf = async () =>
      (await api.call<{ deployments: Deployment[] }>("GET", `/services/${id}/deployments`))
        .deployments;
    /** Waits until no deploy of the app is queued or building. */
    const settled = async (): Promise<void> => {
      for (let tries = 0; tries < 240; tries++) {
        const list = await deploymentsOf();
        if (list.length > 0 && list.every((item) => !["queued", "building"].includes(item.status)))
          return;
        await Bun.sleep(500);
      }
      throw new Error("The app's deploys didn't end.");
    };
    await api.call("PATCH", `/services/${id}/deploy-settings`, { stabilitySeconds: 1 });
    await api.call("POST", `/services/${id}/deployments`, {});
    await settled();

    const back = page.url();
    const variables = `${stack.consoleUrl}/acme/dashboard/projects/${project}/${development}/services/${id}/variables`;
    const own = page.locator(`#nz-own-variables-${id}`);
    const offer = page.locator(".nz-toast:not([data-leaving])", {
      hasText: "Variables saved. Redeploy to apply them.",
    });
    let round = 0;
    /** Saves a new value on a fresh page and waits for the offer; the pointer stays off it. */
    const saveVariable = async (): Promise<number> => {
      round += 1;
      await page.goto(variables);
      await own.locator("[data-vars-edit]").first().click();
      await own.getByRole("button", { name: "Edit as .env" }).click();
      await own.locator("[data-vars-text]").fill(`ROUND=${round}\n`);
      await own.getByRole("button", { name: "Save variables" }).click();
      await offer.waitFor();
      const shownAt = Date.now();
      await page.mouse.move(5, 5);
      return shownAt;
    };

    // Redeploy from the banner: the offer goes away at once, instead of offering a second one.
    await saveVariable();
    const banner = page.locator("[data-pending-changes]");
    await banner.getByRole("button", { name: "Redeploy" }).click();
    await page.locator("#nz-confirm-action [data-confirm-action-go]").click();
    await offer.waitFor({ state: "hidden", timeout: 3000 });
    await settled();

    // A deploy started elsewhere (here through the API, as another tab or the Agent would) is
    // noticed within seconds, well before the toast would fade.
    let shownAt = await saveVariable();
    await page.waitForTimeout(1500);
    await api.call("POST", `/services/${id}/deployments`, { redeploy: true });
    await offer.waitFor({ state: "hidden", timeout: 6000 });
    expect(Date.now() - shownAt).toBeLessThan(9500);
    await settled();

    // Left alone, it fades like other toasts, after its 10 seconds.
    shownAt = await saveVariable();
    await offer.waitFor({ state: "hidden", timeout: 15_000 });
    expect(Date.now() - shownAt).toBeGreaterThan(8000);

    // Its log is the deploy it started, even while the page follows another one: here the
    // deploy it waits behind, which keeps building for a minute.
    await api.call("PATCH", `/services/${id}/deploy-settings`, { stabilitySeconds: 60 });
    await api.call("POST", `/services/${id}/deployments`, { redeploy: true });
    let running: Deployment | undefined;
    for (let tries = 0; tries < 120 && running?.status !== "building"; tries++) {
      running = (await deploymentsOf())[0];
      if (running?.status !== "building") await Bun.sleep(250);
    }
    expect(running?.status).toBe("building");
    try {
      await saveVariable();
      await offer.getByRole("button", { name: "Redeploy now" }).click();
      const dialog = page.locator("#nz-deployment-log");
      await dialog.waitFor({ state: "visible", timeout: 20_000 });
      const [started] = await deploymentsOf();
      expect(started?.id).not.toBe(running?.id);
      expect(await dialog.locator("[data-deploy-log]").getAttribute("data-deploy-log")).toBe(
        started?.id ?? "",
      );
      // The page's own live panel still follows the running one, folded as before.
      const live = page.locator("details[data-deploy-watch]");
      expect(await live.locator("[data-deploy-log]").getAttribute("data-deploy-log")).toBe(
        running?.id ?? "",
      );
      await dialog.locator(".nz-dialog-foot").getByRole("button", { name: "Close" }).click();
    } finally {
      for (const item of await deploymentsOf()) {
        if (["queued", "building"].includes(item.status))
          await api.call("POST", `/deployments/${item.id}/cancel`).catch(() => null);
      }
      await settled().catch(() => {});
      const plan = await api.call<{ plan: { copies: { id: string }[] } }>(
        "GET",
        `/services/${id}/delete-plan`,
      );
      await api.call("POST", `/services/${id}/delete`, {
        confirm: "offered",
        alsoDeleteCopyIds: plan.plan.copies.map((copy) => copy.id),
      });
      for (let tries = 0; tries < 60; tries++) {
        const left = await api.call<{ project: { serviceCount: number } }>(
          "GET",
          `/projects/${project}`,
        );
        if (left.project.serviceCount === 0) break;
        await Bun.sleep(500);
      }
      await page.goto(back);
    }
  }, 240_000);

  test("the project is deleted from its card, in the background", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/projects`);
    await page.getByRole("button", { name: "Actions for storefront" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    const dialog = page.locator("#nz-teardown");
    await dialog.locator("text=Delete storefront? It has no services.").waitFor();
    const submit = dialog.locator("[data-teardown-submit]");
    expect(await submit.isDisabled()).toBe(true);
    await dialog.locator("#nz-teardown-confirm").fill("storefront");
    await submit.click();
    await dialog.locator("text=storefront was deleted.").waitFor({ timeout: 30_000 });
    await dialog.locator("[data-teardown-run]").getByRole("button", { name: "Close" }).click();
    await page.locator("text=No projects found").first().waitFor();
  }, 90_000);

  test("no page logged a script error or put a secret in an address", () => {
    expect(problems).toEqual([]);
  });
});
