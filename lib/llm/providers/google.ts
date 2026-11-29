import type { LLMClient, ChatRequest, ChatResponse, StreamChunk, ProviderConfig } from "../types";
import { parseSSEStream } from "../streaming";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  readBoundedResponseJson,
  safeFetch,
} from "@/lib/primitives/http-safe";

interface GoogleGenerateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

export class GoogleProvider implements LLMClient {
  private apiKey: string;
  private baseUrl: string;

  constructor(config: ProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (
      config.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const systemInstruction = request.messages.find((m) => m.role === "system");
    const contents = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

    const encodedModel = encodeURIComponent(request.model);
    const response = await safeFetch(
      `${this.baseUrl}/models/${encodedModel}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction: systemInstruction
            ? { parts: [{ text: systemInstruction.content }] }
            : undefined,
          generationConfig: {
            temperature: request.temperature ?? 0.7,
            maxOutputTokens: request.maxTokens,
          },
        }),
        timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
        maxRedirects: 0,
        signal: request.signal,
      }
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Google API error (HTTP ${response.status})`);
    }

    const data = await readBoundedResponseJson<GoogleGenerateResponse>(
      response,
      undefined,
      { signal: request.signal }
    );
    const candidate = data.candidates?.[0];

    return {
      content: candidate?.content?.parts?.[0]?.text || "",
      model: request.model,
      inputTokens: data.usageMetadata?.promptTokenCount,
      outputTokens: data.usageMetadata?.candidatesTokenCount,
      finishReason: candidate?.finishReason,
    };
  }

  async *streamChat(request: ChatRequest): AsyncGenerator<StreamChunk> {
    const systemInstruction = request.messages.find((m) => m.role === "system");
    const contents = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

    const encodedModel = encodeURIComponent(request.model);
    const response = await safeFetch(
      `${this.baseUrl}/models/${encodedModel}:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction: systemInstruction
            ? { parts: [{ text: systemInstruction.content }] }
            : undefined,
          generationConfig: {
            temperature: request.temperature ?? 0.7,
            maxOutputTokens: request.maxTokens,
          },
        }),
        timeoutMs: OUTBOUND_FETCH_LIMITS.llmTimeoutMs,
        maxRedirects: 0,
        signal: request.signal,
      }
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Google API error (HTTP ${response.status})`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for await (const data of parseSSEStream(reader, request.signal)) {
      if (request.signal?.aborted) break;
      try {
        const parsed = JSON.parse(data);

        if (parsed.usageMetadata) {
          inputTokens = parsed.usageMetadata.promptTokenCount;
          outputTokens = parsed.usageMetadata.candidatesTokenCount;
        }

        const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          yield {
            type: "content" as const,
            content: text,
            done: false,
          };
        }

        if (parsed.candidates?.[0]?.finishReason) {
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
