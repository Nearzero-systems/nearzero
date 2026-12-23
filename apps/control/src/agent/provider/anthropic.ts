import type { HttpFetch } from "../../services.ts";
import { type AnthropicSpec, anthropicId, errorWords, makerErrorFor } from "./makers.ts";
import { failure, retryAfter, silenceWatch } from "./openrouter.ts";
import type {
  ChatRequest,
  ContentPart,
  ModelInputs,
  ModelMessage,
  ModelProvider,
  StreamChunk,
  StreamOptions,
} from "./provider.ts";
import { ProviderError } from "./provider.ts";

/** Anthropic needs a cap on every answer; used when the caller sets none. */
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 16_384;

const CACHE = { type: "ephemeral" } as const;

type Block = (
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string } }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string }
) & { cache_control?: typeof CACHE };

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: Block[];
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

function partToBlock(part: ContentPart): Block | null {
  if (part.type === "text") return part.text ? { type: "text", text: part.text } : null;
  if (part.type === "image_url") {
    const data = DATA_URL.exec(part.image_url.url);
    return data
      ? {
          type: "image",
          source: { type: "base64", media_type: data[1] ?? "", data: data[2] ?? "" },
        }
      : null;
  }
  if (part.type === "file") {
    const data = DATA_URL.exec(part.file.file_data);
    return data?.[1] === "application/pdf"
      ? {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: data[2] ?? "" },
        }
      : null;
  }
  return null;
}

function parseArguments(raw: string): unknown {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : { value };
  } catch {
    return {};
  }
}

/**
 * The Chat Completions conversation as Anthropic's Messages API wants it: system text on its own,
 * action results as user turns, turns alternating between user and assistant (neighbours of the
 * same role are joined), no empty text, and action ids of Anthropic's shape.
 */
export function toAnthropic(messages: ModelMessage[]): {
  system: string;
  messages: AnthropicMessage[];
} {
  const system: string[] = [];
  const out: AnthropicMessage[] = [];
  const push = (role: AnthropicMessage["role"], blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last?.role !== role) {
      out.push({ role, content: blocks });
      return;
    }
    const all = [...last.content, ...blocks];
    // Action results go first in a user turn.
    last.content =
      role === "user"
        ? [
            ...all.filter((block) => block.type === "tool_result"),
            ...all.filter((block) => block.type !== "tool_result"),
          ]
        : all;
  };
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim()) system.push(message.content.trim());
    } else if (message.role === "user") {
      const blocks =
        typeof message.content === "string"
          ? message.content
            ? [{ type: "text", text: message.content } as Block]
            : []
          : message.content.map(partToBlock).filter((block): block is Block => block !== null);
      push("user", blocks);
    } else if (message.role === "assistant") {
      const text = message.content ?? "";
      const blocks: Block[] = text.trim() ? [{ type: "text", text }] : [];
      for (const call of message.tool_calls ?? []) {
        blocks.push({
          type: "tool_use",
          id: anthropicId(call.id),
          name: call.function.name,
          input: parseArguments(call.function.arguments),
        });
      }
      push("assistant", blocks);
    } else {
      push("user", [
        {
          type: "tool_result",
          tool_use_id: anthropicId(message.tool_call_id),
          content: message.content || "(no output)",
        },
      ]);
    }
  }
  // The conversation must start with the person.
  if (out[0]?.role === "assistant") {
    out.unshift({ role: "user", content: [{ type: "text", text: "(continuing)" }] });
  }
  // An answer begun by the assistant may not end in white space.
  const final = out[out.length - 1];
  const lastBlock = final?.role === "assistant" ? final.content[final.content.length - 1] : null;
  if (lastBlock?.type === "text") lastBlock.text = lastBlock.text.trimEnd() || "…";
  return { system: system.join("\n\n"), messages: out };
}

/**
 * Prompt caching on Anthropic's own API: marks on the instructions (the actions come before
 * them), on the newest turn with the person's own words, and on the end of the conversation, so
 * each step of a turn reads the earlier ones from the cache. A one-off call marks only the
 * instructions. Three marks, under Anthropic's limit of four.
 */
export function withAnthropicCache(
  system: string,
  messages: AnthropicMessage[],
  onlyInstructions: boolean,
): {
  system: { type: "text"; text: string; cache_control: typeof CACHE }[] | undefined;
  messages: AnthropicMessage[];
} {
  const cachedSystem = system
    ? [{ type: "text" as const, text: system, cache_control: CACHE }]
    : undefined;
  if (onlyInstructions) return { system: cachedSystem, messages };
  const out = messages.map((message) => ({ ...message, content: [...message.content] }));
  const mark = (turn: AnthropicMessage | undefined) => {
    const index = turn ? turn.content.length - 1 : -1;
    const block = turn?.content[index];
    if (turn && block && !block.cache_control)
      turn.content[index] = { ...block, cache_control: CACHE };
  };
  mark(
    out.findLast(
      (message) =>
        message.role === "user" && message.content.some((block) => block.type !== "tool_result"),
    ),
  );
  mark(out[out.length - 1]);
  return { system: cachedSystem, messages: out };
}

const STOP_REASON: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  refusal: "content_filter",
};

/** Server-sent events from a response body: one { event, data } per blank-line separated block. */
async function* readEvents(
  body: ReadableStream<Uint8Array>,
  watch: { touch(): void; silent: boolean },
  signal: AbortSignal,
): AsyncIterable<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string) => {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    return data.length ? { event, data: data.join("\n") } : null;
  };
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunk = await reader.read();
    } catch (error) {
      throw failure(error, watch, signal);
    }
    if (chunk.done) break;
    watch.touch();
    buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
    let cut = buffer.indexOf("\n\n");
    while (cut >= 0) {
      const event = parse(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
      cut = buffer.indexOf("\n\n");
      if (event) yield event;
    }
  }
  const tail = parse(buffer.trim());
  if (tail) yield tail;
}

/**
 * Anthropic's own Messages API, called with the workspace's Anthropic key (spec 19.10). Thinking
 * isn't asked for: it would have to be sent back with its signature on every later turn, which
 * the conversation kept here doesn't hold.
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = "Anthropic";

  constructor(
    private readonly spec: AnthropicSpec,
    private readonly fetch: HttpFetch,
    private readonly baseUrl: string = spec.baseUrl,
  ) {}

  #body(request: ChatRequest, stream: boolean): string {
    const plain = toAnthropic(request.messages);
    const { system, messages } = withAnthropicCache(plain.system, plain.messages, !stream);
    const tools =
      request.tools && request.tools.length > 0 && request.toolChoice !== "none"
        ? request.tools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            input_schema: tool.function.parameters,
          }))
        : [];
    // No temperature: the newest Claude models refuse values other than their own.
    return JSON.stringify({
      model: request.model,
      max_tokens: request.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
      ...(system ? { system } : {}),
      messages,
      ...(tools.length > 0 ? { tools, tool_choice: { type: "auto" } } : {}),
      ...(stream ? { stream: true } : {}),
    });
  }

  async #post(
    key: string,
    body: string,
    signal: AbortSignal,
    watch: { silent: boolean },
    outer: AbortSignal,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": this.spec.version,
          "content-type": "application/json",
        },
        body,
        signal,
      });
    } catch (error) {
      throw failure(error, watch, outer);
    }
    if (!response.ok) {
      throw makerErrorFor(
        this.name,
        response.status,
        await errorWords(response),
        retryAfter(response),
      );
    }
    return response;
  }

  async *stream(
    key: string,
    request: ChatRequest,
    options: StreamOptions,
  ): AsyncIterable<StreamChunk> {
    const watch = silenceWatch(options);
    try {
      const response = await this.#post(
        key,
        this.#body(request, true),
        watch.signal,
        watch,
        options.signal,
      );
      watch.touch();
      if (!response.body) throw new ProviderError("unavailable", "The provider sent no answer.");
      let stop: string | null = null;
      let ended = false;
      // Anthropic numbers every block; action calls are numbered among themselves here.
      const toolIndex = new Map<number, number>();
      for await (const { event, data } of readEvents(response.body, watch, options.signal)) {
        if (event === "ping") continue;
        let message: {
          type?: string;
          index?: number;
          content_block?: { type?: string; id?: string; name?: string };
          delta?: {
            type?: string;
            text?: string;
            partial_json?: string;
            stop_reason?: string | null;
          };
          error?: { type?: string; message?: string };
        };
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        switch (message.type ?? event) {
          case "content_block_start":
            if (message.content_block?.type === "tool_use" && message.index !== undefined) {
              const index = toolIndex.size;
              toolIndex.set(message.index, index);
              yield {
                type: "tool_call",
                index,
                ...(message.content_block.id ? { id: message.content_block.id } : {}),
                ...(message.content_block.name ? { name: message.content_block.name } : {}),
              };
            }
            break;
          case "content_block_delta": {
            const delta = message.delta;
            if (delta?.type === "text_delta" && delta.text) {
              yield { type: "text", delta: delta.text };
            } else if (
              delta?.type === "input_json_delta" &&
              delta.partial_json &&
              message.index !== undefined
            ) {
              const index = toolIndex.get(message.index);
              if (index !== undefined) {
                yield { type: "tool_call", index, argumentsDelta: delta.partial_json };
              }
            }
            break;
          }
          case "message_delta":
            if (message.delta?.stop_reason) stop = message.delta.stop_reason;
            break;
          case "message_stop":
            ended = true;
            yield { type: "finish", reason: stop ? (STOP_REASON[stop] ?? stop) : "stop" };
            break;
          case "error": {
            const type = message.error?.type;
            const status =
              type === "overloaded_error"
                ? 529
                : type === "rate_limit_error"
                  ? 429
                  : type === "api_error"
                    ? 500
                    : 400;
            throw makerErrorFor(this.name, status, message.error?.message ?? "");
          }
          default:
            break;
        }
      }
      if (!ended && !options.signal.aborted) {
        throw new ProviderError(
          "unavailable",
          "The connection to Anthropic closed before the answer ended.",
        );
      }
    } finally {
      watch.done();
    }
  }

  async complete(key: string, request: ChatRequest, options: StreamOptions): Promise<string> {
    const watch = silenceWatch(options);
    try {
      const response = await this.#post(
        key,
        this.#body(request, false),
        watch.signal,
        watch,
        options.signal,
      );
      try {
        const body = (await response.json()) as { content?: { type?: string; text?: string }[] };
        return (body.content ?? [])
          .filter((block) => block.type === "text" && block.text)
          .map((block) => block.text)
          .join("");
      } catch (error) {
        throw failure(error, watch, options.signal);
      }
    } finally {
      watch.done();
    }
  }

  /** Claude models read images and PDFs, and no video. */
  async modelInputs(): Promise<ModelInputs> {
    return { images: true, pdfs: true, video: false };
  }
}
