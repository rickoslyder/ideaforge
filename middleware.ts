import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

const isPublicRoute = createRouteMatcher([
  "/",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/api/webhooks/clerk",
  "/api/health",
  "/api/llm/(.*)", // Authenticated inside route handlers
  "/api/capture", // Token-authenticated (validated in handler)
]);

const isApiRoute = createRouteMatcher(["/api(.*)"]);

const enableClerkDebug =
  process.env.NODE_ENV !== "production" &&
  process.env.CLERK_MIDDLEWARE_DEBUG === "true";

export default clerkMiddleware(
  async (auth, req) => {
    // Handle CORS preflight requests for Quick Capture API route
    if (req.method === "OPTIONS" && isApiRoute(req)) {
      return new NextResponse(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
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
