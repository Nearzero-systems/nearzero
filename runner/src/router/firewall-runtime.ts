import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type RouterFirewallApplied,
  type RouterFirewallSpec,
  routerFirewallSpecSchema,
} from "@nearzero/shared";
import type { Log } from "../log.ts";
import { writeFileAtomically } from "./files.ts";
import { strictEndsAt } from "./firewall.ts";
import type { Router } from "./router.ts";

/**
 * The Firewall on this server (spec 37.3): the spec the control plane last published, kept in
 * the runner's state folder so the router comes back the same way after a restart (its proxy
 * setting included), and a timer that ends strict mode on time without the control plane.
 */

const STATE_FILE = "router-firewall.json";
/** setTimeout's longest wait; strict mode lasts at most a day. */
const LONGEST_WAIT_MS = 2_147_483_647;

export class RouterFirewallRuntime {
  readonly #router: Router;
  readonly #log: Log;
  readonly #stateDirectory: string;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: { router: Router; log: Log; stateDirectory: string }) {
    this.#router = options.router;
    this.#log = options.log;
    this.#stateDirectory = options.stateDirectory;
  }

  /** Reads the saved spec before the router is first checked. A missing or bad file is none. */
  async load(): Promise<void> {
    const text = await readFile(join(this.#stateDirectory, STATE_FILE), "utf8").catch(() => "");
    if (!text) return;
    try {
      const spec = routerFirewallSpecSchema.parse(JSON.parse(text));
      this.#router.trustedProxies = spec.proxyRanges;
      await this.#router.setFirewall(spec);
      this.#schedule(spec);
    } catch (error) {
      this.#log.warn("the saved Firewall couldn't be read; waiting for the control plane", {
        reason: (error as Error).message,
      });
    }
  }

  /**
   * Applies a published spec and saves it. Believing a proxy's header needs the router restarted
   * with its ranges: when a proxy is added or changed, the router restarts first and the rules
   * that read the header come after, so they never see a request whose header was dropped; when
   * it is taken away, the rules go first. A restart that fails leaves the router believing what
   * it did and the saved spec as it was, and the command fails, so the control plane says so and
   * sends it again later.
   */
  async apply(spec: RouterFirewallSpec): Promise<RouterFirewallApplied> {
    const router = this.#router;
    const before = router.trustedProxies;
    const restarting = before.join(",") !== spec.proxyRanges.join(",");
    if (restarting && spec.proxyRanges.length > 0) {
      router.trustedProxies = spec.proxyRanges;
      try {
        await router.ensure();
      } catch (error) {
        router.trustedProxies = before;
        throw error;
      }
      await router.setFirewall(spec);
    } else if (restarting) {
      await router.setFirewall(spec);
      router.trustedProxies = [];
      await router.ensure();
    } else {
      await router.setFirewall(spec);
    }
    await mkdir(this.#stateDirectory, { recursive: true, mode: 0o700 });
    await writeFileAtomically(
      join(this.#stateDirectory, STATE_FILE),
      `${JSON.stringify(spec)}\n`,
      0o600,
    );
    this.#schedule(spec);
    this.#log.info("applied the Firewall's rules", { restarting, waiting: !router.routesSynced });
    return { applied: true, restarting };
  }

  /** Rewrites the file when strict mode ends, so it ends on time even with Nearzero offline. */
  #schedule(spec: RouterFirewallSpec): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const ends = strictEndsAt(spec, new Date());
    if (!ends) return;
    const wait = Math.min(Math.max(ends.getTime() - Date.now() + 1_000, 0), LONGEST_WAIT_MS);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#router
        .refreshFirewall()
        .then(() => this.#log.info("strict mode ended"))
        .catch((error: unknown) =>
          this.#log.warn("couldn't end strict mode in the router", {
            reason: (error as Error).message,
          }),
        );
    }, wait);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

const runtimes = new WeakMap<Router, RouterFirewallRuntime>();

export function attachRouterFirewall(router: Router, runtime: RouterFirewallRuntime): void {
  runtimes.set(router, runtime);
}

export function routerFirewallFor(router: Router): RouterFirewallRuntime | null {
  return runtimes.get(router) ?? null;
}
