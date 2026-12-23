import type { HttpFetch } from "../../services.ts";
import { errorWords, makerErrorFor, openAiId } from "./makers.ts";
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
import { readEvents } from "./sse.ts";

/** Models that reason before they answer, and take a reasoning effort. */
const REASONS = /^(?:gpt-(?:[5-9]|\d\d)|o\d)(?!.*-chat)/;

function partToInput(part: ContentPart): unknown | null {
  if (part.type === "text") return part.text ? { type: "input_text", text: part.text } : null;
  if (part.type === "image_url") return { type: "input_image", image_url: part.image_url.url };
  if (part.type === "file") {
    return {
      type: "input_file",
      filename: part.file.filename,
      file_data: part.file.file_data,
    };
  }
  return null;
}

/**
 * The conversation as the Responses API wants it: the instructions on their own, then messages,
 * action calls and their results as items in order. Reasoning the same model returned with an
 * action call goes back in front of that call, as OpenAI asks.
 */
export function toResponses(
  messages: ModelMessage[],
  model: string,
  withReasoning = true,
): { instructions: string; input: unknown[]; reasoning: boolean } {
  const instructions: string[] = [];
  const input: unknown[] = [];
  let reasoning = false;
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim()) instructions.push(message.content.trim());
    } else if (message.role === "user") {
      const content =
        typeof message.content === "string"
          ? message.content
          : message.content.map(partToInput).filter((part) => part !== null);
      if (content.length > 0) input.push({ role: "user", content });
    } else if (message.role === "assistant") {
      if (withReasoning && message.reasoning?.model === model) {
        input.push(...message.reasoning.items);
        reasoning = true;
      }
      if (message.content?.trim()) input.push({ role: "assistant", content: message.content });
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: openAiId(call.id),
          name: call.function.name,
          arguments: call.function.arguments || "{}",
        });
      }
    } else {
      input.push({
        type: "function_call_output",
        call_id: openAiId(message.tool_call_id),
        output: message.content,
      });
    }
  }
  return { instructions: instructions.join("\n\n"), input, reasoning };
}

/** The error codes OpenAI sends inside a stream, as the HTTP status that means the same. */
function statusOf(code: string | null | undefined): number {
  if (!code || code === "server_error" || code === "vector_store_timeout") return 500;
  if (code === "rate_limit_exceeded" || code === "insufficient_quota") return 429;
  return 400;
}

interface ResponseBody {
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  error?: { code?: string | null; message?: string } | null;
  incomplete_details?: { reason?: string } | null;
}

interface ResponseEvent {
  type?: string;
  output_index?: number;
  delta?: string;
  item?: {
    type?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    encrypted_content?: string | null;
  };
  response?: ResponseBody;
  code?: string | null;
  message?: string;
}

/**
 * OpenAI's Responses API, called with the workspace's OpenAI key (spec 19.10). Its Chat
 * Completions API doesn't let current GPT models take actions while they reason, so the Agent
 * can't run there. Nothing is stored at OpenAI: the whole conversation goes with every request.
 */
export class ResponsesProvider implements ModelProvider {
  constructor(
    readonly name: string,
    private readonly fetch: HttpFetch,
    /** The API's address: OpenAI's own, or a test server's. */
    private readonly baseUrl: string,
  ) {}

  #body(request: ChatRequest, stream: boolean, withReasoning: boolean) {
    const { instructions, input, reasoning } = toResponses(
      request.messages,
      request.model,
      withReasoning,
    );
    const body = JSON.stringify({
      model: request.model,
      ...(instructions ? { instructions } : {}),
      input,
      store: false,
      stream,
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              name: tool.function.name,
              description: tool.function.description,
              parameters: tool.function.parameters,
              // Optional fields stay optional; the action itself checks what it gets.
              strict: false,
            })),
            tool_choice: request.toolChoice ?? "auto",
          }
        : {}),
      ...(request.maxTokens ? { max_output_tokens: request.maxTokens } : {}),
      // Titles and follow-ups need little thought. No temperature: reasoning models refuse it.
      ...(!stream && REASONS.test(request.model) ? { reasoning: { effort: "low" } } : {}),
    });
    return { body, reasoning };
  }

  async #post(
    key: string,
    request: ChatRequest,
    stream: boolean,
    watch: ReturnType<typeof silenceWatch>,
    outer: AbortSignal,
  ): Promise<Response> {
    for (let withReasoning = true; ; withReasoning = false) {
      const { body, reasoning } = this.#body(request, stream, withReasoning);
      let response: Response;
      try {
        response = await this.fetch(`${this.baseUrl}/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            ...(stream ? { accept: "text/event-stream" } : {}),
          },
          body,
          signal: watch.signal,
        });
      } catch (error) {
        throw failure(error, watch, outer);
      }
      if (response.ok) return response;
      const words = await errorWords(response);
      // Reasoning can only be read by the account that made it: another key goes on without it.
      if (reasoning && response.status === 400 && /encrypted|reasoning/i.test(words)) {
        watch.touch();
        continue;
      }
      throw makerErrorFor(this.name, response.status, words, retryAfter(response));
    }
  }

  async *stream(
    key: string,
    request: ChatRequest,
    options: StreamOptions,
  ): AsyncIterable<StreamChunk> {
    const watch = silenceWatch(options);
    try {
      const response = await this.#post(key, request, true, watch, options.signal);
      watch.touch();
      if (!response.body) throw new ProviderError("unavailable", "The provider sent no answer.");
      let ended = false;
      let wrote = false;
      // OpenAI numbers every item; action calls are numbered among themselves here.
      const calls = new Map<number, { index: number; started: boolean }>();
      for await (const { event, data } of readEvents(response.body, watch, options.signal)) {
        let message: ResponseEvent;
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        const at = message.output_index ?? 0;
        switch (message.type ?? event) {
          case "response.output_item.added":
            if (message.item?.type === "function_call") {
              const index = calls.size;
              calls.set(at, { index, started: false });
              yield {
                type: "tool_call",
                index,
                ...(message.item.call_id ? { id: message.item.call_id } : {}),
                ...(message.item.name ? { name: message.item.name } : {}),
              };
            } else if (message.item?.type === "message" && wrote) {
              // A second message in one answer starts its own paragraph.
              yield { type: "text", delta: "\n\n" };
            }
            break;
          case "response.output_text.delta":
          case "response.refusal.delta":
            if (message.delta) {
              wrote = true;
              yield { type: "text", delta: message.delta };
            }
            break;
          case "response.function_call_arguments.delta": {
            const call = calls.get(at);
            if (call && message.delta) {
              call.started = true;
              yield { type: "tool_call", index: call.index, argumentsDelta: message.delta };
            }
            break;
          }
          case "response.output_item.done": {
            const call = calls.get(at);
            if (message.item?.type === "reasoning" && message.item.encrypted_content) {
              yield { type: "reasoning", item: message.item };
            } else if (call && !call.started && message.item?.arguments) {
              yield {
                type: "tool_call",
                index: call.index,
                argumentsDelta: message.item.arguments,
              };
            }
            break;
          }
          case "response.completed":
            ended = true;
            yield { type: "finish", reason: calls.size > 0 ? "tool_calls" : "stop" };
            break;
          case "response.incomplete":
            ended = true;
            yield {
              type: "finish",
              reason:
                message.response?.incomplete_details?.reason === "content_filter"
                  ? "content_filter"
                  : "length",
            };
            break;
          case "response.failed": {
            const error = message.response?.error;
            throw makerErrorFor(this.name, statusOf(error?.code), errorText(error));
          }
          case "error":
            throw makerErrorFor(this.name, statusOf(message.code), errorText(message));
          default:
            break;
        }
      }
      if (!ended && !options.signal.aborted) {
        throw new ProviderError(
          "unavailable",
          `The connection to ${this.name} closed before the answer ended.`,
        );
      }
    } finally {
      watch.done();
    }
  }

  async complete(key: string, request: ChatRequest, options: StreamOptions): Promise<string> {
    const watch = silenceWatch(options);
    try {
      const response = await this.#post(key, request, false, watch, options.signal);
      try {
        const body = (await response.json()) as ResponseBody;
        if (body.error) {
          throw makerErrorFor(this.name, statusOf(body.error.code), errorText(body.error));
        }
        return (body.output ?? [])
          .filter((item) => item.type === "message")
          .flatMap((item) => item.content ?? [])
          .filter((part) => part.type === "output_text" && part.text)
          .map((part) => part.text)
          .join("");
      } catch (error) {
        throw failure(error, watch, options.signal);
      }
    } finally {
      watch.done();
    }
  }

  /** GPT models read images and PDFs, and no video. */
  async modelInputs(): Promise<ModelInputs> {
    return { images: true, pdfs: true, video: false };
  }
}

/** A message and its code, so words like "insufficient_quota" are still recognized. */
const errorText = (error: { code?: string | null; message?: string } | null | undefined) =>
  [error?.message, error?.code].filter(Boolean).join(" ");
