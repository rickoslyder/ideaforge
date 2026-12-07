import type { LLMClient, ChatRequest, ChatResponse, StreamChunk, ProviderConfig } from "../types";
import { parseSSEStream } from "../streaming";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  readBoundedResponseJson,
  safeFetch,
} from "@/lib/primitives/http-safe";

interface CustomChatCompletionResponse {
  model: string;
  choices: Array<{
    message?: { content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

// Custom provider for LiteLLM-compatible HTTPS endpoints (OpenAI API format)
// Enforces SSRF protection via Layer-0 safeFetch (no private/loopback/metadata IPs).
export class CustomProvider implements LLMClient {
  private apiKey: string;
  private baseUrl: string;

  constructor(config: ProviderConfig) {
    this.apiKey = config.apiKey;
    if (!config.baseUrl) {
      throw new Error("Custom provider requires a baseUrl");
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const response = await safeFetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        temperature: request.temperature ?? 0.7,
        max_tokens: request.maxTokens,
        stream: false,
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      allowHttp: false,
      allowLocalOllama: false,
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Custom API error (HTTP ${response.status})`);
    }

    const data = await readBoundedResponseJson<CustomChatCompletionResponse>(
      response,
      undefined,
      { signal: request.signal }
    );
    const choice = data.choices?.[0];

    return {
      content: choice?.message?.content || "",
      model: data.model,
      inputTokens: data.usage?.prompt_tokens,
      outputTokens: data.usage?.completion_tokens,
      finishReason: choice?.finish_reason,
    };
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamChunk> {
    const response = await safeFetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        temperature: request.temperature ?? 0.7,
        max_tokens: request.maxTokens,
        stream: true,
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      allowHttp: false,
      allowLocalOllama: false,
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Custom API error (HTTP ${response.status})`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for await (const data of parseSSEStream(reader, request.signal)) {
      if (request.signal?.aborted) break;
      try {
        const parsed = JSON.parse(data);

        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens;
          outputTokens = parsed.usage.completion_tokens;
        }

        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) {
          yield {
            type: "content" as const,
            content: delta.content,
            done: false,
          };
        }

        if (parsed.choices?.[0]?.finish_reason) {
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
}
