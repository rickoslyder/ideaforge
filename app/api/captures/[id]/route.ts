import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { deleteCapture, convertCaptureToProject } from "@/lib/db/queries/captures";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(_req: NextRequest, context: RouteContext) {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const { id: captureId } = await context.params;
    await deleteCapture(captureId, userId);
    return NextResponse.json({ success: true });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to delete capture");
  }
}

export async function POST(req: NextRequest, context: RouteContext) {
  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  try {
    const { id: captureId } = await context.params;
    const body = await readBoundedJson<{ name?: unknown }>(
      req,
      API_BODY_LIMITS.defaultJsonBytes,
      { allowEmpty: true }
    );

    let name: string | undefined;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > 200) {
        return apiErrorResponse("bad_request", "Invalid project name");
      }
      name = body.name.trim();
    }

    const result = await convertCaptureToProject(captureId, userId, { name });

    return NextResponse.json({
      success: true,
      projectId: result.projectId,
      localId: result.localId,
    });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "Capture not found") {
        return apiErrorResponse("not_found", "Capture not found");
      }
      if (error.message === "Capture already converted to project") {
        return apiErrorResponse("bad_request", "Capture already converted to project");
      }
    }
    return toApiErrorResponse(error, "Failed to convert capture");
  }
}
