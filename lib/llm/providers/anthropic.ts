import type { LLMClient, ChatRequest, ChatResponse, StreamChunk, ProviderConfig } from "../types";
import { parseSSEStream } from "../streaming";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  readBoundedResponseJson,
  safeFetch,
} from "@/lib/primitives/http-safe";

interface AnthropicMessageResponse {
  model: string;
  content?: Array<{ text?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
  stop_reason?: string;
}

export class AnthropicProvider implements LLMClient {
  private apiKey: string;
  private baseUrl: string;

  constructor(config: ProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const systemMessage = request.messages.find((m) => m.role === "system");
    const conversationMessages = request.messages.filter((m) => m.role !== "system");

    const response = await safeFetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: request.model,
        system: systemMessage?.content,
        messages: conversationMessages.map((m) => ({
          role: m.role,
          content: m.content,
        })),
        max_tokens: request.maxTokens || 4096,
        temperature: request.temperature ?? 0.7,
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Anthropic API error (HTTP ${response.status})`);
    }

    const data = await readBoundedResponseJson<AnthropicMessageResponse>(
      response,
      undefined,
      { signal: request.signal }
    );

    return {
      content: data.content?.[0]?.text || "",
      model: data.model,
      inputTokens: data.usage?.input_tokens,
      outputTokens: data.usage?.output_tokens,
      finishReason: data.stop_reason,
    };
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamChunk> {
    const systemMessage = request.messages.find((m) => m.role === "system");
    const conversationMessages = request.messages.filter((m) => m.role !== "system");

    const response = await safeFetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: request.model,
        system: systemMessage?.content,
        messages: conversationMessages.map((m) => ({
          role: m.role,
          content: m.content,
        })),
        max_tokens: request.maxTokens || 4096,
        temperature: request.temperature ?? 0.7,
        stream: true,
      }),
      timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
      maxRedirects: 0,
      signal: request.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Anthropic API error (HTTP ${response.status})`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for await (const data of parseSSEStream(reader, request.signal)) {
      if (request.signal?.aborted) break;
      try {
        const parsed = JSON.parse(data);

        if (parsed.type === "message_start" && parsed.message?.usage) {
          inputTokens = parsed.message.usage.input_tokens;
        }

        if (parsed.type === "content_block_delta" && parsed.delta?.text) {
          yield {
            type: "content" as const,
            content: parsed.delta.text,
            done: false,
          };
        }

        if (parsed.type === "message_delta" && parsed.usage) {
          outputTokens = parsed.usage.output_tokens;
        }

        if (parsed.type === "message_stop") {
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
