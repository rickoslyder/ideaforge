import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getSnapshots, createSnapshotFromProject } from "@/lib/db/queries/snapshots";
import { getProject, resolveProjectId } from "@/lib/db/queries/projects";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedJson,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

export async function GET(
  _request: NextRequest,
  { params }: { params: { projectId: string } }
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const resolvedId = await resolveProjectId(params.projectId, userId);
    if (!resolvedId) {
      return apiErrorResponse("not_found", "Project not found");
    }

    const snapshots = await getSnapshots(resolvedId);
    return NextResponse.json({ snapshots });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to fetch snapshots");
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: { projectId: string } }
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const body = await readBoundedJson<{ trigger?: unknown }>(
      request,
      API_BODY_LIMITS.defaultJsonBytes,
      { allowEmpty: true }
    );
    const trigger =
      body.trigger === undefined || body.trigger === "manual"
        ? "manual"
        : body.trigger === "auto"
          ? "auto"
          : null;

    if (!trigger) {
      return apiErrorResponse("bad_request", "Invalid snapshot trigger");
    }

    const project = await getProject(params.projectId, userId);
    if (!project) {
      return apiErrorResponse("not_found", "Project not found");
    }

    const snapshot = await createSnapshotFromProject(project, trigger);
    return NextResponse.json({ snapshot });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to create snapshot");
  }
}
