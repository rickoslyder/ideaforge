"use client";

import { useCallback, useEffect, useRef } from "react";
import { useComparisonStore } from "@/stores/comparison-store";

interface ParallelChatOptions {
  onError?: (modelId: string, error: string) => void;
  onComplete?: (modelId: string) => void;
}

export function useParallelChat(options: ParallelChatOptions = {}) {
  const {
    selectedModels,
    beginStreamGeneration,
    invalidateGeneration,
    beginColumnStream,
    applyColumnChunk,
    finishColumnStream,
  } = useComparisonStore();
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const generationRef = useRef<number>(0);

  // Abort all active streams cleanly on unmount
  useEffect(() => {
    const controllers = abortControllersRef.current;
    return () => {
      generationRef.current += 1;
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, []);

  const startParallelStreams = useCallback(
    async (
      prompt: string,
      systemPrompt?: string,
      apiEndpoint: string = "/api/llm/chat"
    ) => {
      // Abort any existing streams before opening a fresh generation
      abortControllersRef.current.forEach((controller) => controller.abort());
      abortControllersRef.current.clear();

      // Advance monotonic generation counter to fence stale chunks
      const generation = beginStreamGeneration();
      generationRef.current = generation;

      const streamPromises = selectedModels.map(async (model) => {
        const controller = new AbortController();
        abortControllersRef.current.set(model.id, controller);

        if (!beginColumnStream(model.id, generation)) {
          return;
        }

        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

        try {
          const response = await fetch(apiEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: model.model,
              provider: model.provider,
              messages: [
                ...(systemPrompt
                  ? [{ role: "system", content: systemPrompt }]
                  : []),
                { role: "user", content: prompt },
              ],
              stream: true,
            }),
            signal: controller.signal,
          });

          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }

          reader = response.body?.getReader();
          if (!reader) {
            throw new Error("No response body");
          }

          const decoder = new TextDecoder();
          let buffer = "";
          let fullContent = "";

          while (true) {
            if (controller.signal.aborted || generationRef.current !== generation) {
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              const data = line.slice(6).trim();
              if (!data || data === "[DONE]") continue;

              let parsed: {
                content?: string;
                error?: string;
                inputTokens?: number;
                outputTokens?: number;
              };
              try {
                parsed = JSON.parse(data);
              } catch {
                // Skip malformed JSON frames only
                continue;
              }

              if (parsed.error) {
                throw new Error(parsed.error);
              }

              if (parsed.content) {
                fullContent += parsed.content;
                applyColumnChunk(model.id, generation, { content: fullContent });
              }
              if (parsed.inputTokens !== undefined || parsed.outputTokens !== undefined) {
                applyColumnChunk(model.id, generation, {
                  inputTokens: parsed.inputTokens,
                  outputTokens: parsed.outputTokens,
                });
              }
            }
          }

          if (controller.signal.aborted || generationRef.current !== generation) {
            finishColumnStream(model.id, generation, "aborted");
            return;
          }

          finishColumnStream(model.id, generation, "completed");
          options.onComplete?.(model.id);
        } catch (error) {
          if (
            (error instanceof Error && error.name === "AbortError") ||
            controller.signal.aborted ||
            generationRef.current !== generation
          ) {
            finishColumnStream(model.id, generation, "aborted");
            return;
          }

          const errorMessage =
            error instanceof Error ? error.message : "Unknown error";
          finishColumnStream(model.id, generation, "failed", errorMessage);
          options.onError?.(model.id, errorMessage);
        } finally {
          if (reader) {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
          if (abortControllersRef.current.get(model.id) === controller) {
            abortControllersRef.current.delete(model.id);
          }
        }
      });

      await Promise.allSettled(streamPromises);
    },
    [
      selectedModels,
      beginStreamGeneration,
      beginColumnStream,
      applyColumnChunk,
      finishColumnStream,
      options,
    ]
  );

  const stopAllStreams = useCallback(() => {
    abortControllersRef.current.forEach((controller) => controller.abort());
    abortControllersRef.current.clear();
    generationRef.current = invalidateGeneration();
  }, [invalidateGeneration]);

  const stopStream = useCallback(
    (modelId: string) => {
      const controller = abortControllersRef.current.get(modelId);
      if (controller) {
        controller.abort();
        abortControllersRef.current.delete(modelId);
        finishColumnStream(modelId, generationRef.current, "aborted");
      }
    },
    [finishColumnStream]
  );

  return {
    startParallelStreams,
    stopAllStreams,
    stopStream,
  };
}
