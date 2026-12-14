import { syncIdentity } from "./identity";
import { supabase } from "@/lib/db/client";
import { resolveProjectId } from "@/lib/db/queries/projects";
import type { QueuedChange } from "./queue";
import { withRetry, isRetryableError } from "./retry";

export interface PushResult {
  success: boolean;
  changeId: string;
  entityId?: string;
  version?: string;
  error?: string;
  retryable?: boolean;
}

export interface PushSummary {
  total: number;
  successful: number;
  failed: number;
  results: PushResult[];
}

const ALLOWED_PROJECT_FIELDS = new Set([
  "name",
  "initial_idea",
  "current_phase",
  "request_content",
  "spec_content",
  "spec_config",
  "plan_content",
  "sync_status",
  "last_synced_at",
]);

const ALLOWED_MESSAGE_FIELDS = new Set([
  "phase",
  "role",
  "content",
  "model",
  "provider",
  "input_tokens",
  "output_tokens",
  "cost",
  "sync_status",
]);

const ALLOWED_ATTACHMENT_FIELDS = new Set([
  "type",
  "name",
  "original_filename",
  "mime_type",
  "size_bytes",
  "storage_path",
  "source_url",
  "extracted_content",
  "extraction_status",
  "sync_status",
]);

function pickAllowedFields(
  raw: unknown,
  allowlist: ReadonlySet<string>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return clean;
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (allowlist.has(key) && value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

async function getOwnedProjectIds(userId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("projects")
    .select("id")
    .eq("clerk_user_id", userId);

  if (error) throw error;
  return (data || []).map((p: { id: string }) => p.id);
}

// Process a single queued change with strict tenant ownership enforcement
async function processChange(
  change: QueuedChange,
  userId: string,
): Promise<PushResult> {
  try {
    switch (change.entityType) {
      case "project":
        return await pushProject(change, userId);
      case "message":
        return await pushMessage(change, userId);
      case "attachment":
        return await pushAttachment(change, userId);
      default:
        return {
          success: false,
          changeId: change.id,
          error: "Unsupported entity type",
          retryable: false,
        };
    }
  } catch (error) {
    const retryable = isRetryableError(error);
    const errorMessage =
      error instanceof Error ? error.message : "Failed to push change";

    return {
      success: false,
      changeId: change.id,
      error: errorMessage,
      retryable,
    };
  }
}

// Push project changes (strictly scoped to clerk_user_id + field allowlist)
async function pushProject(
  change: QueuedChange,
  userId: string,
): Promise<PushResult> {
  const safeFields = pickAllowedFields(change.data, ALLOWED_PROJECT_FIELDS);

  // Current clients provide the exact server version they edited. A stale
  // revision must be pulled and reviewed, never overwritten by a retry.
  const input = change.data as {
    baseVersion?: string | null;
    remoteId?: string;
    deleted_at?: string | null;
  };
  if (input && Object.hasOwn(input, "baseVersion")) {
    const existing =
      input.remoteId || (await resolveProjectId(change.localId, userId));
    if (existing && !input.baseVersion)
      throw new Error("Project exists. Pull before saving.");
    if (!existing && input.baseVersion)
      throw new Error("Project missing. Pull before saving.");
    const fields = {
      ...safeFields,
      sync_status: "synced",
      deleted_at:
        change.operation === "delete" ? new Date().toISOString() : null,
    };
    const query = existing
      ? supabase
          .from("projects")
          .update(fields)
          .eq("id", existing)
          .eq("clerk_user_id", userId)
          .eq("updated_at", input.baseVersion!)
      : supabase.from("projects").insert({
          id: await syncIdentity("projects", userId, change.localId),
          ...fields,
          local_id: change.localId,
          clerk_user_id: userId,
        });
    const { data, error } = await query.select("id,updated_at").single();
    if (error || !data)
      throw new Error(
        "Server changed. Sync again to review the latest version.",
      );
    return {
      success: true,
      changeId: change.id,
      entityId: data.id,
      version: data.updated_at,
    };
  }

  switch (change.operation) {
    case "create": {
      // Idempotency guard: if project with (local_id, clerk_user_id) already exists, update it
      const existingId = await resolveProjectId(change.localId, userId);
      if (existingId) {
        const { data: updated, error } = await supabase
          .from("projects")
          .update({
            ...safeFields,
            sync_status: "synced",
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingId)
          .eq("clerk_user_id", userId)
          .select("id")
          .single();

        if (error) throw error;
        return { success: true, changeId: change.id, entityId: updated.id };
      }

      const { data: result, error } = await supabase
        .from("projects")
        .insert({
          id: await syncIdentity("projects", userId, change.localId),
          ...safeFields,
          local_id: change.localId,
          clerk_user_id: userId,
          sync_status: "synced",
        })
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "update": {
      const { data: result, error } = await supabase
        .from("projects")
        .update({
          ...safeFields,
          sync_status: "synced",
          updated_at: new Date().toISOString(),
        })
        .eq("local_id", change.localId)
        .eq("clerk_user_id", userId)
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "delete": {
      const { error } = await supabase
        .from("projects")
        .update({ deleted_at: new Date().toISOString() })
        .eq("local_id", change.localId)
        .eq("clerk_user_id", userId);

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
      };
    }
  }
}

// Push message changes with strict parent-project tenant ownership enforcement
async function pushMessage(
  change: QueuedChange,
  userId: string,
): Promise<PushResult> {
  const raw =
    change.data && typeof change.data === "object"
      ? (change.data as Record<string, unknown>)
      : {};
  const safeFields = pickAllowedFields(raw, ALLOWED_MESSAGE_FIELDS);

  switch (change.operation) {
    case "create": {
      const requestedProjectRef =
        typeof raw.project_id === "string"
          ? raw.project_id
          : typeof raw.projectLocalId === "string"
            ? raw.projectLocalId
            : null;

      if (!requestedProjectRef) {
        return {
          success: false,
          changeId: change.id,
          error: "Missing project_id for message",
          retryable: false,
        };
      }

      const ownedProjectId = await resolveProjectId(
        requestedProjectRef,
        userId,
      );
      if (!ownedProjectId) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized project access",
          retryable: false,
        };
      }

      // Idempotency guard for re-pushed message local_id within owned project
      const { data: existingMsg } = await supabase
        .from("messages")
        .select("id")
        .eq("local_id", change.localId)
        .eq("project_id", ownedProjectId)
        .single();

      if (existingMsg) {
        return {
          success: true,
          changeId: change.id,
          entityId: existingMsg.id,
        };
      }

      const { data: result, error } = await supabase
        .from("messages")
        .insert({
          id: await syncIdentity("messages", ownedProjectId, change.localId),
          ...safeFields,
          project_id: ownedProjectId,
          local_id: change.localId,
          sync_status: "synced",
        })
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "update": {
      const ownedProjectIds = await getOwnedProjectIds(userId);
      if (ownedProjectIds.length === 0) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized message access",
          retryable: false,
        };
      }

      const { data: result, error } = await supabase
        .from("messages")
        .update({
          ...safeFields,
          sync_status: "synced",
        })
        .eq("local_id", change.localId)
        .in("project_id", ownedProjectIds)
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "delete": {
      const ownedProjectIds = await getOwnedProjectIds(userId);
      if (ownedProjectIds.length === 0) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized message access",
          retryable: false,
        };
      }

      const { error } = await supabase
        .from("messages")
        .delete()
        .eq("local_id", change.localId)
        .in("project_id", ownedProjectIds);

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
      };
    }
  }
}

// Push attachment changes with strict parent-project tenant ownership enforcement
async function pushAttachment(
  change: QueuedChange,
  userId: string,
): Promise<PushResult> {
  const raw =
    change.data && typeof change.data === "object"
      ? (change.data as Record<string, unknown>)
      : {};
  const safeFields = pickAllowedFields(raw, ALLOWED_ATTACHMENT_FIELDS);

  switch (change.operation) {
    case "create": {
      const requestedProjectRef =
        typeof raw.project_id === "string"
          ? raw.project_id
          : typeof raw.projectLocalId === "string"
            ? raw.projectLocalId
            : null;

      if (!requestedProjectRef) {
        return {
          success: false,
          changeId: change.id,
          error: "Missing project_id for attachment",
          retryable: false,
        };
      }

      const ownedProjectId = await resolveProjectId(
        requestedProjectRef,
        userId,
      );
      if (!ownedProjectId) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized project access",
          retryable: false,
        };
      }

      const { data: existingAtt } = await supabase
        .from("attachments")
        .select("id")
        .eq("local_id", change.localId)
        .eq("project_id", ownedProjectId)
        .single();

      if (existingAtt) {
        return {
          success: true,
          changeId: change.id,
          entityId: existingAtt.id,
        };
      }

      const { data: result, error } = await supabase
        .from("attachments")
        .insert({
          id: await syncIdentity("attachments", ownedProjectId, change.localId),
          ...safeFields,
          project_id: ownedProjectId,
          local_id: change.localId,
          sync_status: "synced",
        })
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "update": {
      const ownedProjectIds = await getOwnedProjectIds(userId);
      if (ownedProjectIds.length === 0) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized attachment access",
          retryable: false,
        };
      }

      const { data: result, error } = await supabase
        .from("attachments")
        .update({
          ...safeFields,
          sync_status: "synced",
        })
        .eq("local_id", change.localId)
        .in("project_id", ownedProjectIds)
        .select("id")
        .single();

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
        entityId: result.id,
      };
    }

    case "delete": {
      const ownedProjectIds = await getOwnedProjectIds(userId);
      if (ownedProjectIds.length === 0) {
        return {
          success: false,
          changeId: change.id,
          error: "Unauthorized attachment access",
          retryable: false,
        };
      }

      const { error } = await supabase
        .from("attachments")
        .delete()
        .eq("local_id", change.localId)
        .in("project_id", ownedProjectIds);

      if (error) throw error;

      return {
        success: true,
        changeId: change.id,
      };
    }
  }
}

// Push all queued changes in order
export async function pushChanges(
  changes: QueuedChange[],
  userId: string,
): Promise<PushSummary> {
  const results: PushResult[] = [];

  for (const change of changes) {
    const result = await withRetry(() => processChange(change, userId), {
      maxRetries: 1,
    }).catch((error) => ({
      success: false,
      changeId: change.id,
      error: error instanceof Error ? error.message : "Failed to push change",
      retryable: isRetryableError(error),
    }));

    results.push(result);

    // Stop batch on authorization errors
    if (
      !result.success &&
      result.error?.toLowerCase().includes("unauthorized")
    ) {
      break;
    }
  }

  const successful = results.filter((r) => r.success).length;

  return {
    total: changes.length,
    successful,
    failed: results.length - successful,
    results,
  };
}

// Re-export canPush from network for backwards compatibility
export { canPush } from "./network";
