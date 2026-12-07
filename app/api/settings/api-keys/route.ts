import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getApiKeys, createApiKey } from "@/lib/db/queries/api-keys";
import { encryptApiKey } from "@/lib/crypto/api-keys";
import type { Provider } from "@/lib/llm/types";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";
import { validateOutboundUrlSyntax } from "@/lib/primitives/url-safety";
import { isLocalOllamaAllowed } from "@/lib/primitives/http-safe";

const VALID_PROVIDERS = new Set<Provider>([
  "openai",
  "anthropic",
  "google",
  "ollama",
  "custom",
]);

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const keys = await getApiKeys(userId);
    const apiKeys = keys.map((k) => ({
      id: k.id,
      provider: k.provider,
      name: k.name,
      isDefault: k.is_default,
      createdAt: k.created_at,
      hasKey: !!k.encrypted_key,
    }));

    return Response.json({ apiKeys });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to fetch API keys");
  }
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const body = await readBoundedJson<{
      provider?: unknown;
      key?: unknown;
      name?: unknown;
      endpointUrl?: unknown;
      isDefault?: unknown;
    }>(req, API_BODY_LIMITS.defaultJsonBytes);

    const { provider, key, name, endpointUrl, isDefault } = body;

    if (
      typeof provider !== "string" ||
      !VALID_PROVIDERS.has(provider as Provider)
    ) {
      return apiErrorResponse("bad_request", "Invalid LLM provider");
    }

    if (typeof key !== "string" || key.trim().length === 0 || key.length > 4096) {
      return apiErrorResponse("bad_request", "Provider and key are required");
    }

    let safeEndpointUrl: string | null = null;
    if (endpointUrl !== undefined && endpointUrl !== null && endpointUrl !== "") {
      if (typeof endpointUrl !== "string") {
        return apiErrorResponse("bad_request", "Invalid endpointUrl");
      }
      const urlCheck = validateOutboundUrlSyntax(endpointUrl, {
        allowHttp: false,
        allowLocalOllama: provider === "ollama" && isLocalOllamaAllowed(),
      });
      if (!urlCheck.ok) {
        return apiErrorResponse(
          "bad_request",
          `Invalid endpointUrl: ${urlCheck.reason}`
        );
      }
      safeEndpointUrl = urlCheck.url.toString().replace(/\/+$/, "");
    }

    const safeName =
      typeof name === "string" && name.trim().length > 0
        ? name.trim().slice(0, 100)
        : null;

    const encryptedKey = await encryptApiKey(key, userId);

    await createApiKey({
      clerk_user_id: userId,
      provider: provider as Provider,
      name: safeName,
      encrypted_key: encryptedKey,
      endpoint_url: safeEndpointUrl,
      is_default: typeof isDefault === "boolean" ? isDefault : true,
    });

    return new Response("OK", { status: 200 });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to create API key");
  }
}
