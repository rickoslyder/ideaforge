import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getCaptures, getConvertedCaptures } from "@/lib/db/queries/captures";

/**
 * GET /api/captures
 * List captures
 *
 * Query params:
 * - converted=true: Get converted captures (with project links)
 * - (default): Get unconverted captures (inbox)
 */
export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const converted = searchParams.get("converted") === "true";

    if (converted) {
      const captures = await getConvertedCaptures(userId);
      return NextResponse.json({ captures });
    } else {
      const captures = await getCaptures(userId);
      return NextResponse.json({ captures });
    }
  } catch (error) {
    console.error("Error fetching captures:", error);
    return new Response("Failed to fetch captures", { status: 500 });
  }
}
