import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { createLLMClient, getProviderFromModel } from "@/lib/llm/client";
import { streamToReadable } from "@/lib/llm/streaming";
import { decryptApiKey } from "@/lib/crypto/api-keys";
import { getApiKey, getApiKeys } from "@/lib/db/queries/api-keys";
import type { Provider, Message } from "@/lib/llm/types";
import { DEFAULT_MODELS } from "@/lib/llm/types";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

// Ensure this runs on Node.js runtime (not Edge) for Clerk compatibility
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_ROLES = new Set(["user", "assistant", "system"]);
const VALID_PROVIDERS = new Set<Provider>([
  "openai",
  "anthropic",
  "google",
  "ollama",
  "custom",
]);
const MAX_MESSAGES = 200;

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  return Response.json({
    status: "ok",
    endpoint: "/api/llm/chat",
    methods: ["GET", "POST"],
    timestamp: new Date().toISOString(),
  });
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const body = await readBoundedJson<{
      provider?: unknown;
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
      temperature?: unknown;
      maxTokens?: unknown;
    }>(req, API_BODY_LIMITS.llmChatJsonBytes);

    const {
      provider: providedProvider,
      messages: rawMessages,
      stream = true,
      temperature,
      maxTokens,
    } = body;
    let model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;

    if (
      !Array.isArray(rawMessages) ||
      rawMessages.length === 0 ||
      rawMessages.length > MAX_MESSAGES
    ) {
      return apiErrorResponse(
        "bad_request",
        "Invalid request: messages must be a non-empty array"
      );
    }

    const messages: Message[] = [];
    for (const item of rawMessages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return apiErrorResponse("bad_request", "Invalid message object");
      }
      const m = item as { role?: unknown; content?: unknown };
      if (
        typeof m.role !== "string" ||
        !VALID_ROLES.has(m.role) ||
        typeof m.content !== "string"
      ) {
        return apiErrorResponse(
          "bad_request",
          "Each message requires valid role and string content"
        );
      }
      messages.push({
        role: m.role as Message["role"],
        content: m.content,
      });
    }

    if (
      providedProvider !== undefined &&
      (typeof providedProvider !== "string" ||
        !VALID_PROVIDERS.has(providedProvider as Provider))
    ) {
      return apiErrorResponse("bad_request", "Invalid LLM provider");
    }

    let provider: Provider;
    let apiKeyRecord;

    if (model) {
      provider = (providedProvider as Provider | undefined) || getProviderFromModel(model);
      apiKeyRecord = await getApiKey(userId, provider);
    } else {
      const allKeys = await getApiKeys(userId);
      if (allKeys.length === 0) {
        return apiErrorResponse(
          "bad_request",
          "No API keys configured. Please add an API key in Settings."
        );
      }
      apiKeyRecord = allKeys.find((k) => k.is_default) || allKeys[0];
      provider = apiKeyRecord.provider as Provider;
      model = DEFAULT_MODELS[provider];
    }

    if (!apiKeyRecord) {
      return apiErrorResponse(
        "bad_request",
        `No API key configured for provider: ${provider}`
      );
    }

    const decryptedKey = await decryptApiKey(apiKeyRecord.encrypted_key, userId);
    const baseUrl = apiKeyRecord.endpoint_url || undefined;

    const client = createLLMClient(provider, {
      apiKey: decryptedKey,
      baseUrl,
    });

    const request = {
      model,
      messages,
      temperature:
        typeof temperature === "number" && Number.isFinite(temperature)
          ? temperature
          : undefined,
      maxTokens:
        typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
          ? Math.floor(maxTokens)
          : undefined,
      stream: Boolean(stream),
      signal: req.signal,
    };

    if (request.stream) {
      const generator = client.streamChat(request);
      const readable = streamToReadable(generator, req.signal);

      return new Response(readable, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    const response = await client.chat(request);
    return Response.json(response);
  } catch (error) {
    return toApiErrorResponse(error, "LLM request failed");
  }
}
