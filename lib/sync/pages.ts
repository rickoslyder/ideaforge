import { supabase } from "@/lib/db/client";
import { NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/primitives/api-boundary";

// A bounded keyset scan. Reconcile from the beginning on each cycle, including
// soft-deletes and the full set of child IDs, to detect physical child deletes.
// Never trust a browser-supplied tenant or list of parent IDs.
export async function readPage(user: string, table: unknown, cursor: unknown) {
  if (table !== "projects" && table !== "messages" && table !== "attachments")
    return apiErrorResponse("bad_request", "Unknown table");
  const field = table === "projects" ? "updated_at" : "created_at";
  let query =
    table === "projects"
      ? supabase.from(table).select("*").eq("clerk_user_id", user)
      : supabase
          .from(table)
          .select("*,projects!inner(clerk_user_id)")
          .eq("projects.clerk_user_id", user);
  if (cursor) {
    const { time, id } = cursor as { time: string; id: string };
    if (
      typeof time !== "string" ||
      !/^\d{4}-\d\d-\d\dT[0-9:.+-]+Z?$/.test(time) ||
      !Number.isFinite(Date.parse(time)) ||
      typeof id !== "string" ||
      !/^[-a-f0-9]{36}$/i.test(id)
    )
      return apiErrorResponse("bad_request", "Invalid cursor");
    query = query.or(
      field +
        ".gt." +
        time +
        ",and(" +
        field +
        ".eq." +
        time +
        ",id.gt." +
        id +
        ")",
    );
  }
  const { data, error } = await query.order(field).order("id").limit(25);
  if (error) throw error;
  const rows = (data ?? []).map(
    ({ projects, ...row }: Record<string, unknown>) => row,
  );
  const end = rows.at(-1);
  return NextResponse.json({
    user,
    rows,
    next: rows.length === 25 ? { time: end![field], id: end!.id } : null,
  });
}
