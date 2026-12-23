import type { Db } from "../db/database.ts";
import { type FileRow, newBudget, renderMessage, sessionFiles } from "./files.ts";
import type { ModelInputs, ModelMessage, ModelReasoning, ToolCall } from "./provider/provider.ts";
import { clipMiddle } from "./servers/output.ts";
import "./tables.ts";

/**
 * What the model has been told in a session, stored item by item (agent_model_item) so a turn
 * waiting on a form can continue after a restart, and the next question sees the earlier ones.
 * Items never hold a value typed into a secure form; tool results are already redacted and cut.
 */

export type ModelItem =
  | { role: "user"; text: string; fileIds: string[] }
  | {
      role: "assistant";
      text: string;
      toolCalls: { id: string; name: string; arguments: string }[];
      /** Kept for the actions of the turn in progress only: later turns don't need it. */
      reasoning?: ModelReasoning;
    }
  | { role: "tool"; toolCallId: string; name: string; content: string }
  | { role: "note"; text: string }
  | { role: "files"; fileIds: string[] };

export interface StoredItem {
  turnId: string;
  item: ModelItem;
}

export async function loadItems(db: Db, sessionId: string): Promise<StoredItem[]> {
  const rows = await db
    .selectFrom("agent_model_item as i")
    .innerJoin("agent_turn as t", "t.id", "i.turn_id")
    .select(["i.turn_id", "i.item"])
    .where("i.session_id", "=", sessionId)
    .where("t.hidden", "=", false)
    .orderBy("i.id")
    .execute();
  return rows.map((row) => ({ turnId: row.turn_id, item: row.item as ModelItem }));
}

export async function saveItem(
  db: Db,
  sessionId: string,
  turnId: string,
  item: ModelItem,
): Promise<void> {
  await db
    .insertInto("agent_model_item")
    .values({ session_id: sessionId, turn_id: turnId, item: JSON.stringify(item) })
    .execute();
}

const HISTORY_TURNS = 40;
const HISTORY_CHARS = 400_000;

/** What of an item counts toward the history's size: not the reasoning, which isn't sent again. */
const spoken = (key: string, value: unknown) => (key === "reasoning" ? undefined : value);

/** Keeps the newest whole turns that fit, so action calls and their results stay together. */
function window(items: StoredItem[], currentTurnId: string): StoredItem[] {
  const order: string[] = [];
  for (const entry of items) if (order.at(-1) !== entry.turnId) order.push(entry.turnId);
  let turns = order.slice(-HISTORY_TURNS);
  const size = (ids: string[]) =>
    items
      .filter((entry) => ids.includes(entry.turnId))
      .reduce((sum, entry) => sum + JSON.stringify(entry.item, spoken).length, 0);
  while (turns.length > 1 && turns[0] !== currentTurnId && size(turns) > HISTORY_CHARS)
    turns = turns.slice(1);
  const keep = new Set(turns);
  return items.filter((entry) => keep.has(entry.turnId));
}

/**
 * The chat as model messages after the system prompt. Every action call gets a result (a turn
 * stopped mid-action left none), and images are budgeted newest message first.
 */
/** Actions whose results are server output: commands and outside checks (spec 34.3). */
const SERVER_OUTPUT = new Set([
  "run_server_command",
  "check_dns",
  "check_http",
  "check_tls",
  "check_ports",
]);
/** How many of the current request's newest server outputs the model gets again whole. */
const WHOLE_OUTPUTS = 6;
const OLD_OUTPUT_CHARS = 1_500;
const SHORTENED_NOTE = "\n[Older output, shortened. Run it again if you need all of it.]";

/**
 * An older server output as the model gets it again: at most about 1,500 characters, cut in the
 * middle of the server's own text so the untrusted-data marks around it stay whole.
 */
export function shortenOldOutput(content: string): string {
  if (content.length <= OLD_OUTPUT_CHARS) return content;
  const open = content.indexOf("<untrusted_data");
  const openEnd = open === -1 ? -1 : content.indexOf(">\n", open);
  const close = content.lastIndexOf("</untrusted_data>");
  if (openEnd !== -1 && close > openEnd) {
    const before = content.slice(0, openEnd + 2);
    const inner = content.slice(openEnd + 2, close);
    const after = content.slice(close);
    const room = Math.max(400, OLD_OUTPUT_CHARS - before.length - Math.min(after.length, 400));
    const head = Math.floor(room * 0.35);
    return `${before}${clipMiddle(inner, { head, tail: room - head })}${after}${SHORTENED_NOTE}`;
  }
  return `${clipMiddle(content, { head: 500, tail: 1_000 })}${SHORTENED_NOTE}`;
}

export async function buildMessages(
  db: Db,
  sessionId: string,
  items: StoredItem[],
  currentTurnId: string,
  inputs: ModelInputs,
): Promise<ModelMessage[]> {
  const kept = window(items, currentTurnId);
  const files = new Map<string, FileRow>(
    (await sessionFiles(db, sessionId)).map((row) => [row.id, row]),
  );
  const budget = newBudget();
  const rendered: (ModelMessage | null)[] = new Array(kept.length).fill(null);
  let wholeOutputs = WHOLE_OUTPUTS;
  // Newest first, so the newest images win the request's budget.
  for (let index = kept.length - 1; index >= 0; index--) {
    const { item, turnId } = kept[index] as StoredItem;
    if (item.role === "user") {
      const attached = item.fileIds
        .map((id) => files.get(id))
        .filter((row): row is FileRow => !!row);
      rendered[index] = {
        role: "user",
        content: await renderMessage(
          db,
          item.text,
          attached,
          inputs,
          budget,
          turnId === currentTurnId,
        ),
      };
    } else if (item.role === "files") {
      const attached = item.fileIds
        .map((id) => files.get(id))
        .filter((row): row is FileRow => !!row);
      const content = await renderMessage(
        db,
        "Here are the files you asked to look at again.",
        attached,
        inputs,
        budget,
        true,
      );
      rendered[index] = { role: "user", content };
    } else if (item.role === "note") {
      rendered[index] = {
        role: "user",
        content: `[Note from Nearzero, not written by the person] ${item.text}`,
      };
    } else if (item.role === "assistant") {
      const toolCalls: ToolCall[] = item.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" },
      }));
      rendered[index] = {
        role: "assistant",
        content: item.text || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(item.reasoning && turnId === currentTurnId ? { reasoning: item.reasoning } : {}),
      };
    } else {
      let content = item.content;
      if (SERVER_OUTPUT.has(item.name)) {
        if (turnId === currentTurnId && wholeOutputs > 0) wholeOutputs -= 1;
        else content = shortenOldOutput(content);
      }
      rendered[index] = { role: "tool", tool_call_id: item.toolCallId, content };
    }
  }
  // Pair every call with a result, in order.
  const messages: ModelMessage[] = [];
  let open: string[] = [];
  const closeOpen = () => {
    for (const id of open) {
      messages.push({
        role: "tool",
        tool_call_id: id,
        content: "No result: the request was stopped before this finished.",
      });
    }
    open = [];
  };
  for (const message of rendered) {
    if (!message) continue;
    if (message.role === "tool") {
      if (!open.includes(message.tool_call_id)) continue;
      open = open.filter((id) => id !== message.tool_call_id);
      messages.push(message);
      continue;
    }
    closeOpen();
    messages.push(message);
    if (message.role === "assistant" && message.tool_calls)
      open = message.tool_calls.map((call) => call.id);
  }
  // Calls of the turn in progress are answered by the loop itself.
  if (open.length > 0) closeOpen();
  return messages;
}
