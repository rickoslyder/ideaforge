import { Webhook } from "svix";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/db/client";
import type { WebhookEvent } from "@clerk/nextjs/server";
import { API_BODY_LIMITS } from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedText,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

export async function POST(request: Request) {
  const WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;

  if (!WEBHOOK_SECRET) {
    console.error("Missing CLERK_WEBHOOK_SECRET");
    return apiErrorResponse("internal_error", "Server configuration error");
  }

  // Get Svix headers
  const headerPayload = await headers();
  const svix_id = headerPayload.get("svix-id");
  const svix_timestamp = headerPayload.get("svix-timestamp");
  const svix_signature = headerPayload.get("svix-signature");

  if (!svix_id || !svix_timestamp || !svix_signature) {
    return apiErrorResponse("bad_request", "Missing svix headers");
  }

  // Read exact raw body bytes with strict streaming byte cap (required for Svix HMAC verification)
  let rawBody: string;
  try {
    rawBody = await readBoundedText(request, API_BODY_LIMITS.webhookBytes);
  } catch (error) {
    return toApiErrorResponse(error, "Invalid webhook payload");
  }

  if (!rawBody) {
    return apiErrorResponse("bad_request", "Empty webhook payload");
  }

  // Verify the webhook against exact raw body
  const wh = new Webhook(WEBHOOK_SECRET);
  let evt: WebhookEvent;

  try {
    evt = wh.verify(rawBody, {
      "svix-id": svix_id,
      "svix-timestamp": svix_timestamp,
      "svix-signature": svix_signature,
    }) as WebhookEvent;
  } catch {
    return apiErrorResponse("bad_request", "Invalid signature");
  }

  const eventType = evt.type;

  try {
    switch (eventType) {
      case "user.created":
        await handleUserCreated(evt.data);
        break;

      case "user.updated":
        await handleUserUpdated(evt.data);
        break;

      case "user.deleted":
        if (evt.data.id) {
          await handleUserDeleted({ id: evt.data.id });
        }
        break;

      default:
        break;
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error(`Error handling ${eventType}:`, error);
    return apiErrorResponse("internal_error", "Webhook handler error");
  }
}

interface ClerkUserData {
  id: string;
  email_addresses?: Array<{ email_address: string }>;
  first_name?: string | null;
  last_name?: string | null;
  image_url?: string | null;
}

async function handleUserCreated(data: ClerkUserData) {
  const { id: clerkUserId } = data;

  const { error } = await supabase.from("user_preferences").insert({
    clerk_user_id: clerkUserId,
    default_model: null,
    theme: "system",
  });

  if (error && error.code !== "23505") {
    throw error;
  }
}

async function handleUserUpdated(data: ClerkUserData) {
  const { id: clerkUserId } = data;

  const { data: existing, error } = await supabase
    .from("user_preferences")
    .select("id")
    .eq("clerk_user_id", clerkUserId)
    .single();

  if (error && error.code !== "PGRST116") {
    throw error;
  }

  if (!existing) {
    await handleUserCreated(data);
  }
}

async function handleUserDeleted(data: ClerkUserData) {
  const { id: clerkUserId } = data;

  const projectRes = await supabase
    .from("projects")
    .update({ deleted_at: new Date().toISOString() })
    .eq("clerk_user_id", clerkUserId);
  if (projectRes.error) throw projectRes.error;

  const prefRes = await supabase
    .from("user_preferences")
    .delete()
    .eq("clerk_user_id", clerkUserId);
  if (prefRes.error) throw prefRes.error;

  const keyRes = await supabase
    .from("api_keys")
    .delete()
    .eq("clerk_user_id", clerkUserId);
  if (keyRes.error) throw keyRes.error;

  const tokenRes = await supabase
    .from("api_tokens")
    .delete()
    .eq("clerk_user_id", clerkUserId);
  if (tokenRes.error) throw tokenRes.error;

  const captureRes = await supabase
    .from("quick_captures")
    .delete()
    .eq("clerk_user_id", clerkUserId);
  if (captureRes.error) throw captureRes.error;
}
