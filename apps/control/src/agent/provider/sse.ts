import { failure } from "./openrouter.ts";

/** Server-sent events from a response body: one { event, data } per blank-line separated block. */
export async function* readEvents(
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
    // A line end split between two chunks is still one line end.
    buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, "\n");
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
