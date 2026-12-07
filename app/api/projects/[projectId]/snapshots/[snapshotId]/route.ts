import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  deleteSnapshotForProject,
  getSnapshot,
} from "@/lib/db/queries/snapshots";
import { resolveProjectId } from "@/lib/db/queries/projects";
import {
  apiErrorResponse,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

export async function GET(
  _request: NextRequest,
  { params }: { params: { projectId: string; snapshotId: string } }
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    // Verify caller owns the target project
    const resolvedProjectId = await resolveProjectId(params.projectId, userId);
    if (!resolvedProjectId) {
      return apiErrorResponse("not_found", "Project not found");
    }

    const snapshot = await getSnapshot(params.snapshotId);
    if (!snapshot || snapshot.project_id !== resolvedProjectId) {
      return apiErrorResponse("not_found", "Snapshot not found");
    }

    return NextResponse.json({ snapshot });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to fetch snapshot");
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: { projectId: string; snapshotId: string } }
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    // Verify caller owns the target project and snapshot belongs to it
    const resolvedProjectId = await resolveProjectId(params.projectId, userId);
    if (!resolvedProjectId) {
      return apiErrorResponse("not_found", "Project not found");
    }

    const snapshot = await getSnapshot(params.snapshotId);
    if (!snapshot || snapshot.project_id !== resolvedProjectId) {
      return apiErrorResponse("not_found", "Snapshot not found");
    }

    await deleteSnapshotForProject(params.snapshotId, resolvedProjectId);
    return NextResponse.json({ success: true });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to delete snapshot");
  }
}
