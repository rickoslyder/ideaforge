import { verifyTicket } from "@/lib/frontier-ticket";
export async function POST(request: Request) {
  const account = verifyTicket(request.headers.get("X-Journal-Ticket") || "");
  if (!account) return new Response(null, { status: 401 });
  return Response.json(
    { account },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
