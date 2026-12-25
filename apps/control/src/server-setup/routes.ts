import {
  AppError,
  CLEANUP_MAX_CONTAINERS,
  RUNNER_UPDATE_MESSAGES,
  type SetupRunView,
} from "@nearzero/shared";
import { Hono } from "hono";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import { EventQueue, lastEventId, sseResponse } from "../deploys/streaming.ts";
import { auditActor, workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { isOurId } from "../projects/objects.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { loadView } from "../servers/servers.ts";
import type { ControlServices } from "../services.ts";
import { storedAudit } from "./audit.ts";
import { cleanupContainers, cleanupView, setCleanup, startCleanup } from "./cleanup.ts";
import { auditServer, checkServer, shownValidation, validationOnOpen } from "./inspect.ts";
import { readSetupLog, type SetupEvent, setupBus } from "./log.ts";
import { latestRemoval } from "./removal.ts";
import { updateRunnerNow } from "./runner-update.ts";
import {
  endStaleRuns,
  failureOf,
  latestRun,
  loadRun,
  runView,
  setupView,
  startSetup,
} from "./runs.ts";
import {
  checkSecurityNow,
  securityView,
  setSecurityAutomatic,
  startSecurityUpdates,
} from "./security-updates.ts";
import { restartServer } from "./server-restart.ts";

/**
 * Setting servers up over SSH, and what setup leaves to look at (spec 09 9.3–9.6):
 * docs/api/server-setup.md documents each endpoint.
 */

const startSchema = z.object({
  /** "Use <user> and run setup again": the server's SSH user changes first. */
  sshUser: z.string().max(64).optional(),
});

const cleanupSchema = z.object({ enabled: z.boolean({ error: "Send enabled: true or false." }) });
const securitySchema = z.object({
  automatic: z.boolean({ error: "Send automatic: true or false." }),
});
/** Clean up now's body (spec 36): the stopped containers the person confirmed, if any. */
const cleanupRunSchema = z.object({
  containers: z
    .array(z.string().regex(/^[0-9a-f]{12,64}$/, "Send container ids as Docker gives them."))
    .max(CLEANUP_MAX_CONTAINERS, `Send at most ${CLEANUP_MAX_CONTAINERS} containers at a time.`)
    .default([]),
});

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const trustSchema = z.object({
  fingerprint: z
    .string()
    .trim()
    .regex(FINGERPRINT, "Paste the fingerprint as SHA256:… (43 characters after the colon)."),
});

function serverId(value: string): string {
  if (value === HOST_TARGET) {
    throw new AppError(
      "invalid_request",
      "The Nearzero host is set up by the installer, not over SSH.",
    );
  }
  if (!isOurId(value)) {
    throw new AppError(
      "not_found",
      "This server doesn't exist in this workspace, or you don't have access to it.",
    );
  }
  return value;
}

export function serverSetupRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // ---- Setup runs (spec 9.3)

  app.get("/servers/:id/setup", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ setup: await setupView(services, actor, serverId(c.req.param("id"))) });
  });

  app.post("/servers/:id/setup", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const json = /^application\/json\b/i.test(c.req.header("content-type") ?? "");
    const input = json ? await readBody(c, startSchema) : {};
    const result = await startSetup(services, actor, serverId(c.req.param("id")), input);
    return c.json({ setup: result.view, started: result.started }, 202);
  });

  /**
   * "Remove 0.1.x from this server" (spec 32.10): after setup stopped because Nearzero 0.1.x is
   * on the server, setup runs again, removes 0.1.x at step 3 by the uninstaller's rules and goes
   * on. Only after such a stop, so what goes was listed to the person first.
   */
  app.post("/servers/:id/setup/remove-legacy", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.manage", { kind: "server", id });
    // Answers "not found" for a server of another workspace.
    await setupView(services, actor, id);
    const latest = await latestRun(services.db, id);
    if (latest?.state !== "failed" || failureOf(latest.failure)?.kind !== "legacy_found") {
      throw new AppError(
        "conflict",
        "Setup didn't find Nearzero 0.1.x on this server, so there's nothing to remove. Run setup instead.",
      );
    }
    const result = await startSetup(services, actor, id, { removeLegacy: true });
    return c.json({ setup: result.view, started: result.started }, 202);
  });

  /**
   * The run's log and state, and the server's own view, as server-sent events; resumes from
   * Last-Event-ID (<run>:<seq>). `server` comes on open and whenever the server's readiness can
   * have changed (a run's state, its runner connecting or going away), so the dialog and every
   * place that shows the server follow one live state (spec 32.1). A run that stops reporting
   * while it is followed ends within half a minute of its tenth quiet minute (32.23c).
   */
  app.get("/servers/:id/setup/events", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.see", { kind: "server", id });
    await loadView(services, actor.workspace.id, id);
    const resume = lastEventId(c);
    const wanted = c.req.query("run");
    return sseResponse(c, async (writer, aborted) => {
      const queue = new EventQueue<SetupEvent>();
      const unsubscribe = setupBus.subscribe(id, (event) => queue.push(event));
      try {
        let run =
          wanted && isOurId(wanted)
            ? await loadRun(services.db, wanted)
            : await latestRun(services.db, id);
        if (run && run.server_id !== id) run = undefined;
        let runId = run?.id ?? null;
        let seq = resume && resume.id === runId ? resume.position : 0;
        /** What the last `run` event said, so a server change re-sends only a run that moved. */
        let sentRun = "";
        const sendRun = async (view: SetupRunView | null) => {
          sentRun = view ? `${view.id}:${view.state}:${view.step ?? ""}` : "";
          await writer.send("run", { run: view });
        };
        let sentServer = "";
        const sendServer = async () => {
          // A server deleted meanwhile ends nothing here: the stream just stops saying more.
          const view = await loadView(services, actor.workspace.id, id, actor.access).catch(
            () => null,
          );
          if (!view) return;
          const text = JSON.stringify(view);
          if (text === sentServer) return;
          sentServer = text;
          await writer.send("server", { server: view });
        };
        await sendRun(run ? runView(run) : null);
        await sendServer();
        const catchUp = async () => {
          if (!runId) return;
          for (;;) {
            const lines = await readSetupLog(services.db, runId, seq, 1_000);
            for (const line of lines) {
              seq = line.seq;
              await writer.send("log", { seq: line.seq, text: line.text }, `${runId}:${line.seq}`);
            }
            if (lines.length < 1_000) return;
          }
        };
        await catchUp();
        for (;;) {
          const event = await queue.next(aborted, 30_000);
          if (event === "aborted") return;
          if (event === "timeout") {
            // Ending it tells the bus, so the next event here is the run's new state.
            await endStaleRuns(services.db, {
              serverId: id,
              now: services.now(),
              log: services.log,
            }).catch(() => 0);
            continue;
          }
          if (event.type === "log") {
            if (event.runId !== runId) continue;
            if (event.seq <= seq) continue;
            if (event.seq > seq + 1) {
              await catchUp();
              continue;
            }
            seq = event.seq;
            await writer.send("log", { seq: event.seq, text: event.text }, `${runId}:${event.seq}`);
          } else if (event.type === "run") {
            const fresh = await loadRun(services.db, event.runId);
            if (!fresh || fresh.server_id !== id) continue;
            if (fresh.id !== runId) {
              // A new run started: follow it from its first line.
              runId = fresh.id;
              seq = 0;
            }
            // The server's view first: its badge says Failed or Ready by the time the Setup tab
            // says the run ended, never after (spec 32.23c "One name per state").
            await sendServer();
            await sendRun(runView(fresh));
            await catchUp();
          } else {
            // The server changed: its view, and the newest run when that moved too.
            const newest = await latestRun(services.db, id);
            if (newest) {
              const view = runView(newest);
              if (`${view.id}:${view.state}:${view.step ?? ""}` !== sentRun) {
                if (newest.id !== runId) {
                  runId = newest.id;
                  seq = 0;
                }
                await sendRun(view);
                await catchUp();
              }
            }
            await sendServer();
          }
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.get("/servers/:id/setup/log", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.see", { kind: "server", id });
    const wanted = c.req.query("run");
    const run =
      wanted && isOurId(wanted)
        ? await loadRun(services.db, wanted)
        : await latestRun(services.db, id);
    if (!run || run.server_id !== id) return c.json({ runId: null, lines: [], text: "" });
    const lines = await readSetupLog(services.db, run.id, 0, 20_000);
    return c.json({ runId: run.id, lines, text: lines.map((line) => line.text).join("\n") });
  });

  // ---- Updating an older runner (spec 32.25)

  /**
   * "Update runner": updates the server's runner now, over SSH, the way it updates by itself
   * after an upgrade (and retries one that failed). For people who may set the server up.
   */
  app.post("/servers/:id/runner/update", async (c) => {
    const actor = await workspaceActorFor(c, services);
    if (c.req.param("id") === HOST_TARGET) {
      throw new AppError("invalid_request", RUNNER_UPDATE_MESSAGES.hostRunner);
    }
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.manage", { kind: "server", id });
    // Answers "not found" for a server of another workspace.
    await loadView(services, actor.workspace.id, id);
    const update = await updateRunnerNow(services, id, actor.personId);
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "server.runner-update-requested",
      workspaceId: actor.workspace.id,
      target: { kind: "server", id },
      details: { from: update.from_version, to: update.to_version },
    });
    const view = await loadView(services, actor.workspace.id, id);
    return c.json({ runner: view.runner }, 202);
  });

  // ---- Host key (spec 9.2, 22.5)

  app.post("/servers/:id/host-key/trust", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.manage", { kind: "server", id });
    const { fingerprint } = await readBody(c, trustSchema);
    await services.db
      .updateTable("server")
      .set({ host_key_fingerprint: fingerprint, updated_at: new Date() })
      .where("id", "=", id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "server.host-key-trusted",
      workspaceId: actor.workspace.id,
      target: { kind: "server", id },
      details: { fingerprint },
    });
    return c.json({ hostKeyFingerprint: fingerprint });
  });

  app.delete("/servers/:id/host-key", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.manage", { kind: "server", id });
    await services.db
      .updateTable("server")
      .set({ host_key_fingerprint: null, updated_at: new Date() })
      .where("id", "=", id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    await recordAudit(services.db, services.log, auditActor(actor), {
      action: "server.host-key-forgotten",
      workspaceId: actor.workspace.id,
      target: { kind: "server", id },
    });
    return c.json({ hostKeyFingerprint: null });
  });

  // ---- Validation and the security audit (spec 9.4)

  // Both only read the server, so anyone who can see it may run them; changing anything still
  // needs its manage rights (spec 30 decisions part 2, R3-06).

  app.get("/servers/:id/validation", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    // ?fresh=1 is the details opening: a set-up server is checked again unless the stored
    // result is under a minute old.
    if (c.req.query("fresh") === "1") {
      return c.json({ validation: await validationOnOpen(services, actor, id) });
    }
    return c.json({ validation: await shownValidation(services, actor, id) });
  });

  app.post("/servers/:id/validation", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    return c.json({ validation: await checkServer(services, actor, id) });
  });

  app.get("/servers/:id/security-audit", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    await actor.access.require("server.see", { kind: "server", id });
    return c.json({ audit: await storedAudit(services, id) });
  });

  app.post("/servers/:id/security-audit", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = serverId(c.req.param("id"));
    return c.json({ audit: await auditServer(services, actor, id) });
  });

  // ---- Daily Docker cleanup (spec 9.4, 14.4); "host" works too (instance administrators)

  app.get("/servers/:id/docker-cleanup", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ cleanup: await cleanupView(services, actor, c.req.param("id")) });
  });

  app.put("/servers/:id/docker-cleanup", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { enabled } = await readBody(c, cleanupSchema);
    return c.json({ cleanup: await setCleanup(services, actor, c.req.param("id"), enabled) });
  });

  // Clean up now (spec 32.41): the same cleanup at once; answers while it runs. With the
  // stopped containers the person confirmed, those go first (spec 36). No body works as before.
  app.post("/servers/:id/docker-cleanup/run", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const length = Number(c.req.header("content-length") ?? "0");
    const hasBody = (c.req.header("content-type") ?? "") !== "" || length > 0;
    const { containers } = hasBody
      ? await readBody(c, cleanupRunSchema)
      : { containers: [] as string[] };
    return c.json(
      { cleanup: await startCleanup(services, actor, c.req.param("id"), containers) },
      202,
    );
  });

  // The stopped containers Clean up now may remove there (spec 36).
  app.get("/servers/:id/docker-cleanup/containers", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json(await cleanupContainers(services, actor, c.req.param("id")));
  });

  // ---- Automatic security updates (spec 46); "host" works too (instance administrators)

  app.get("/servers/:id/security-updates", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ updates: await securityView(services, actor, c.req.param("id")) });
  });

  app.put("/servers/:id/security-updates", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const { automatic } = await readBody(c, securitySchema);
    return c.json({
      updates: await setSecurityAutomatic(services, actor, c.req.param("id"), automatic),
    });
  });

  // Check now; answers while it runs.
  app.post("/servers/:id/security-updates/check", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ updates: await checkSecurityNow(services, actor, c.req.param("id")) }, 202);
  });

  // Update now (46.5); answers while it runs.
  app.post("/servers/:id/security-updates/run", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ updates: await startSecurityUpdates(services, actor, c.req.param("id")) }, 202);
  });

  // Restart (46.7); answers while it restarts.
  app.post("/servers/:id/restart", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ updates: await restartServer(services, actor, c.req.param("id")) }, 202);
  });

  // ---- Deleting a server with its services (spec 9.6)

  app.get("/servers/:id/removal", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const id = c.req.param("id");
    // Who can't see the server never learns of its delete, or the services on it (B1-48). Once
    // the server is gone, its finished delete is for those who may add and remove servers and
    // were given it (32.11): its name stays with them.
    const exists = isOurId(id)
      ? await services.db
          .selectFrom("server")
          .select("id")
          .where("id", "=", id)
          .where("workspace_id", "=", actor.workspace.id)
          .executeTakeFirst()
      : undefined;
    if (exists) await actor.access.require("server.see", { kind: "server", id });
    else if (!actor.access.can("servers.add") || !actor.access.seesServer(id)) {
      throw new AppError(
        "not_found",
        "This server doesn't exist in this workspace, or you don't have access to it.",
      );
    }
    const removal = await latestRemoval(services, actor, id);
    if (!removal && !exists) {
      throw new AppError(
        "not_found",
        "This server doesn't exist in this workspace, or you don't have access to it.",
      );
    }
    return c.json({ removal });
  });

  return app;
}
