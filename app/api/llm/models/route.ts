import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import type { Provider, ModelInfo } from "@/lib/llm/types";

import {AVAILABLE_MODELS} from "@/lib/llm/catalog";
const MODELS:ModelInfo[]=AVAILABLE_MODELS.map(({model,displayName,...rest})=>({...rest,id:model,name:displayName}));

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const provider = searchParams.get("provider") as Provider | null;

  let models = MODELS;
  if (provider) {
    models = models.filter((m) => m.provider === provider);
  }

  return Response.json({ models });
}
