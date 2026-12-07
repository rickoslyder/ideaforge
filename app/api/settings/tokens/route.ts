import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getApiTokens, createApiToken } from "@/lib/db/queries/api-tokens";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

const ALLOWED_TOKEN_SCOPES = new Set(["capture:write", "capture:read"]);

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const tokens = await getApiTokens(userId);
    return NextResponse.json({ tokens });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to fetch API tokens");
  }
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const body = await readBoundedJson<{
      name?: unknown;
      scopes?: unknown;
      expiresInDays?: unknown;
    }>(req, API_BODY_LIMITS.defaultJsonBytes);

    const { name, scopes, expiresInDays } = body;

    if (!name || typeof name !== "string" || name.trim().length === 0) {
      return apiErrorResponse("bad_request", "Token name is required");
    }

    if (name.length > 100) {
      return apiErrorResponse(
        "bad_request",
        "Token name must be 100 characters or less"
      );
    }

    let safeScopes: string[] | undefined;
    if (scopes !== undefined) {
      if (
        !Array.isArray(scopes) ||
        scopes.length === 0 ||
        !scopes.every((s) => typeof s === "string" && ALLOWED_TOKEN_SCOPES.has(s))
      ) {
        return apiErrorResponse("bad_request", "Invalid token scopes");
      }
      safeScopes = scopes;
    }

    let safeExpiresInDays: number | undefined;
    if (expiresInDays !== undefined && expiresInDays !== null) {
      if (
        typeof expiresInDays !== "number" ||
        !Number.isFinite(expiresInDays) ||
        expiresInDays <= 0 ||
        expiresInDays > 3650
      ) {
        return apiErrorResponse(
          "bad_request",
          "expiresInDays must be between 1 and 3650"
        );
      }
      safeExpiresInDays = expiresInDays;
    }

    const result = await createApiToken(userId, name.trim(), {
      scopes: safeScopes,
      expiresInDays: safeExpiresInDays,
    });

    return NextResponse.json({
      token: result.token, // Raw token - only shown once!
      id: result.record.id,
      name: result.record.name,
      tokenPrefix: result.record.token_prefix,
      scopes: result.record.scopes,
      expiresAt: result.record.expires_at,
      createdAt: result.record.created_at,
    });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to create API token");
  }
}
