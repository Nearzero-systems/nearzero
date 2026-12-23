import type { HttpFetch } from "../../services.ts";
import { type CompatSpec, errorWords, makerErrorFor } from "./makers.ts";
import {
  type ChatContent,
  contentText,
  failure,
  readChatStream,
  retryAfter,
  silenceWatch,
} from "./openrouter.ts";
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

/** Google's documented thought signature for action calls whose real signature isn't at hand. */
export const GEMINI_SKIP_SIGNATURE = "skip_thought_signature_validator";

/**
 * The conversation in the plain Chat Completions shape every compatible API takes, with action
 * call ids of this API's shape, and no PDFs (the Agent sends their text instead: spec 19.10).
 */
export function compatMessages(spec: CompatSpec, messages: ModelMessage[]): unknown[] {
  return messages.map((message) => {
    switch (message.role) {
      case "assistant":
        return {
          role: "assistant",
          content: message.content ?? null,
          ...(message.tool_calls?.length
            ? {
                tool_calls: message.tool_calls.map((call, index) => ({
                  id: spec.toolCallId(call.id),
                  type: "function",
                  function: {
                    name: call.function.name,
                    arguments: call.function.arguments || "{}",
                  },
                  // Gemini signs only the first of the calls it makes together.
                  ...(spec.thoughtSignature && index === 0
                    ? { extra_content: { google: { thought_signature: GEMINI_SKIP_SIGNATURE } } }
                    : {}),
                })),
              }
            : {}),
        };
      case "tool":
        return {
          role: "tool",
          tool_call_id: spec.toolCallId(message.tool_call_id),
          content: message.content,
        };
      case "user":
        return {
          role: "user",
          content: Array.isArray(message.content) ? message.content.filter(takes) : message.content,
        };
      default:
        return { role: message.role, content: message.content };
    }
  });
}

const takes = (part: ContentPart) => part.type === "text" || part.type === "image_url";

/**
 * A maker's own OpenAI-compatible Chat Completions API (Google, xAI, Mistral), called with the
 * workspace's key for that maker (spec 19.10).
 */
export class CompatProvider implements ModelProvider {
  constructor(
    readonly name: string,
    private readonly spec: CompatSpec,
    private readonly fetch: HttpFetch,
    /** The API's address: the spec's own, or a test server's. */
    private readonly baseUrl: string = spec.baseUrl,
  ) {}

  #body(request: ChatRequest, stream: boolean): string {
    return JSON.stringify({
      model: request.model,
      messages: compatMessages(this.spec, request.messages),
      stream,
      ...(request.tools && request.tools.length > 0 && request.toolChoice !== "none"
        ? { tools: request.tools, tool_choice: request.toolChoice ?? "auto" }
        : {}),
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    });
  }

  #headers(key: string): Record<string, string> {
    return { authorization: `Bearer ${key}`, "content-type": "application/json" };
  }

  #error = (status: number, words: string, retry: number | null = null) =>
    makerErrorFor(this.name, status, words, retry);

  async *stream(
    key: string,
    request: ChatRequest,
    options: StreamOptions,
  ): AsyncIterable<StreamChunk> {
    const watch = silenceWatch(options);
    try {
      let response: Response;
      try {
        response = await this.fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { ...this.#headers(key), accept: "text/event-stream" },
          body: this.#body(request, true),
          signal: watch.signal,
        });
      } catch (error) {
        throw failure(error, watch, options.signal);
      }
      watch.touch();
      if (!response.ok) {
        throw this.#error(response.status, await errorWords(response), retryAfter(response));
      }
      if (!response.body) throw new ProviderError("unavailable", "The provider sent no answer.");
      yield* readChatStream(response.body, watch, options.signal, (status, words) =>
        this.#error(status, words),
      );
    } finally {
      watch.done();
    }
  }

  async complete(key: string, request: ChatRequest, options: StreamOptions): Promise<string> {
    const watch = silenceWatch(options);
    try {
      let response: Response;
      try {
        response = await this.fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.#headers(key),
          body: this.#body(request, false),
          signal: watch.signal,
        });
      } catch (error) {
        throw failure(error, watch, options.signal);
      }
      if (!response.ok) {
        throw this.#error(response.status, await errorWords(response), retryAfter(response));
      }
      try {
        const parsed = (await response.json()) as {
          choices?: { message?: { content?: ChatContent } }[];
        };
        return contentText(parsed.choices?.[0]?.message?.content);
      } catch (error) {
        throw failure(error, watch, options.signal);
      }
    } finally {
      watch.done();
    }
  }

  /** What these APIs take is known without asking. */
  async modelInputs(): Promise<ModelInputs> {
    return { images: true, pdfs: false, video: false };
  }
}
