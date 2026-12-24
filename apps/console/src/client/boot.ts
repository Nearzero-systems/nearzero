import { bootStep } from "../lib/one-boot.ts";
import { initAccessEditors } from "./access-editor.ts";
import { initAgentHome } from "./agent.ts";
import { initAnalytics } from "./analytics.ts";
import { initApiForms } from "./api.ts";
import { initAppAddress } from "./app-address.ts";
import { initAuditLog } from "./audit-log.ts";
import { initAuthShowcase } from "./auth-showcase.ts";
import { initBackups } from "./backups.ts";
import { initBell } from "./bell.ts";
import { initCanvas } from "./canvas.ts";
import { initChannels } from "./channels.ts";
import { initCharts } from "./charts.ts";
import { initCompanySignIn } from "./company-sign-in.ts";
import { initCompose } from "./compose.ts";
import { initConnectionCards } from "./connection.ts";
import { initCopyButtons } from "./copy.ts";
import { initCreateService } from "./create-service.ts";
import { initDeployButtons } from "./deploys.ts";
import { initDialogs, openMarkedDialogs } from "./dialogs.ts";
import { initAddDomain } from "./domains.ts";
import { initEnvironmentDialogs } from "./environments.ts";
import { initFeedback } from "./feedback.ts";
import { initFirewall } from "./firewall.ts";
import { initForms } from "./forms.ts";
import { initGitImport } from "./git-import.ts";
import { initGitProviders } from "./git-providers.ts";
import { initGitSource } from "./git-source.ts";
import { initPixelGlow } from "./glow.ts";
import { initHoverTips } from "./hover-tips.ts";
import { initInfoTips } from "./infotip.ts";
import { initLocalTimes } from "./local-times.ts";
import { initMembers } from "./members.ts";
import { initMenus } from "./menus.ts";
import { initTabs, scrollCurrentIntoView } from "./misc.ts";
import { initMonitoring } from "./monitoring.ts";
import { initMotion } from "./motion.ts";
import { initNavigation } from "./navigation.ts";
import { initNewApplication } from "./new-application.ts";
import { initOperations } from "./operations.ts";
import { initPrefetch } from "./prefetch.ts";
import { initPreviews } from "./previews.ts";
import { initProfile } from "./profile.ts";
import { initProjectsList } from "./projects.ts";
import { initReveal } from "./reveal.ts";
import { initRouterFiles } from "./router-files.ts";
import { initSecretFields } from "./secret-fields.ts";
import { initServerDialog } from "./server-dialog.ts";
import { watchServersOnPage } from "./server-state.ts";
import { initServiceDelete } from "./service-delete.ts";
import { initServicesList } from "./services-list.ts";
import { initSettingsPages } from "./settings-pages.ts";
import { initSetup } from "./setup.ts";
import { initShots } from "./shots.ts";
import { initSidebarToggle } from "./sidebar.ts";
import { initStatusPageSettings } from "./status-page-settings.ts";
import { initTabGlider } from "./tab-glider.ts";
import { initTasks } from "./tasks.ts";
import { initTeardown } from "./teardown.ts";
import { initTheme } from "./theme.ts";
import { showPageToasts } from "./toasts.ts";
import { initTwoFactor } from "./two-factor.ts";
import { initUserButton } from "./user-button.ts";
import { initVariables } from "./variables.ts";
import { initWorkspaceDialogs } from "./workspaces.ts";

/**
 * The console's one client script. Modules listen on `document`, so they keep working across
 * in-app navigation; per-page setup runs on `astro:page-load` (or once, on pages without the
 * client router).
 */

// Set by the running console script, so a second one (a newer release's, after an in-app page)
// knows (spec 32.38).
const RUNNING = "nzConsoleScript";
const RELOADED = "nz-reloaded-for-release";

function lastReload(): number | null {
  try {
    const saved = Number(sessionStorage.getItem(RELOADED));
    return saved > 0 ? saved : null;
  } catch {
    return null;
  }
}

const step = bootStep({
  running: RUNNING in window,
  readyState: document.readyState,
  lastReload: lastReload(),
  now: Date.now(),
});
if (step === "reload") {
  try {
    sessionStorage.setItem(RELOADED, String(Date.now()));
  } catch {
    // Without storage the guard can't hold, and one fresh load is still right.
  }
  location.reload();
} else if (step === "boot") {
  Object.assign(window, { [RUNNING]: true });
  boot();
}

function boot(): void {
  initMotion();
  // Whatever a page shows in place fades in (spec 21.7).
  initReveal();
  initTheme();
  initDialogs();
  initMenus();
  initForms();
  initCopyButtons();
  initSecretFields();
  initInfoTips();
  initHoverTips();
  initTabs();
  initTabGlider();
  initSidebarToggle();
  initPixelGlow();
  initAuthShowcase();
  initBell();
  initLocalTimes();
  initProjectsList();
  initAgentHome();
  initApiForms();
  initAccessEditors();
  initWorkspaceDialogs();
  initProfile();
  initTwoFactor();
  initUserButton();
  initFeedback();
  initMembers();
  initSettingsPages();
  initRouterFiles();
  initEnvironmentDialogs();
  initTeardown();
  initServiceDelete();
  initServicesList();
  initCreateService();
  initDeployButtons();
  initVariables();
  initCanvas();
  initAddDomain();
  initConnectionCards();
  initNewApplication();
  initOperations();
  initGitProviders();
  initGitImport();
  initGitSource();
  initBackups();
  initCompose();
  initPreviews();
  initShots();
  // The server dialog and the one live state of every server on the page (spec 32.1).
  initServerDialog();
  initAppAddress();
  // Tasks, Analytics, monitoring and notification channels (spec 12–15).
  initCharts();
  initTasks();
  initAnalytics();
  initMonitoring();
  initChannels();
  // Infrastructure → Firewall: the rule editor and the address lists, on the page only.
  initFirewall();
  // Infrastructure → Status page: its services save at once (spec 47.3).
  initStatusPageSettings();
  initAuditLog();
  // Settings → Sign-in & security: the connection's form, its test and the SCIM token (spec 49).
  initCompanySignIn();
  initSetup();

  const routed = document.querySelector('meta[name="astro-view-transitions-enabled"]') !== null;
  if (routed) {
    initNavigation();
    initPrefetch();
  }

  function onPage(): void {
    showPageToasts();
    watchServersOnPage();
    openMarkedDialogs();
    scrollCurrentIntoView();
  }

  if (routed) document.addEventListener("astro:page-load", onPage);
  else if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", onPage);
  else onPage();
}
