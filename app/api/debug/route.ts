import { auth } from "@clerk/nextjs/server";
import { apiErrorResponse } from "@/lib/primitives/api-boundary";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isDebugEndpointEnabled(): boolean {
  return (
    process.env.NODE_ENV === "development" &&
    process.env.ENABLE_DEBUG_ENDPOINT === "true"
  );
}

// Fail-closed in production and by default in all environments.
// Never echoes request headers, cookies, tokens, bodies, env vars, or DB details.
export async function GET() {
  if (!isDebugEndpointEnabled()) {
    return apiErrorResponse("not_found", "Not found");
  }

  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  return Response.json({
    ok: true,
    method: "GET",
    timestamp: new Date().toISOString(),
  });
}

export async function POST() {
  if (!isDebugEndpointEnabled()) {
    return apiErrorResponse("not_found", "Not found");
  }

  const { userId } = await auth();
  if (!userId) {
    return apiErrorResponse("unauthorized", "Unauthorized");
  }

  return Response.json({
    ok: true,
    method: "POST",
    timestamp: new Date().toISOString(),
  });
}
