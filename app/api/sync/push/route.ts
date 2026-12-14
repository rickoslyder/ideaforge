import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { pushChanges } from "@/lib/sync/push";
import type { QueuedChange } from "@/lib/sync/queue";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import { SYNC_OPERATIONS } from "@/lib/state/sync-machine";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

const ALLOWED_ENTITY_TYPES = new Set(["project", "message", "attachment"]);
const ALLOWED_OPERATIONS = new Set<string>(SYNC_OPERATIONS);
const MAX_CHANGES_PER_BATCH = 200;

export async function POST(request: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const body = await readBoundedJson<{ changes?: unknown; owner?: unknown }>(
      request,
      API_BODY_LIMITS.syncJsonBytes
    );
    if (body.owner !== undefined && body.owner !== userId) return apiErrorResponse("unauthorized","Account changed");
    const changes = body.changes;

    if (!Array.isArray(changes)) {
      return apiErrorResponse(
        "bad_request",
        "Invalid request: changes must be an array"
      );
    }

    if (changes.length > MAX_CHANGES_PER_BATCH) {
      return apiErrorResponse(
        "payload_too_large",
        `Maximum ${MAX_CHANGES_PER_BATCH} changes per push batch`
      );
    }

    if (changes.length === 0) {
      return NextResponse.json({
        total: 0,
        successful: 0,
        failed: 0,
        results: [],
      });
    }

    for (const rawChange of changes) {
      if (!rawChange || typeof rawChange !== "object") {
        return apiErrorResponse(
          "bad_request",
          "Invalid change: missing required fields"
        );
      }
      const change = rawChange as Partial<QueuedChange>;
      if (
        typeof change.entityType !== "string" ||
        !ALLOWED_ENTITY_TYPES.has(change.entityType) ||
        typeof change.operation !== "string" ||
        !ALLOWED_OPERATIONS.has(change.operation) ||
        typeof change.localId !== "string" ||
        change.localId.trim().length === 0 ||
        change.localId.length > 128
      ) {
        return apiErrorResponse(
          "bad_request",
          "Invalid change: missing or invalid required fields"
        );
      }
    }

    const summary = await pushChanges(changes as QueuedChange[], userId);

    return NextResponse.json(summary);
  } catch (error) {
    return toApiErrorResponse(error, "Internal server error");
  }
}
