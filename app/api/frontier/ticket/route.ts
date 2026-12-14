import { auth } from "@clerk/nextjs/server";
import { issueTicket } from "@/lib/frontier-ticket";
export const dynamic = "force-dynamic";
export async function GET() {
  const { userId } = await auth();
  if (!userId) return new Response(null, { status: 401 });
  return Response.json(
    {
      owner: userId,
      ticket: issueTicket(userId),
      collector:
        process.env.FRONTIER_COLLECTOR_SHA256 ||
        "e804edb458cd6c65e0f4b64c8566e174f74e37217e4e77645c58e3164b89bd93",
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
