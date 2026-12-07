import { auth } from "@clerk/nextjs/server";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  readBoundedResponseJson,
  safeFetch,
} from "@/lib/primitives/http-safe";
import {
  apiErrorResponse,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

// In-memory cache with TTL
let pricingCache: { data: Record<string, unknown>; fetchedAt: number } | null =
  null;
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  const now = Date.now();

  if (pricingCache && now - pricingCache.fetchedAt < CACHE_TTL) {
    return Response.json(pricingCache.data);
  }

  try {
    const response = await safeFetch(LITELLM_PRICING_URL, {
      timeoutMs: OUTBOUND_FETCH_LIMITS.defaultTimeoutMs,
      maxRedirects: 0,
      allowHttp: false,
      allowLocalOllama: false,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to fetch pricing data: HTTP ${response.status}`);
    }

    const data = await readBoundedResponseJson<Record<string, unknown>>(
      response,
      OUTBOUND_FETCH_LIMITS.pricingMaxBytes
    );

    pricingCache = { data, fetchedAt: now };

    return Response.json(data);
  } catch (error) {
    if (pricingCache) {
      return Response.json(pricingCache.data);
    }

    return toApiErrorResponse(error, "Failed to fetch pricing data");
  }
}
