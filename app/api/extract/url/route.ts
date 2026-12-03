import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { extractUrlContent } from "@/lib/extraction/url";
import { chunkContent } from "@/lib/extraction/chunker";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";
import { validateOutboundUrlSyntax } from "@/lib/primitives/url-safety";

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const body = await readBoundedJson<{ url?: unknown }>(
      request,
      API_BODY_LIMITS.defaultJsonBytes
    );
    const url = body.url;

    if (!url || typeof url !== "string") {
      return apiErrorResponse("bad_request", "URL is required");
    }

    const syntaxCheck = validateOutboundUrlSyntax(url, {
      allowHttp: false,
      allowLocalOllama: false,
    });
    if (!syntaxCheck.ok) {
      return apiErrorResponse("bad_request", syntaxCheck.reason);
    }

    const result = await extractUrlContent(url, {
      signal: request.signal,
    });

    if (!result.success) {
      return apiErrorResponse(
        result.blocked ? "bad_request" : "unprocessable_entity",
        result.error || "Failed to extract content"
      );
    }

    const chunks = result.content ? chunkContent(result.content) : [];

    return NextResponse.json({
      success: true,
      content: result.content,
      title: result.title,
      source: result.source,
      chunks: chunks.length > 1 ? chunks : undefined,
      characterCount: result.content?.length || 0,
    });
  } catch (error) {
    return toApiErrorResponse(error, "Internal server error");
  }
}
