import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  AGENT_MESSAGES,
  keyRejectedBy,
  matchModel,
  noModelFrom,
  pickModel,
} from "@nearzero/shared";
import { toAnthropic } from "../../src/agent/provider/anthropic.ts";
import { usableModels } from "../../src/agent/provider/check.ts";
import { compatMessages, GEMINI_SKIP_SIGNATURE } from "../../src/agent/provider/compat.ts";
import { type CompatSpec, keyProblem, MAKERS } from "../../src/agent/provider/makers.ts";
import { configureAgent } from "../../src/agent/settings.ts";
import type { ModelKeyKind } from "../../src/db/schema.ts";
import { agentPolicyNamed } from "../../src/migration/labels.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import {
  type AgentHarness,
  createAgentHarness,
  follow,
  savedEvents,
  saveModelKey,
  send,
  waitState,
} from "./support.ts";

setDefaultTimeout(200_000);

// ---- Pure rules

describe("model lists (spec 19.10)", () => {
  const list = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

  test("a wanted model in a provider's list: same name, dots as dashes, else the newest dated one", () => {
    expect(matchModel("claude-sonnet-5-6", list("claude-sonnet-5-6"))?.id).toBe(
      "claude-sonnet-5-6",
    );
    expect(matchModel("gpt-6.2-sol", list("gpt-6-2-sol"))?.id).toBe("gpt-6-2-sol");
    expect(
      matchModel(
        "claude-sonnet-5-6",
        list("claude-sonnet-5-6-20261101", "claude-sonnet-5-6-20261215", "claude-haiku-5-5"),
      )?.id,
    ).toBe("claude-sonnet-5-6-20261215");
    expect(matchModel("gpt-6.2-sol", list("gpt-6-luna"))).toBeNull();
    expect(pickModel(["grok-4.7", "grok-4.3"], list("grok-4.3", "grok-3"))?.id).toBe("grok-4.3");
  });

  test("only chat models that take actions are kept, by name", () => {
    const openai = usableModels("openai", {
      data: [
        { id: "gpt-6.2-sol" },
        { id: "gpt-6-luna" },
        { id: "text-embedding-3-large" },
        { id: "gpt-6-realtime" },
        { id: "gpt-image-2" },
        { id: "o5-mini" },
        { id: "whisper-2" },
      ],
    });
    expect(openai.map((model) => model.id)).toEqual(["gpt-6-luna", "gpt-6.2-sol", "o5-mini"]);
    const openRouter = usableModels("openrouter", {
      data: [
        { id: "a/chat", name: "A: Chat", supported_parameters: ["tools", "temperature"] },
        { id: "b/no-tools", name: "B: Plain", supported_parameters: ["temperature"] },
        {
          id: "c/image",
          name: "C: Image",
          supported_parameters: ["tools"],
          architecture: { output_modalities: ["image"] },
        },
      ],
    });
    expect(openRouter).toEqual([{ id: "a/chat", name: "A: Chat" }]);
    const google = usableModels("google", {
      data: [{ id: "models/gemini-4-neon" }, { id: "models/text-embedding-005" }],
    });
    expect(google).toEqual([{ id: "gemini-4-neon", name: "gemini-4-neon" }]);
    const mistral = usableModels("mistral", {
      data: [
        {
          id: "mistral-large-2512",
          aliases: ["mistral-large-latest"],
          capabilities: { completion_chat: true, function_calling: true },
        },
        { id: "mistral-embed", capabilities: { completion_chat: false } },
      ],
    });
    expect(mistral.map((model) => model.id)).toEqual([
      "mistral-large-2512",
      "mistral-large-latest",
    ]);
  });

  test("what a refusal is about", () => {
    expect(keyProblem(401, "")).toBe("key");
    expect(keyProblem(400, "API key not valid. Please pass a valid API key.")).toBe("key");
    expect(keyProblem(400, "Your credit balance is too low to access the API")).toBe("limit");
    expect(keyProblem(429, "You exceeded your current quota")).toBe("limit");
    expect(keyProblem(429, "Rate limit reached")).toBeNull();
    expect(keyProblem(403, "Your team has no credits")).toBe("limit");
    expect(keyProblem(400, "messages: at least one message is required")).toBeNull();
  });

  test("the policy keeps its old name for imported bundles", () => {
    expect(agentPolicyNamed("Ask for the OpenRouter key in chat")).toBe("keys.ask-model-key");
    expect(agentPolicyNamed("Ask for a model key in chat")).toBe("keys.ask-model-key");
  });
});

describe("conversations in each API's shape", () => {
  test("Anthropic: system apart, results first in a user turn, neighbours joined", () => {
    const { system, messages } = toAnthropic([
      { role: "system", content: "Rules." },
      { role: "assistant", content: "Earlier answer." },
      { role: "user", content: "List them" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call 1/x", type: "function", function: { name: "list_projects", arguments: "" } },
        ],
      },
      { role: "tool", tool_call_id: "call 1/x", content: "[]" },
      { role: "user", content: "Thanks" },
    ]);
    expect(system).toBe("Rules.");
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(messages[0]?.content).toEqual([{ type: "text", text: "(continuing)" }]);
    const use = messages[3]?.content[0] as { type: string; id: string; input: unknown };
    expect(use.type).toBe("tool_use");
    expect(use.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(use.input).toEqual({});
    const result = messages[4]?.content[0] as { type: string; tool_use_id: string };
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: use.id });
    expect(messages[4]?.content[1]).toEqual({ type: "text", text: "Thanks" });
  });

  test("compatible APIs: their own action ids, Gemini's signature, no PDFs where none are read", () => {
    const history = [
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [
          {
            id: "call_abc.def/123",
            type: "function" as const,
            function: { name: "list_projects", arguments: "{}" },
          },
        ],
      },
      { role: "tool" as const, tool_call_id: "call_abc.def/123", content: "[]" },
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "Read this" },
          {
            type: "file" as const,
            file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AA" },
          },
        ],
      },
    ];
    // biome-ignore lint/suspicious/noExplicitAny: the test reads the shape.
    const mistral = compatMessages(MAKERS.mistral as CompatSpec, history) as any[];
    const id = mistral[0].tool_calls[0].id;
    expect(id).toMatch(/^[A-Za-z0-9]{9}$/);
    expect(mistral[1].tool_call_id).toBe(id);
    expect(mistral[2].content).toEqual([{ type: "text", text: "Read this" }]);
    // biome-ignore lint/suspicious/noExplicitAny: the test reads the shape.
    const google = compatMessages(MAKERS.google as CompatSpec, history) as any[];
    expect(google[0].tool_calls[0].extra_content).toEqual({
      google: { thought_signature: GEMINI_SKIP_SIGNATURE },
    });
    // biome-ignore lint/suspicious/noExplicitAny: the test reads the shape.
    const openai = compatMessages(MAKERS.openai as CompatSpec, history) as any[];
    expect(openai[0].tool_calls[0].id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
    expect(openai[2].content).toHaveLength(2);
  });
});

// ---- Fake makers

interface MakerRequest {
  path: string;
  headers: Headers;
  // biome-ignore lint/suspicious/noExplicitAny: tests read whatever was sent.
  body: any;
}

type AnthropicReply =
  | { text: string }
  | { tool: { id: string; name: string; input: Record<string, unknown> } }
  | { status: number; type: string; message: string };

/** Anthropic's Messages API and OpenAI's Chat Completions, as far as Nearzero uses them. */
class FakeMakers {
  readonly requests: MakerRequest[] = [];
  anthropicModels: { id: string; display_name: string }[] = [
    { id: "claude-sonnet-5-6", display_name: "Claude Sonnet 5.6" },
    { id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
    { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" },
  ];
  openaiModels = ["gpt-6.2-sol", "gpt-6-luna", "text-embedding-3"];
  /** Keys the makers take. */
  good = new Set(["sk-ant-good-key-0123", "sk-proj-good-key-0123"]);
  anthropic: AnthropicReply[] = [];
  #server: ReturnType<typeof Bun.serve> | null = null;

  get url(): string {
    return `http://127.0.0.1:${this.#server?.port}`;
  }

  start(): this {
    this.#server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => this.#handle(request),
    });
    return this;
  }

  stop(): void {
    this.#server?.stop(true);
  }

  reset(): void {
    this.requests.length = 0;
    this.anthropic = [];
    this.anthropicModels = [
      { id: "claude-sonnet-5-6", display_name: "Claude Sonnet 5.6" },
      { id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
      { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" },
    ];
    this.good = new Set(["sk-ant-good-key-0123", "sk-proj-good-key-0123"]);
  }

  async #handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const raw = request.method === "POST" ? await request.text() : "";
    this.requests.push({
      path: url.pathname,
      headers: request.headers,
      body: raw ? JSON.parse(raw) : null,
    });
    if (url.pathname.startsWith("/anthropic/")) return this.#anthropic(request, url, raw);
    return this.#openai(request, url, raw);
  }

  #anthropic(request: Request, url: URL, raw: string): Response {
    if (!this.good.has(request.headers.get("x-api-key") ?? "")) {
      return Response.json(
        { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
        { status: 401 },
      );
    }
    if (url.pathname.endsWith("/models")) {
      return Response.json({
        data: this.anthropicModels.map((model) => ({ ...model, type: "model" })),
        has_more: false,
        last_id: this.anthropicModels.at(-1)?.id ?? null,
      });
    }
    const body = JSON.parse(raw);
    // Titles and follow-ups (not streamed) never take a scripted reply.
    if (!body.stream) {
      const system = JSON.stringify(body.system ?? "");
      const text = system.includes("Write a title")
        ? "Listing projects"
        : system.includes("Suggest up to 3")
          ? "Show my projects"
          : "Analysis.";
      return Response.json({ content: [{ type: "text", text }], stop_reason: "end_turn" });
    }
    const reply = this.anthropic.shift() ?? { text: "Done." };
    if ("status" in reply) {
      return Response.json(
        { type: "error", error: { type: reply.type, message: reply.message } },
        { status: reply.status },
      );
    }
    const events: [string, unknown][] = [
      ["message_start", { type: "message_start", message: { id: "msg_1", content: [] } }],
    ];
    if ("text" in reply) {
      const half = Math.ceil(reply.text.length / 2);
      events.push(
        [
          "content_block_start",
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: reply.text.slice(0, half) },
          },
        ],
        ["ping", { type: "ping" }],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: reply.text.slice(half) },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }],
      );
    } else {
      const json = JSON.stringify(reply.tool.input);
      events.push(
        [
          "content_block_start",
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Looking." },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "tool_use",
              id: reply.tool.id,
              name: reply.tool.name,
              input: {},
            },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: json.slice(0, 1) },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: json.slice(1) },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }],
      );
    }
    events.push(["message_stop", { type: "message_stop" }]);
    const text = events
      .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      .join("");
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  }

  #openai(request: Request, url: URL, raw: string): Response {
    const auth = request.headers.get("authorization") ?? "";
    if (!this.good.has(auth.replace(/^Bearer /, ""))) {
      return Response.json(
        {
          error: {
            message: "Incorrect API key provided",
            type: "invalid_request_error",
            code: "invalid_api_key",
          },
        },
        { status: 401 },
      );
    }
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: this.openaiModels.map((id) => ({ id })) });
    }
    const body = JSON.parse(raw);
    if (!body.stream) {
      return Response.json({
        choices: [{ message: { role: "assistant", content: "Listing projects" } }],
      });
    }
    const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const text = [
      line({ choices: [{ delta: { content: "From " } }] }),
      line({ choices: [{ delta: { content: "OpenAI." } }] }),
      line({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ].join("");
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  }
}

// ---- Through the API and the Agent

let a: AgentHarness;
const makers = new FakeMakers().start();

function useMakers() {
  configureAgent(a.h.services, {
    makerUrls: { anthropic: `${makers.url}/anthropic/v1`, openai: `${makers.url}/openai/v1` },
  });
}

beforeAll(async () => {
  a = await createAgentHarness("nz_mp_");
});

afterAll(async () => {
  makers.stop();
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
  makers.reset();
  useMakers();
});

const answerOf = (events: { type: string; data: { delta?: string } }[]) =>
  events
    .filter((event) => event.type === "text")
    .map((event) => event.data.delta)
    .join("");

const anthropicTurns = () =>
  makers.requests.filter((request) => request.path.endsWith("/messages") && request.body?.stream);

const keyRow = (kind: ModelKeyKind) =>
  a.db
    .selectFrom("workspace_secret")
    .select(["kind", "check_state", "last_used_at"])
    .where("kind", "=", kind)
    .executeTakeFirst();

describe("the Agent model in Settings (spec 04 4.8, 19.10)", () => {
  test("one provider at a time: a key is checked, its models fetched, and another provider's replaces it", async () => {
    const browser = await setUpNamedOwner(a.h);
    const empty = await browser.get("/workspace/model-providers");
    expect(empty.body).toEqual({ key: null, models: null, modelsFetchedAt: null, model: null });
    const refused = await browser.put("/workspace/model-providers/anthropic", {
      key: "sk-ant-wrong-key-0123",
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields.key).toBe(
      "Anthropic refused this key. Check that you copied all of it and that it is still active.",
    );
    const elsewhere = await browser.put("/workspace/model-providers/anthropic", {
      key: "sk-or-v1-0123456789abcdef",
    });
    expect(elsewhere.body.error.fields.key).toBe(
      "This looks like an OpenRouter key. Choose OpenRouter above.",
    );

    const saved = await browser.put("/workspace/model-providers/anthropic", {
      key: "sk-ant-good-key-0123",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe(
      "Saved. Anthropic took the key and offers 3 models the Agent can use.",
    );
    const view = (await browser.get("/workspace/model-providers")).body;
    expect(view.key).toMatchObject({
      provider: "anthropic",
      providerName: "Anthropic",
      status: "working",
      masked: "sk-…0123",
      problem: null,
      addedBy: { name: "Olivia Owner" },
    });
    expect(view.models).toEqual([
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    ]);
    expect(view.model).toMatchObject({
      choice: null,
      choiceGone: false,
      automatic: { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
      current: { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    });
    expect(JSON.stringify(view)).not.toContain("good-key");

    const chosen = await browser.put("/workspace/agent-model", { model: "claude-opus-5-6" });
    expect(chosen.body.message).toBe("The Agent now uses Claude Opus 5.6.");
    const notListed = await browser.put("/workspace/agent-model", { model: "gpt-6.2-sol" });
    expect(notListed.status).toBe(400);
    expect(notListed.body.error.fields.model).toBe(
      "Anthropic doesn't offer that model. Choose one from the list.",
    );

    // OpenRouter's key replaces Anthropic's; the choice from Anthropic's list no longer counts.
    const switched = await browser.put("/workspace/model-providers/openrouter", {
      key: "sk-or-v1-0123456789abcdef",
    });
    expect(switched.body.message).toBe(
      "Saved. The Agent now runs on OpenRouter; the Anthropic key was removed. OpenRouter couldn't be reached to check it; it's checked the first time the Agent uses it.",
    );
    expect(await keyRow("model-key-anthropic")).toBeUndefined();
    const openRouter = (await browser.get("/workspace/model-providers")).body;
    expect(openRouter.key).toMatchObject({ provider: "openrouter", status: "added" });
    expect(openRouter.models.map((model: { id: string }) => model.id)).toEqual([
      "test/model",
      "test/small",
    ]);
    expect(openRouter.model).toMatchObject({
      choice: null,
      current: { id: "test/model" },
    });
    expect((await browser.put("/workspace/agent-model", { model: "test/small" })).status).toBe(200);
    const automatic = await browser.put("/workspace/agent-model", { model: "" });
    expect(automatic.body.setup.model.choice).toBeNull();
    expect(automatic.body.message).toBe("The Agent now picks its model: test/model.");

    // The old route saves OpenRouter's key too, and replaces another provider's the same way.
    await browser.put("/workspace/model-providers/openai", { key: "sk-proj-good-key-0123" });
    expect(await keyRow("model-key")).toBeUndefined();
    const openai = (await browser.get("/workspace/model-providers")).body;
    expect(openai.models.map((model: { id: string }) => model.id)).toEqual([
      "gpt-6-luna",
      "gpt-6.2-sol",
    ]);
    expect(openai.model.current.id).toBe("gpt-6.2-sol");
    await saveModelKey(browser);
    expect(await keyRow("model-key-openai")).toBeUndefined();

    expect((await browser.delete("/workspace/model-providers/openrouter")).status).toBe(200);
    const audit = await a.db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "like", "%model%")
      .orderBy("id")
      .execute();
    expect(audit.map((row) => row.action)).toEqual([
      "keys.model-saved",
      "agent.model-chosen",
      "keys.model-saved",
      "agent.model-chosen",
      "agent.model-chosen",
      "keys.model-saved",
      "keys.model-saved",
      "keys.model-removed",
    ]);
    expect(audit[2]?.details).toMatchObject({ provider: "openrouter", replaced: "anthropic" });
  });

  test("Check asks again and fetches the models again; a key the provider refuses shows why", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/anthropic", { key: "sk-ant-good-key-0123" });
    makers.anthropicModels.push({ id: "claude-fable-5-2", display_name: "Claude Fable 5.2" });
    const again = await browser.post("/workspace/model-providers/anthropic/check", {});
    expect(again.body).toMatchObject({
      ok: true,
      message: "Anthropic took the key and offers 4 models the Agent can use.",
    });
    expect(again.body.setup.models).toHaveLength(4);
    makers.good.delete("sk-ant-good-key-0123");
    const checked = await browser.post("/workspace/model-providers/anthropic/check", {});
    expect(checked.body).toMatchObject({
      ok: false,
      message:
        "Anthropic refused this key. Check that you copied all of it and that it is still active.",
    });
    expect(checked.body.setup.key.status).toBe("refused");
    const other = await browser.post("/workspace/model-providers/openai/check", {});
    expect(other.status).toBe(404);
  });
});

describe("the Agent on a maker's own key (spec 19.10)", () => {
  test("Anthropic's key answers, takes action calls and writes the title with its small model", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/anthropic", { key: "sk-ant-good-key-0123" });
    makers.anthropic.push(
      { tool: { id: "toolu_01", name: "list_projects", input: {} } },
      { text: "You have no projects yet." },
    );
    const sent = await send(browser, "what projects do I have");
    const events = await follow(a.h, browser, sent.turn.id);
    expect(answerOf(events)).toContain("You have no projects yet.");
    expect(events.find((event) => event.type === "turn.finished")?.data.state).toBe("finished");

    const [first, second] = anthropicTurns();
    expect(first?.headers.get("x-api-key")).toBe("sk-ant-good-key-0123");
    expect(first?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(first?.body.model).toBe("claude-sonnet-5-6");
    expect(first?.body.system[0].text).toContain("Nearzero");
    expect(first?.body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(first?.body.temperature).toBeUndefined();
    const tool = first?.body.tools.find((item: { name: string }) => item.name === "list_projects");
    expect(tool.input_schema.type).toBe("object");
    // The action call and its result come back in Anthropic's shape, with matching ids.
    const last = second?.body.messages.at(-1);
    const previous = second?.body.messages.at(-2);
    expect(
      previous.content.find((block: { type: string }) => block.type === "tool_use"),
    ).toMatchObject({ id: "toolu_01", name: "list_projects" });
    expect(last.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_01" });

    const titles = makers.requests.filter(
      (request) => request.path.endsWith("/messages") && request.body && !request.body.stream,
    );
    expect(titles.map((request) => request.body.model)).toContain("claude-haiku-5-5");
    // Nothing went to OpenRouter: the workspace has no key there.
    expect(a.model.requests).toHaveLength(0);
    const row = await keyRow("model-key-anthropic");
    expect(row?.check_state).toBe("working");
    expect(row?.last_used_at).not.toBeNull();
  });

  test("the chosen model answers", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/anthropic", { key: "sk-ant-good-key-0123" });
    await browser.put("/workspace/agent-model", { model: "claude-opus-5-6" });
    const sent = await send(browser, "hello there agent");
    await follow(a.h, browser, sent.turn.id);
    expect(anthropicTurns()[0]?.body.model).toBe("claude-opus-5-6");
  });

  test("OpenAI's key: its own model name, no temperature, a bearer key", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/openai", { key: "sk-proj-good-key-0123" });
    const sent = await send(browser, "hello there agent");
    const events = await follow(a.h, browser, sent.turn.id);
    expect(answerOf(events)).toBe("From OpenAI.");
    const turn = makers.requests.find(
      (request) => request.path.endsWith("/chat/completions") && request.body.stream,
    );
    expect(turn?.headers.get("authorization")).toBe("Bearer sk-proj-good-key-0123");
    expect(turn?.body.model).toBe("gpt-6.2-sol");
    expect(turn?.body.temperature).toBeUndefined();
  });

  test("a refused key waits for a new one, naming the provider, and isn't called again", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/anthropic", { key: "sk-ant-good-key-0123" });
    makers.good.delete("sk-ant-good-key-0123");
    const sent = await send(browser, "hello there agent");
    await waitState(a.db, sent.turn.id, "waiting");
    const events = await savedEvents(a.db, sent.turn.id);
    expect(answerOf(events).startsWith(keyRejectedBy("Anthropic"))).toBe(true);
    const form = events.find((event) => event.type === "form.requested")?.data.form;
    expect(form).toMatchObject({
      kind: "model_key",
      provider: "anthropic",
      placeholder: "sk-ant-…",
    });
    expect((await keyRow("model-key-anthropic"))?.check_state).toBe("refused");

    const before = anthropicTurns().length;
    const again = await send(browser, "hello again agent");
    await waitState(a.db, again.turn.id, "waiting");
    expect(anthropicTurns().length).toBe(before);
  });

  test("a provider that offers no model the Agent can use says so", async () => {
    const browser = await setUpNamedOwner(a.h);
    await browser.put("/workspace/model-providers/anthropic", { key: "sk-ant-good-key-0123" });
    makers.anthropicModels = [];
    await browser.post("/workspace/model-providers/anthropic/check", {});
    const sent = await send(browser, "hello there agent");
    const events = await follow(a.h, browser, sent.turn.id);
    expect(events.find((event) => event.type === "error")?.data).toEqual({
      code: "no_model_key",
      message: noModelFrom("Anthropic"),
    });
  });

  test("no key at all still asks for one in the chat", async () => {
    const browser = await setUpNamedOwner(a.h);
    const sent = await send(browser, "hello there agent");
    await waitState(a.db, sent.turn.id, "waiting");
    const events = await savedEvents(a.db, sent.turn.id);
    expect(answerOf(events)).toBe(AGENT_MESSAGES.noKeyAdmin);
    const form = events.find((event) => event.type === "form.requested")?.data.form;
    expect(form).toMatchObject({ kind: "model_key", placeholder: "sk-or-v1-…" });
    expect(form.provider).toBeUndefined();
  });
});
