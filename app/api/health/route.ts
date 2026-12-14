import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/db/client";

export const dynamic = "force-dynamic";

// Keep the basic liveness check cheap. Readiness uses metadata-only requests
// and returns no row data, internal hostnames, keys, or provider diagnostics.
let check: Promise<boolean> | undefined;
let expires = 0;
async function checkDatabase() {
  try {
    const db = getSupabase();
    const signal = AbortSignal.timeout(5000);
    const results = await Promise.all([
      db
        .from("projects")
        .select("id,clerk_user_id,local_id,updated_at,deleted_at,spec_config", {
          head: true,
        })
        .limit(0)
        .abortSignal(signal),
      db
        .from("messages")
        .select("id,local_id,created_at,projects!inner(clerk_user_id)", {
          head: true,
        })
        .limit(0)
        .abortSignal(signal),
      db
        .from("attachments")
        .select(
          "id,local_id,created_at,extracted_content,projects!inner(clerk_user_id)",
          { head: true },
        )
        .limit(0)
        .abortSignal(signal),
      db
        .from("quick_captures")
        .select("id,project_id", { head: true })
        .limit(0)
        .abortSignal(signal),
    ]);
    return results.every((r) => !r.error && r.status >= 200 && r.status < 300);
  } catch {
    return false;
  }
}

export async function GET(request: Request) {
  const readiness =
    new URL(request.url).searchParams.get("ready") === "1";
  if (readiness && (!check || Date.now() >= expires)) {
    expires = Date.now() + 30000;
    check = checkDatabase();
  }
  const healthy = !readiness || (await check);
  return NextResponse.json(
    {
      status: healthy ? "healthy" : "unavailable",
      timestamp: new Date().toISOString(),
      revision: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12),
      ...(readiness ? { ready: !!healthy } : {}),
    },
    { status: healthy ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
