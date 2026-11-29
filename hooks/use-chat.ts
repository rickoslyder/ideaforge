"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { nanoid } from "nanoid";
import type { Message, StreamingMessage, ChatState } from "@/types/message";
import type { Provider } from "@/lib/llm/types";
import { parseSSEStreamChunks } from "@/lib/llm/streaming";
import { useLocalMessages, createLocalMessage } from "@/lib/local-db/hooks";
import type { LocalMessage } from "@/lib/local-db/schema";
import { isStreamGenerationCurrent } from "@/lib/state/workflow-stream-machine";

interface UseChatOptions {
  projectId: string;
  phase: "request" | "spec" | "plan";
  model?: string;
  provider?: Provider;
  systemPrompt?: string;
  maxTokens?: number;
  onMessage?: (message: Message) => void | Promise<void>;
  onError?: (error: Error) => void;
}

interface UseChatReturn extends ChatState {
  sendMessage: (content: string) => Promise<void>;
  stop: () => void;
  clearMessages: () => void;
  setMessages: (messages: Message[]) => void;
}

function toMessage(local: LocalMessage): Message {
  return {
    id: local.localId,
    projectId: local.projectLocalId,
    phase: local.phase,
    role: local.role,
    content: local.content,
    createdAt: local.createdAt.toISOString(),
    metadata: local.model
      ? {
          model: local.model,
          provider: local.provider,
          inputTokens: local.inputTokens,
          outputTokens: local.outputTokens,
          totalTokens:
            local.inputTokens && local.outputTokens
              ? local.inputTokens + local.outputTokens
              : undefined,
        }
      : undefined,
  };
}

export function useChat({
  projectId,
  phase,
  model,
  provider,
  systemPrompt,
  maxTokens,
  onMessage,
  onError,
}: UseChatOptions): UseChatReturn {
  const localMessages = useLocalMessages(projectId, phase);

  const [messages, setMessages] = useState<Message[]>([]);
  const [streamingMessage, setStreamingMessage] =
    useState<StreamingMessage | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const streamGenerationRef = useRef<number>(0);
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;

  // Abort in-flight stream on unmount and fence any late chunks
  useEffect(() => {
    return () => {
      streamGenerationRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  // Initialize messages from local storage
  useEffect(() => {
    if (localMessages.length > 0 && !initialized) {
      setMessages(localMessages.map(toMessage));
      setInitialized(true);
    } else if (localMessages.length === 0 && !initialized) {
      setInitialized(true);
    }
  }, [localMessages, initialized]);

  const stop = useCallback(() => {
    streamGenerationRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsLoading(false);
    setStreamingMessage(null);
  }, []);

  const sendMessage = useCallback(
    async (content: string) => {
      const trimmed = content.trim();
      if (!trimmed) return;

      // Abort any prior in-flight request and advance monotonic stream generation
      abortControllerRef.current?.abort();
      const generation = streamGenerationRef.current + 1;
      streamGenerationRef.current = generation;

      const controller = new AbortController();
      abortControllerRef.current = controller;

      setError(null);
      setIsLoading(true);

      const priorMessages = messagesRef.current;

      const userMessage: Message = {
        id: nanoid(),
        projectId,
        phase,
        role: "user",
        content: trimmed,
        createdAt: new Date().toISOString(),
      };

      setMessages((prev) => [...prev, userMessage]);

      try {
        await createLocalMessage(projectId, {
          phase,
          role: "user",
          content: trimmed,
        });
      } catch (err) {
        console.error("Failed to persist user message:", err);
      }

      const streamingId = nanoid();
      if (isStreamGenerationCurrent(streamGenerationRef.current, generation)) {
        setStreamingMessage({
          id: streamingId,
          role: "assistant",
          content: "",
          isStreaming: true,
        });
      }

      let fullContent = "";

      try {
        const apiMessages = [
          ...(systemPrompt
            ? [{ role: "system" as const, content: systemPrompt }]
            : []),
          ...priorMessages.map((m) => ({ role: m.role, content: m.content })),
          { role: "user" as const, content: trimmed },
        ];

        const response = await fetch("/api/llm/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: apiMessages,
            model,
            provider,
            stream: true,
            maxTokens,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(errorText || `HTTP ${response.status}`);
        }

        if (!response.body) {
          throw new Error("No response body");
        }

        const startTime = Date.now();

        for await (const chunk of parseSSEStreamChunks(response.body)) {
          if (
            controller.signal.aborted ||
            !isStreamGenerationCurrent(streamGenerationRef.current, generation)
          ) {
            break;
          }

          if (chunk.type === "content") {
            fullContent += chunk.content;
            setStreamingMessage({
              id: streamingId,
              role: "assistant",
              content: fullContent,
              isStreaming: true,
            });
          } else if (chunk.type === "error") {
            throw new Error(chunk.error);
          }
        }

        if (!isStreamGenerationCurrent(streamGenerationRef.current, generation)) {
          return;
        }

        const assistantMessage: Message = {
          id: streamingId,
          projectId,
          phase,
          role: "assistant",
          content: fullContent,
          createdAt: new Date().toISOString(),
          metadata: {
            model,
            provider,
            latencyMs: Date.now() - startTime,
          },
        };

        setMessages((prev) => [...prev, assistantMessage]);
        setStreamingMessage(null);

        try {
          await createLocalMessage(projectId, {
            phase,
            role: "assistant",
            content: fullContent,
            model,
            provider,
          });
        } catch (err) {
          console.error("Failed to persist assistant message:", err);
        }

        await onMessage?.(assistantMessage);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          // Request cancelled: finalize partial message using accumulated fullContent (never stale closure)
          if (fullContent) {
            const partialMessage: Message = {
              id: streamingId,
              projectId,
              phase,
              role: "assistant",
              content: fullContent,
              createdAt: new Date().toISOString(),
              metadata: { model, provider },
            };
            setMessages((prev) => [...prev, partialMessage]);
          }
        } else if (isStreamGenerationCurrent(streamGenerationRef.current, generation)) {
          const errorMessage =
            err instanceof Error ? err.message : "An error occurred";
          setError(errorMessage);
          onError?.(err instanceof Error ? err : new Error(errorMessage));
        }

        if (isStreamGenerationCurrent(streamGenerationRef.current, generation)) {
          setStreamingMessage(null);
        }
      } finally {
        if (isStreamGenerationCurrent(streamGenerationRef.current, generation)) {
          setIsLoading(false);
        }
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [
      projectId,
      phase,
      model,
      provider,
      systemPrompt,
      maxTokens,
      onMessage,
      onError,
    ]
  );

  const clearMessages = useCallback(() => {
    streamGenerationRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setMessages([]);
    setStreamingMessage(null);
    setIsLoading(false);
    setError(null);
  }, []);

  return {
    messages,
    streamingMessage,
    isLoading,
    error,
    sendMessage,
    stop,
    clearMessages,
    setMessages,
  };
}
