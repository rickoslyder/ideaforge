import type { StreamChunk } from "./types";
import { redactSecrets } from "@/lib/primitives/url-safety";

const ABORTED_SENTINEL = Symbol("aborted");

// Server-Sent Events (SSE) parser for streaming responses
// Used internally by providers to parse raw SSE data with immediate abort cancellation.
export function parseSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<string, void, unknown> {
  const decoder = new TextDecoder();

  return (async function* () {
    let buffer = "";
    let wakeOnAbort: (() => void) | null = null;
    let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;

    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
      const wake = wakeOnAbort;
      wakeOnAbort = null;
      wake?.();
    };

    if (signal) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore
        }
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      while (true) {
        if (signal?.aborted) break;

        pendingRead = reader.read();
        const result = signal
          ? await Promise.race([
              pendingRead,
              new Promise<typeof ABORTED_SENTINEL>((resolve) => {
                wakeOnAbort = () => resolve(ABORTED_SENTINEL);
              }),
            ])
          : await pendingRead;
        wakeOnAbort = null;

        if (result === ABORTED_SENTINEL) {
          void pendingRead.catch(() => undefined);
          pendingRead = null;
          break;
        }
        pendingRead = null;

        const { done, value } = result;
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

      // Process remaining buffer only when not aborted
      if (!signal?.aborted && buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith("data: ")) {
          const data = trimmed.slice(6);
          if (data && data !== "[DONE]") {
            yield data;
          }
        }
      }
    } finally {
      wakeOnAbort = null;
      void pendingRead?.catch(() => undefined);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  })();
}

// Higher-level function that parses SSE stream into StreamChunks with optional AbortSignal
export function parseSSEStreamChunks(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<StreamChunk, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  return (async function* () {
    let buffer = "";
    let rejectOnAbort: ((err: Error) => void) | null = null;
    let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;

    const makeAbortErr = () => new DOMException("Aborted", "AbortError");

    const onAbort = () => {
      const err = makeAbortErr();
      // Reject racing promise BEFORE cancelling reader so Promise.race never resolves { done: true }
      const reject = rejectOnAbort;
      rejectOnAbort = null;
      reject?.(err);
      void reader.cancel(err).catch(() => undefined);
    };

    if (signal) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore
        }
        throw makeAbortErr();
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      while (true) {
        if (signal?.aborted) {
          throw makeAbortErr();
        }

        pendingRead = reader.read();
        const { done, value } = signal
          ? await Promise.race([
              pendingRead,
              new Promise<never>((_, reject) => {
                rejectOnAbort = reject;
              }),
            ])
          : await pendingRead;
        rejectOnAbort = null;
        pendingRead = null;

        if (signal?.aborted) {
          throw makeAbortErr();
        }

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
      if (!signal?.aborted && buffer.trim()) {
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
      rejectOnAbort = null;
      void pendingRead?.catch(() => undefined);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  })();
}

// Create a ReadableStream from an async generator with immediate `{ once: true }` abort & cancel cleanup
export function streamToReadable(
  generator: AsyncGenerator<StreamChunk>,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  let generatorReturnStarted = false;
  let inFlightNext = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let wakePullOnAbort: (() => void) | null = null;

  const detachAbortListener = () => {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const safeClose = () => {
    if (!streamController) return;
    try {
      streamController.close();
    } catch {
      // Stream may already be closed or errored
    }
  };

  const safeEnqueue = (chunk: Uint8Array) => {
    if (closed || !streamController) return;
    try {
      streamController.enqueue(chunk);
    } catch {
      // Stream may already be closed or cancelled
    }
  };

  const startGeneratorReturn = (): Promise<void> => {
    if (generatorReturnStarted) return Promise.resolve();
    generatorReturnStarted = true;
    return Promise.resolve()
      .then(() => generator.return?.(undefined))
      .then(
        () => undefined,
        () => undefined
      );
  };

  const onAbort = () => {
    if (closed) return;
    closed = true;
    detachAbortListener();
    const wake = wakePullOnAbort;
    wakePullOnAbort = null;
    wake?.();
    void startGeneratorReturn();
    safeClose();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    },
    async pull(controller) {
      streamController = controller;
      if (closed || signal?.aborted) {
        closed = true;
        detachAbortListener();
        const closePromise = startGeneratorReturn();
        if (!inFlightNext) {
          await closePromise;
        }
        safeClose();
        return;
      }

      let nextPromise: Promise<IteratorResult<StreamChunk>> | null = null;
      try {
        inFlightNext = true;
        nextPromise = generator.next();
        const abortRace = new Promise<typeof ABORTED_SENTINEL>((resolve) => {
          wakePullOnAbort = () => resolve(ABORTED_SENTINEL);
        });

        const outcome = await Promise.race([nextPromise, abortRace]);
        wakePullOnAbort = null;

        if (outcome === ABORTED_SENTINEL || closed || signal?.aborted) {
          void nextPromise.catch(() => undefined);
          closed = true;
          detachAbortListener();
          void startGeneratorReturn();
          safeClose();
          return;
        }

        inFlightNext = false;
        const { value, done } = outcome;
        if (done || closed) {
          closed = true;
          detachAbortListener();
          safeClose();
        } else {
          const data = JSON.stringify(value);
          safeEnqueue(encoder.encode(`data: ${data}\n\n`));
        }
      } catch (error) {
        inFlightNext = false;
        wakePullOnAbort = null;
        void nextPromise?.catch(() => undefined);
        detachAbortListener();
        const alreadyClosedOrAborted = closed || Boolean(signal?.aborted);
        closed = true;
        void startGeneratorReturn();
        if (alreadyClosedOrAborted) {
          safeClose();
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
        try {
          controller.enqueue(encoder.encode(`data: ${errorChunk}\n\n`));
        } catch {
          // Stream may already be closed
        }
        safeClose();
      }
    },
    async cancel() {
      const wasInFlight = inFlightNext;
      closed = true;
      detachAbortListener();
      const wake = wakePullOnAbort;
      wakePullOnAbort = null;
      wake?.();
      const closePromise = startGeneratorReturn();
      if (!wasInFlight) {
        await closePromise;
      }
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
