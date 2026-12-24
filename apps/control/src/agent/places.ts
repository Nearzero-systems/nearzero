import { AGENT_LIMITS, AGENT_MESSAGES, type AgentPlace, AppError } from "@nearzero/shared";
import type { WorkspaceActor } from "../http/actor.ts";
import { projectTarget } from "../projects/objects.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";
import { intentOf, splitClauses } from "./flows/parse.ts";

/**
 * Projects and servers attached to a message (spec 19.3, 51.6): checked against what the person
 * may see when it is sent, told to the model with the message, and written into the words the
 * guided deploy reads.
 */

/** The attached places this person may see now, by their current names. */
async function seenPlaces(
  services: ControlServices,
  actor: WorkspaceActor,
  wanted: readonly Pick<AgentPlace, "kind" | "id">[],
): Promise<AgentPlace[]> {
  const ids = (kind: AgentPlace["kind"]) =>
    wanted.filter((item) => item.kind === kind && item.id !== HOST_TARGET).map((item) => item.id);
  const named = async (table: "project" | "server", list: string[]) =>
    list.length === 0
      ? []
      : services.db
          .selectFrom(table)
          .select(["id", "name"])
          .where("workspace_id", "=", actor.workspace.id)
          .where("id", "in", list)
          .execute();
  const [projects, servers] = await Promise.all([
    named("project", ids("project")),
    named("server", ids("server")),
  ]);
  const names = new Map<string, string>();
  for (const row of projects) {
    if (actor.access.can("project.see", projectTarget(row.id))) names.set(row.id, row.name);
  }
  for (const row of servers) {
    if (actor.access.can("server.see", { kind: "server", id: row.id })) names.set(row.id, row.name);
  }
  if (actor.access.can("host.use")) names.set(HOST_TARGET, "Nearzero host");
  const places = new Map<string, AgentPlace>();
  for (const { kind, id } of wanted) {
    const name = names.get(id);
    if (name !== undefined) places.set(`${kind}:${id}`, { kind, id, name });
  }
  return [...places.values()];
}

/** The places of a message being sent. One that is gone or out of reach refuses the message. */
export async function placesForMessage(
  services: ControlServices,
  actor: WorkspaceActor,
  wanted: readonly Pick<AgentPlace, "kind" | "id">[],
): Promise<AgentPlace[]> {
  const asked = new Set(wanted.map((item) => `${item.kind}:${item.id}`));
  if (asked.size > AGENT_LIMITS.placesPerMessage) {
    throw new AppError("invalid_request", AGENT_MESSAGES.tooManyPlaces, {
      fields: { places: AGENT_MESSAGES.tooManyPlaces },
    });
  }
  const places = await seenPlaces(services, actor, wanted);
  if (places.length < asked.size) {
    throw new AppError("invalid_request", AGENT_MESSAGES.placeGone, {
      fields: { places: AGENT_MESSAGES.placeGone },
    });
  }
  return places;
}

/** A retried message's places, without any that went away since. */
export const placesForRetry = seenPlaces;

const spoken = (place: AgentPlace): string =>
  place.id === HOST_TARGET
    ? "the Nearzero host"
    : `the ${place.kind} ${JSON.stringify(place.name)}`;

/** What the model reads after the message's own words; empty without places. */
export function placesNote(places: readonly AgentPlace[]): string {
  return places.length === 0
    ? ""
    : `[Attached to this message: ${places.map(spoken).join(", ")}. The message is about exactly ${places.length === 1 ? "this one" : "these"}, unless its words say otherwise.]`;
}

/** Names the guided deploy can read out of a sentence. */
const PLAIN_NAME = /^[\w.:-]+$/;

/**
 * The words for the guided steps: a request to deploy a repository gets its attached project and
 * server written out ("… in the shop project on the web-1 server"). Null when the places can't be
 * said that way or the request isn't a deploy: the message is then the model's.
 */
export function guidedWords(text: string, places: readonly AgentPlace[]): string | null {
  if (places.length === 0) return text;
  const projects = places.filter((place) => place.kind === "project");
  const servers = places.filter((place) => place.kind === "server");
  if (projects.length > 1 || servers.length > 1) return null;
  const parts = [text.trim().replace(/[\s.!]+$/, "")];
  for (const place of [...projects, ...servers]) {
    if (place.id === HOST_TARGET) parts.push("on the Nearzero host");
    else if (!PLAIN_NAME.test(place.name)) return null;
    else if (place.kind === "project") parts.push(`in the ${place.name} project`);
    else parts.push(`on the ${place.name} server`);
  }
  const words = parts.join(" ");
  const clauses = splitClauses(words);
  if (clauses?.length !== 1) return null;
  const intent = intentOf(clauses[0] as string);
  if (intent?.flow !== "git_link" && intent?.flow !== "git_import") return null;
  const [project] = projects;
  const [server] = servers;
  // Said and attached disagree, or the sentence reads another way: the model sorts it out.
  if (project && intent.project?.toLowerCase() !== project.name.toLowerCase()) return null;
  if (
    server &&
    server.id !== HOST_TARGET &&
    intent.server?.toLowerCase() !== server.name.toLowerCase()
  )
    return null;
  return words;
}
