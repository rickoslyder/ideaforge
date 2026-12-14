import {readPage} from "@/lib/sync/pages";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { pullChanges, fullPull, type LocalData } from "@/lib/sync/pull";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

export async function POST(request: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const body = await readBoundedJson<{
      table?: unknown; cursor?: unknown;
      lastSyncedAt?: unknown;
      localData?: unknown;
      fullSync?: unknown;
    }>(request, API_BODY_LIMITS.syncJsonBytes);

    if(body.table!==undefined)return readPage(userId,body.table,body.cursor);
    const { lastSyncedAt, localData, fullSync } = body;

    if (fullSync === true) {
      const result = await fullPull(userId);
      return NextResponse.json(result);
    }

    if (
      lastSyncedAt !== undefined &&
      lastSyncedAt !== null &&
      (typeof lastSyncedAt !== "string" || !Number.isFinite(Date.parse(lastSyncedAt)))
    ) {
      return apiErrorResponse("bad_request", "Invalid lastSyncedAt timestamp");
    }

    if (
      !localData ||
      typeof localData !== "object" ||
      Array.isArray(localData)
    ) {
      return apiErrorResponse(
        "bad_request",
        "localData is required for incremental sync"
      );
    }

    const typedLocal = localData as Partial<LocalData>;
    const normalizedLocalData: LocalData = {
      projects:
        typedLocal.projects &&
        typeof typedLocal.projects === "object" &&
        !Array.isArray(typedLocal.projects)
          ? typedLocal.projects
          : {},
      messages:
        typedLocal.messages &&
        typeof typedLocal.messages === "object" &&
        !Array.isArray(typedLocal.messages)
          ? typedLocal.messages
          : {},
    };

    const result = await pullChanges(
      userId,
      typeof lastSyncedAt === "string" ? lastSyncedAt : null,
      normalizedLocalData
    );
    return NextResponse.json(result);
  } catch (error) {
    return toApiErrorResponse(error, "Internal server error");
  }
}
