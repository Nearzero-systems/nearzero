import { AppError, AUDIT_RETENTION_CHOICES } from "@nearzero/shared";
import { type Context, Hono } from "hono";
import { sql } from "kysely";
import { z } from "zod";
import { auditActor, workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import type { ControlServices } from "../services.ts";
import { auditRetentionDays, recordAudit } from "./audit.ts";
import { AUDIT_AREAS } from "./events.ts";
import {
  AUDIT_CSV_HEADER,
  AUDIT_EXPORT_MAX,
  auditCount,
  auditCsvLine,
  auditExport,
  auditPage,
  auditPeople,
  readFilters,
} from "./log.ts";

/**
 * The audit log (spec 49.7): a page of events, their export, and how long they are kept. There is
 * no endpoint that changes or deletes an event. docs/api/security.md documents each endpoint.
 */

const DAYS = AUDIT_RETENTION_CHOICES.map((choice) => choice.days);

const retentionSchema = z.object({
  days: z
    .number({ error: "Send days as a number." })
    .refine((days) => (DAYS as readonly number[]).includes(days), {
      error: "Keep audit events for 90, 180, 365 or 730 days.",
    }),
});

function cursor(value: string | undefined): number | null {
  if (value === undefined || value === "") return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new AppError("invalid_request", "That page doesn't exist. Open the audit log again.");
  }
  return id;
}

export function auditRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { db, log } = services;

  const filtersOf = (c: Context<AppEnv>) =>
    readFilters({
      who: c.req.query("who"),
      area: c.req.query("area"),
      from: c.req.query("from"),
      to: c.req.query("to"),
      q: c.req.query("q"),
      tz: c.req.query("tz"),
    });

  app.get("/audit-events", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("audit.see");
    const [page, people, days] = await Promise.all([
      auditPage(db, actor, filtersOf(c), {
        before: cursor(c.req.query("before")),
        after: cursor(c.req.query("after")),
      }),
      auditPeople(db, actor.workspace.id),
      auditRetentionDays(db),
    ]);
    return c.json({
      ...page,
      people,
      areas: Object.entries(AUDIT_AREAS).map(([key, label]) => ({ key, label })),
      retention: { days, canChange: actor.isInstanceAdmin },
    });
  });

  app.get("/audit-events/export", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("audit.see");
    const format = c.req.query("format") ?? "csv";
    if (format !== "csv" && format !== "jsonl") {
      throw new AppError("invalid_request", "Export as csv or jsonl.");
    }
    const filters = filtersOf(c);
    const events = await auditCount(db, actor, filters);
    if (events > AUDIT_EXPORT_MAX) {
      throw new AppError(
        "invalid_request",
        `An export holds up to ${AUDIT_EXPORT_MAX.toLocaleString("en-US")} events. Choose fewer days, or run sudo nearzero audit on the server.`,
      );
    }
    await recordAudit(db, log, auditActor(actor), {
      action: "audit.exported",
      workspaceId: actor.workspace.id,
      details: {
        events,
        format: format === "csv" ? "CSV" : "JSON Lines",
        ...(filters.since ? { from: filters.since.toISOString() } : {}),
        ...(filters.until ? { to: filters.until.toISOString() } : {}),
      },
    });
    const encoder = new TextEncoder();
    const pages = auditExport(db, actor, filters);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // A byte order mark, so spreadsheets read names with accents correctly.
        if (format === "csv") controller.enqueue(encoder.encode(`\uFEFF${AUDIT_CSV_HEADER}`));
      },
      async pull(controller) {
        try {
          const next = await pages.next();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(
            encoder.encode(
              next.value
                .map((entry) =>
                  format === "csv" ? auditCsvLine(entry) : `${JSON.stringify(entry)}\n`,
                )
                .join(""),
            ),
          );
        } catch (error) {
          log.error("an audit export stopped", { error });
          controller.error(error);
        }
      },
      async cancel() {
        await pages.return(undefined);
      },
    });
    const day = new Date(services.now()).toISOString().slice(0, 10);
    return new Response(body, {
      headers: {
        "content-type":
          format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
        "content-disposition": `attachment; filename="audit-log-${actor.workspace.slug}-${day}.${format}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  /** How many events a shorter time would remove, for the confirmation. */
  app.get("/audit-events/retention", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("install-security.manage");
    const days = Number(c.req.query("days") ?? "");
    if (!(DAYS as readonly number[]).includes(days)) {
      throw new AppError("invalid_request", "Keep audit events for 90, 180, 365 or 730 days.");
    }
    const row = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("occurred_at", "<", sql<Date>`now() - make_interval(days => ${days}::integer)`)
      .executeTakeFirstOrThrow();
    return c.json({ days, removes: Number(row.count) });
  });

  app.put("/audit-events/retention", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await actor.access.require("install-security.manage");
    const { days } = await readBody(c, retentionSchema);
    const before = await auditRetentionDays(db);
    if (before !== days) {
      await db.updateTable("install_state").set({ audit_retention_days: days }).execute();
      await recordAudit(db, log, auditActor(actor), {
        action: "security.audit-retention-changed",
        workspaceId: actor.workspace.id,
        details: {
          label: AUDIT_RETENTION_CHOICES.find((choice) => choice.days === days)?.label,
          from: before,
          to: days,
        },
      });
    }
    return c.json({ days, message: "Saved" });
  });

  return app;
}
