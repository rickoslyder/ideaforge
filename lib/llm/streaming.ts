import type { StreamChunk } from "./types";
import { redactSecrets } from "@/lib/primitives/url-safety";

// Server-Sent Events (SSE) parser for streaming responses
// Used internally by providers to parse raw SSE data
export function parseSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<string, void, unknown> {
  const decoder = new TextDecoder();

  return (async function* () {
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data: ")) {
            const data = trimmed.slice(6);
            if (data && data !== "[DONE]") {
              yield data;
            }
          }
        }
      }

      // Process remaining buffer
      if (buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith("data: ")) {
          const data = trimmed.slice(6);
          if (data && data !== "[DONE]") {
            yield data;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  })();
}

// Higher-level function that parses SSE stream into StreamChunks
export function parseSSEStreamChunks(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<StreamChunk, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  return (async function* () {
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data: ")) {
            const data = trimmed.slice(6);
            if (data && data !== "[DONE]") {
              try {
                yield JSON.parse(data) as StreamChunk;
              } catch {
                yield { type: "content", content: data };
              }
            }
          }
        }
      }

      // Process remaining buffer
      if (buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith("data: ")) {
          const data = trimmed.slice(6);
          if (data && data !== "[DONE]") {
            try {
              yield JSON.parse(data) as StreamChunk;
            } catch {
              yield { type: "content", content: data };
            }
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  })();
}

// Create a ReadableStream from an async generator with cancel + abort cleanup
export function streamToReadable(
  generator: AsyncGenerator<StreamChunk>,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;

  const closeGenerator = async () => {
    if (closed) return;
    closed = true;
    try {
      await generator.return?.(undefined);
    } catch {
      // Ignore generator close errors
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed || signal?.aborted) {
        await closeGenerator();
        try {
          controller.close();
        } catch {
          // Stream may already be closed
        }
        return;
      }

      try {
        const { value, done } = await generator.next();
        if (done || closed) {
          closed = true;
          controller.close();
        } else {
          const data = JSON.stringify(value);
          controller.enqueue(encoder.encode(`data: ${data}\n\n`));
        }
      } catch (error) {
        await closeGenerator();
        if (signal?.aborted) {
          try {
            controller.close();
          } catch {
            // Ignore
          }
          return;
        }
        const safeMessage =
          error instanceof Error
            ? redactSecrets(error.message)
            : "Stream generation failed";
        const errorChunk = JSON.stringify({
          type: "error",
          error: safeMessage,
        });
        controller.enqueue(encoder.encode(`data: ${errorChunk}\n\n`));
        controller.close();
      }
    },
    async cancel() {
      await closeGenerator();
    },
  });
}

// Parse a ReadableStream into StreamChunks (client-side)
export async function* parseStreamResponse(
  response: Response
): AsyncGenerator<StreamChunk> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No response body");

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data: ")) {
          const data = trimmed.slice(6);
          if (data && data !== "[DONE]") {
            try {
              yield JSON.parse(data) as StreamChunk;
            } catch {
              // Skip invalid JSON
            }
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// Utility to accumulate stream chunks into a single response
export async function accumulateStream(
  generator: AsyncGenerator<StreamChunk>
): Promise<{ content: string; inputTokens?: number; outputTokens?: number }> {
  let content = "";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  for await (const chunk of generator) {
    if (chunk.type === "content") {
      content += chunk.content;
      if (chunk.inputTokens !== undefined) inputTokens = chunk.inputTokens;
      if (chunk.outputTokens !== undefined) outputTokens = chunk.outputTokens;
    } else if (chunk.type === "done") {
      if (chunk.inputTokens !== undefined) inputTokens = chunk.inputTokens;
      if (chunk.outputTokens !== undefined) outputTokens = chunk.outputTokens;
    }
    // Skip error chunks in accumulation
  }

  return { content, inputTokens, outputTokens };
}
