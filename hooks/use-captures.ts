"use client";

import { useState, useEffect, useCallback } from "react";
import { useAuth } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import type { QuickCapture } from "@/lib/db/types";

// Converted capture with project info
export interface ConvertedCapture extends QuickCapture {
  project: {
    id: string;
    local_id: string;
    name: string;
  } | null;
}

export function useCaptures() {
  const { userId } = useAuth();
  const router = useRouter();
  const [captures, setCaptures] = useState<QuickCapture[]>([]);
  const [convertedCaptures, setConvertedCaptures] = useState<ConvertedCapture[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingConverted, setIsLoadingConverted] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchCaptures = useCallback(async () => {
    if (!userId) return;

    try {
      setIsLoading(true);
      setError(null);
      const response = await fetch("/api/captures");
      if (!response.ok) throw new Error("Failed to fetch captures");
      const data = await response.json();
      setCaptures(data.captures);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setIsLoading(false);
    }
  }, [userId]);

  const fetchConvertedCaptures = useCallback(async () => {
    if (!userId) return;

    try {
      setIsLoadingConverted(true);
      const response = await fetch("/api/captures?converted=true");
      if (!response.ok) throw new Error("Failed to fetch converted captures");
      const data = await response.json();
      setConvertedCaptures(data.captures);
    } catch (err) {
      console.error("Error fetching converted captures:", err);
    } finally {
      setIsLoadingConverted(false);
    }
  }, [userId]);

  useEffect(() => {
    fetchCaptures();
    fetchConvertedCaptures();
  }, [fetchCaptures, fetchConvertedCaptures]);

  async function deleteCapture(id: string) {
    const response = await fetch(`/api/captures/${id}`, {
      method: "DELETE",
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Failed to delete capture");
    }

    await fetchCaptures();
  }

  async function convertToProject(
    id: string,
    options?: { name?: string }
  ): Promise<string> {
    const response = await fetch(`/api/captures/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: options?.name }),
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Failed to convert capture");
    }

    const data = await response.json();
    await fetchCaptures();
    await fetchConvertedCaptures();

    // Navigate to the new project using localId (not UUID)
    router.push(`/projects/${data.localId}/request`);

    return data.localId;
  }

  return {
    captures,
    convertedCaptures,
    isLoading,
    isLoadingConverted,
    error,
    deleteCapture,
    convertToProject,
    refetch: fetchCaptures,
    refetchConverted: fetchConvertedCaptures,
  };
}
