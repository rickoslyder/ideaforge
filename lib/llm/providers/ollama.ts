import type { LLMClient, ChatRequest, ChatResponse, StreamChunk, ProviderConfig } from "../types";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  isLocalOllamaAllowed,
  readBoundedResponseJson,
  safeFetch,
} from "@/lib/primitives/http-safe";

interface OllamaChatResponse {
  model: string;
  message?: { content?: string };
  prompt_eval_count?: number;
  eval_count?: number;
  done_reason?: string;
}

export class OllamaProvider implements LLMClient {
  private baseUrl: string;

  constructor(config: ProviderConfig) {
    this.baseUrl = (config.baseUrl || "http://localhost:11434").replace(/\/+$/, "");
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await safeFetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: false,
        options: {
          temperature: request.temperature ?? 0.7,
          num_predict: request.maxTokens,
        },
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      allowHttp: false,
      allowLocalOllama: isLocalOllamaAllowed(),
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Ollama API error (HTTP ${response.status})`);
    }

    const data = await readBoundedResponseJson<OllamaChatResponse>(response);

    return {
      content: data.message?.content || "",
      model: data.model,
      inputTokens: data.prompt_eval_count,
      outputTokens: data.eval_count,
      finishReason: data.done_reason,
    };
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamChunk> {
    const response = await safeFetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: true,
        options: {
          temperature: request.temperature ?? 0.7,
          num_predict: request.maxTokens,
        },
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      allowHttp: false,
      allowLocalOllama: isLocalOllamaAllowed(),
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Ollama API error (HTTP ${response.status})`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    const decoder = new TextDecoder();
    let buffer = "";
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      while (true) {
        if (request.signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim()) continue;

          try {
            const parsed = JSON.parse(line);

            if (parsed.message?.content) {
              yield {
                type: "content" as const,
                content: parsed.message.content,
                done: false,
              };
            }

            if (parsed.done) {
              inputTokens = parsed.prompt_eval_count;
              outputTokens = parsed.eval_count;

              yield {
                type: "done" as const,
                inputTokens,
                outputTokens,
              };
            }
          } catch {
            // Skip invalid JSON
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
