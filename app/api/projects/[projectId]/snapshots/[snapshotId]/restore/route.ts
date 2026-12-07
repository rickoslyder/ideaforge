import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getSnapshot, createSnapshotFromProject } from "@/lib/db/queries/snapshots";
import { getProject, updateProject } from "@/lib/db/queries/projects";
import {
  apiErrorResponse,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

export async function POST(
  _request: NextRequest,
  { params }: { params: { projectId: string; snapshotId: string } }
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    // Verify caller owns target project FIRST
    const currentProject = await getProject(params.projectId, userId);
    if (!currentProject) {
      return apiErrorResponse("not_found", "Project not found");
    }

    // Verify snapshot exists AND belongs to this exact owned project (no cross-tenant restore!)
    const snapshot = await getSnapshot(params.snapshotId);
    if (!snapshot || snapshot.project_id !== currentProject.id) {
      return apiErrorResponse("not_found", "Snapshot not found");
    }

    await createSnapshotFromProject(currentProject, "auto");

    const snapshotData = snapshot.snapshot_data;
    await updateProject(currentProject.id, userId, {
      name: snapshotData.name,
      current_phase: snapshotData.current_phase,
      request_content: snapshotData.request_content,
      spec_content: snapshotData.spec_content,
      spec_config: snapshotData.spec_config,
      plan_content: snapshotData.plan_content,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return toApiErrorResponse(error, "Failed to restore snapshot");
  }
}
