import type { RunnerChecks } from "@nearzero/shared";
import { onLogRunnerReady } from "../analytics/area.ts";
import type { Db } from "../db/database.ts";
import { describeTarget } from "../domains/addresses.ts";
import { onRunnerReady } from "../domains/background.ts";
import { onFirewallRunnerReady } from "../firewall/firewall.ts";
import type { Logger } from "../log.ts";
import { alertsOnMetrics } from "../monitoring/routes.ts";
import { syncRoutes } from "../routing/routes.ts";
import { setupBus } from "../server-setup/log.ts";
import { onRunnerHello } from "../server-setup/runner-update.ts";
import { onServerBack } from "../server-setup/server-restart.ts";
import { markReadyFromRunner } from "../servers/servers.ts";
import type { ControlServices } from "../services.ts";
import { HOST_TARGET, RunnerHub } from "./hub.ts";
import { pinnedRunnerLink } from "./link.ts";

/**
 * What happens when a runner connects: its server is marked ready once every mandatory check
 * passes (spec 9.4: Docker, the private network, the router), and it gets every route it should
 * have. Offline errors name the server.
 */

export function mandatoryChecksPass(checks: RunnerChecks): boolean {
  return checks.docker && checks.network && checks.router && checks.routerDirectory;
}

export function createRunnerHub(db: Db, log: Logger, services: () => ControlServices): RunnerHub {
  // A server's runner older than this Nearzero is updated over SSH (spec 32.25), and one that
  // connects as the version its open update was going to ends that update; not awaited, so the
  // runner's welcome work goes on meanwhile.
  const updateIfOlder = (target: string, version: string, connected: boolean) => {
    if (target === HOST_TARGET) return;
    void onRunnerHello(services(), target, version, connected).catch((error: unknown) =>
      log.warn("couldn't queue an update of a server's runner", { target, error }),
    );
  };
  return new RunnerHub(db, log.child({ component: "runners" }), {
    async onRefused(target, hello) {
      updateIfOlder(target, hello.runnerVersion, false);
    },
    async onReady(target, hello) {
      updateIfOlder(target, hello.runnerVersion, true);
      // One given up on after its restart is back after all (spec 46.7).
      void onServerBack(services(), target).catch((error: unknown) =>
        log.warn("couldn't check a server's services after its restart", { target, error }),
      );
      if (target !== HOST_TARGET && mandatoryChecksPass(hello.checks)) {
        await markReadyFromRunner(db, target);
      }
      // Whoever has the server open sees it connected (and ready) at once (spec 32.1).
      if (target !== HOST_TARGET) setupBus.emit(target, { type: "server" });
      await syncRoutes(services(), target).catch((error: unknown) =>
        log.warn("couldn't give a runner its routes", { target, error }),
      );
      // Its uploaded certificates and, on the host, the managed DNS zones (spec 10.7, 10.8).
      await onRunnerReady(services(), target).catch((error: unknown) =>
        log.warn("couldn't give a runner its certificates and zones", { target, error }),
      );
      // Every router logs requests unless an administrator turned it off (spec 13.1, 37.1).
      await onLogRunnerReady(services(), target).catch((error: unknown) =>
        log.warn("couldn't give a runner its request log setting", { target, error }),
      );
      // Its published Firewall (spec 37.3), after its routes: the Firewall copies their routers.
      await onFirewallRunnerReady(services(), target).catch((error: unknown) =>
        log.warn("couldn't give a runner its Firewall", { target, error }),
      );
    },
    // Where remote runners should connect: they are moved there (spec 31, G3-01).
    preferredLink: () => services().runnerLink(),
    // Every remote runner's fallback, and the next pin while the pair is replaced (C4-06, C4-10).
    fallbackLink: () => pinnedRunnerLink(services(), services().runnerLinkSettings),
    nextFingerprint: () => services().runnerLinkSettings.next ?? null,
    // The address its router's certificate hold compares DNS with (spec 10.7).
    publicIPv4: async (target) => (await describeTarget(services(), target))?.ipv4 ?? null,
    // Server alerts follow every sample (spec 14.3).
    onMetrics: (target, samples) => alertsOnMetrics({ db }, log)(target, samples),
    async onChecks(target, checks) {
      if (target !== HOST_TARGET && mandatoryChecksPass(checks)) {
        if (await markReadyFromRunner(db, target)) setupBus.emit(target, { type: "server" });
      }
    },
    onGone(target) {
      if (target !== HOST_TARGET) setupBus.emit(target, { type: "server" });
    },
    async offlineMessage(target) {
      if (target === HOST_TARGET) {
        return "The Nearzero host's runner isn't connected, so Nearzero can't work on the host right now. On the host, check it with: sudo nearzero status";
      }
      const row = await db
        .selectFrom("server")
        .select("name")
        .where("id", "=", target)
        .executeTakeFirst();
      return `The runner on "${row?.name ?? "this server"}" isn't connected, so Nearzero can't reach that server right now. Check that the server is on and can reach Nearzero; the runner reconnects by itself.`;
    },
  });
}
