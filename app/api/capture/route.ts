import { NextRequest, NextResponse } from "next/server";
import { extractTokenFromHeader } from "@/lib/auth/api-token";
import { validateToken } from "@/lib/db/queries/api-tokens";
import { createCapture, createCaptureAsProject } from "@/lib/db/queries/captures";
import type { CaptureSourceType } from "@/lib/db/types";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";
import { sanitizeSafeHref } from "@/lib/primitives/url-safety";

const ALLOWED_SOURCE_TYPES = new Set<CaptureSourceType>([
  "api",
  "extension",
  "pwa",
  "share",
]);

// CORS headers for browser extension
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders,
  });
}

export async function POST(req: NextRequest) {
  const token = extractTokenFromHeader(req.headers.get("authorization"));
  if (!token) {
    return apiErrorResponse(
      "unauthorized",
      "Missing or invalid authorization token",
      corsHeaders
    );
  }

  const validation = await validateToken(token);
  if (!validation.valid) {
    return apiErrorResponse("unauthorized", validation.error, corsHeaders);
  }

  if (!validation.scopes.includes("capture:write")) {
    return apiErrorResponse(
      "forbidden",
      "Token does not have capture:write scope",
      corsHeaders
    );
  }

  try {
    const body = await readBoundedJson<{
      title?: unknown;
      idea?: unknown;
      source_url?: unknown;
      source_title?: unknown;
      selected_text?: unknown;
      tags?: unknown;
      metadata?: unknown;
      create_project?: unknown;
    }>(req, API_BODY_LIMITS.defaultJsonBytes);

    const {
      title,
      idea,
      source_url,
      source_title,
      selected_text,
      tags,
      metadata,
      create_project,
    } = body;

    if (!title || typeof title !== "string" || title.trim().length === 0) {
      return apiErrorResponse("bad_request", "Title is required", corsHeaders);
    }

    if (title.length > 200) {
      return apiErrorResponse(
        "bad_request",
        "Title must be 200 characters or less",
        corsHeaders
      );
    }

    if (idea !== undefined && (typeof idea !== "string" || idea.length > 10000)) {
      return apiErrorResponse(
        "bad_request",
        "Idea must be a string of 10,000 characters or less",
        corsHeaders
      );
    }

    let safeSourceUrl: string | undefined;
    if (source_url !== undefined && source_url !== null && source_url !== "") {
      if (typeof source_url !== "string" || source_url.length > 2000) {
        return apiErrorResponse(
          "bad_request",
          "Source URL must be a string of 2,000 characters or less",
          corsHeaders
        );
      }
      const sanitized = sanitizeSafeHref(source_url);
      if (!sanitized || (!sanitized.startsWith("https://") && !sanitized.startsWith("http://"))) {
        return apiErrorResponse(
          "bad_request",
          "Source URL must be a valid http(s) URL",
          corsHeaders
        );
      }
      safeSourceUrl = sanitized;
    }

    if (
      source_title !== undefined &&
      (typeof source_title !== "string" || source_title.length > 500)
    ) {
      return apiErrorResponse(
        "bad_request",
        "Source title must be a string of 500 characters or less",
        corsHeaders
      );
    }

    if (
      selected_text !== undefined &&
      (typeof selected_text !== "string" || selected_text.length > 10000)
    ) {
      return apiErrorResponse(
        "bad_request",
        "Selected text must be a string of 10,000 characters or less",
        corsHeaders
      );
    }

    let safeTags: string[] | undefined;
    if (tags !== undefined) {
      if (
        !Array.isArray(tags) ||
        tags.length > 10 ||
        !tags.every((t) => typeof t === "string" && t.length <= 64)
      ) {
        return apiErrorResponse(
          "bad_request",
          "Maximum 10 string tags (<= 64 chars each) allowed",
          corsHeaders
        );
      }
      safeTags = tags;
    }

    const safeMetadata =
      metadata && typeof metadata === "object" && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : undefined;

    const requestedSourceType = safeMetadata?.source_type;
    const sourceType: CaptureSourceType =
      typeof requestedSourceType === "string" &&
      ALLOWED_SOURCE_TYPES.has(requestedSourceType as CaptureSourceType)
        ? (requestedSourceType as CaptureSourceType)
        : "api";

    if (create_project === true) {
      const result = await createCaptureAsProject(validation.userId, {
        title: title.trim(),
        idea,
        sourceUrl: safeSourceUrl,
        sourceTitle: source_title,
        selectedText: selected_text,
        sourceType,
        tags: safeTags,
        metadata: safeMetadata,
      });

      const requestUrl = new URL(req.url);
      const baseUrl =
        process.env.NEXT_PUBLIC_APP_URL ||
        `${requestUrl.protocol}//${requestUrl.host}`;
      const projectUrl = `${baseUrl}/projects/${result.localId}/request`;

      return NextResponse.json(
        {
          success: true,
          project: {
            id: result.projectId,
            local_id: result.localId,
            name: title.trim(),
            url: projectUrl,
          },
        },
        { headers: corsHeaders }
      );
    }

    const capture = await createCapture({
      clerk_user_id: validation.userId,
      title: title.trim(),
      idea: idea || null,
      source_url: safeSourceUrl || null,
      source_title: source_title || null,
      selected_text: selected_text || null,
      source_type: sourceType,
      tags: safeTags || null,
      metadata: safeMetadata || null,
    });

    return NextResponse.json(
      {
        success: true,
        capture: {
          id: capture.id,
          title: capture.title,
          created_at: capture.created_at,
        },
      },
      { headers: corsHeaders }
    );
  } catch (error) {
    return toApiErrorResponse(error, "Failed to create capture", corsHeaders);
  }
}
