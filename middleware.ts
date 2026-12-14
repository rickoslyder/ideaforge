import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { resolveAllowedCaptureOrigin } from "@/lib/primitives/url-safety";

const isPublicRoute = createRouteMatcher([
  "/",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/api/webhooks/clerk",
  "/api/frontier/verify", // Only verifies short-lived signed journal tickets
  "/api/health",
  "/api/llm/(.*)", // Authenticated inside route handlers
  "/api/capture", // Token-authenticated (validated in handler)
]);

const isApiRoute = createRouteMatcher(["/api(.*)"]);
const isCaptureRoute = createRouteMatcher(["/api/capture"]);

const enableClerkDebug =
  process.env.NODE_ENV === "development" &&
  process.env.CLERK_MIDDLEWARE_DEBUG === "true";

export default clerkMiddleware(
  async (auth, req) => {
    // Handle CORS preflight strictly for Quick Capture (/api/capture) with explicit/same-origin allowlist
    if (req.method === "OPTIONS" && isCaptureRoute(req)) {
      const allowedOrigin = resolveAllowedCaptureOrigin(
        req.headers.get("origin"),
        req.nextUrl.origin,
        process.env.CAPTURE_ALLOWED_ORIGINS,
        process.env.NEXT_PUBLIC_APP_URL
      );
      if (!allowedOrigin) {
        return new NextResponse(null, {
          status: 403,
          headers: {
            Vary: "Origin",
          },
        });
      }

      return new NextResponse(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": allowedOrigin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        },
      });
    }

    if (!isPublicRoute(req)) {
      const { userId } = await auth();
      if (!userId) {
        if (isApiRoute(req)) {
          return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }
        return (await auth()).redirectToSignIn();
      }
    }

    return NextResponse.next();
  },
  { debug: enableClerkDebug }
);

export const config = {
  matcher: [
    // Skip Next.js internals and all static files
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
