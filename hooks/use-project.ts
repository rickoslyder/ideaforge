"use client";

import { useAuth } from "@clerk/nextjs";
import { useState, useEffect, useRef } from "react";
import {
  useLocalProject,
  updateLocalProject,
  updateProjectPhase,
} from "@/lib/local-db/hooks";
import { getDb } from "@/lib/local-db/client";
import type { LocalProject } from "@/lib/local-db/schema";
import type { Phase, SpecConfig } from "@/lib/db/types";
import type { ProjectDetail, UpdateProjectInput } from "@/types/project";

export function useProject(localId: string) {
  const { userId } = useAuth();
  const localProject = useLocalProject(localId);
  const [serverProject, setServerProject] = useState<ProjectDetail | null>(
    null,
  );
  const [isLoadingFromServer, setIsLoadingFromServer] = useState(false);
  const [serverFetchDone, setServerFetchDone] = useState(false);
  const fetchAttempted = useRef(false);

  // Fetch from server if not found locally
  // We use a ref to ensure we only attempt once per localId
  useEffect(() => {
    // Reset when localId changes
    fetchAttempted.current = false;
    setServerProject(null);
    setServerFetchDone(false);
  }, [localId]);

  useEffect(() => {
    // Skip if we found it locally
    if (localProject) {
      setServerProject(null);
      return;
    }

    // Skip if we already attempted server fetch for this localId
    if (fetchAttempted.current) return;

    // Give local DB a moment to respond, then try server
    const timer = setTimeout(async () => {
      // Double-check we haven't found it locally
      if (localProject) {
        setServerProject(null);
        return;
      }

      fetchAttempted.current = true;
      setIsLoadingFromServer(true);

      try {
        const response = await fetch(`/api/projects/${localId}`);
        if (response.ok) {
          const data = await response.json();
          if (
            data.project &&
            data.project.clerk_user_id === userId &&
            !data.project.deleted_at
          ) {
            // Add to local DB for future access
            const db = getDb();
            const now = new Date();
            const localProjectData: LocalProject = {
              localId: data.project.local_id || data.project.id,
              remoteId: data.project.id,
              serverVersion: data.project.updated_at,
              clerkUserId: data.project.clerk_user_id,
              name: data.project.name,
              initialIdea: data.project.initial_idea,
              currentPhase: data.project.current_phase,
              requestContent: data.project.request_content,
              specContent: data.project.spec_content,
              specConfig: data.project.spec_config,
              planContent: data.project.plan_content,
              createdAt: new Date(data.project.created_at),
              updatedAt: new Date(data.project.updated_at),
              syncStatus: "synced",
              lastSyncedAt: now,
            };

            // Use put to insert or update
            await db.transaction("rw", db.projects, async () => {
              const existing = await db.projects.get(localProjectData.localId);
              if (
                existing &&
                (existing.clerkUserId !== userId || existing.deletedAt)
              )
                throw Error("Unavailable local project");
              if (!existing) await db.projects.add(localProjectData);
            });

            setServerProject({
              localId: localProjectData.localId,
              remoteId: localProjectData.remoteId,
              name: localProjectData.name,
              currentPhase: localProjectData.currentPhase,
              initialIdea: localProjectData.initialIdea,
              requestContent: localProjectData.requestContent,
              specContent: localProjectData.specContent,
              specConfig: localProjectData.specConfig,
              planContent: localProjectData.planContent,
              createdAt: localProjectData.createdAt,
              updatedAt: localProjectData.updatedAt,
            });
          }
        }
      } catch (error) {
        console.error("Failed to fetch project from server:", error);
      } finally {
        setIsLoadingFromServer(false);
        setServerFetchDone(true);
      }
    }, 100); // Small delay to let local DB respond first

    return () => clearTimeout(timer);
  }, [localId, localProject, userId]);

  const project: ProjectDetail | undefined = localProject
    ? {
        localId: localProject.localId,
        remoteId: localProject.remoteId,
        name: localProject.name,
        currentPhase: localProject.currentPhase,
        initialIdea: localProject.initialIdea,
        requestContent: localProject.requestContent,
        specContent: localProject.specContent,
        specConfig: localProject.specConfig,
        planContent: localProject.planContent,
        createdAt: localProject.createdAt,
        updatedAt: localProject.updatedAt,
      }
    : serverProject || undefined;

  async function updateProject(updates: UpdateProjectInput) {
    await updateLocalProject(localId, updates);
  }

  async function advanceToPhase(phase: Phase, content?: string) {
    await updateProjectPhase(localId, phase, content);
  }

  async function savePhaseContent(phase: Phase, content: string) {
    const updates: UpdateProjectInput = {};
    if (phase === "request") {
      updates.requestContent = content;
    } else if (phase === "spec") {
      updates.specContent = content;
    } else if (phase === "plan") {
      updates.planContent = content;
    }
    await updateProject(updates);
  }

  async function saveSpecConfig(config: SpecConfig) {
    await updateProject({ specConfig: config });
  }

  // Loading if:
  // 1. We're fetching from server
  // 2. Or we haven't found locally AND haven't tried server yet
  const isLoading = isLoadingFromServer || (!localProject && !serverFetchDone);

  return {
    project,
    isLoading,
    updateProject,
    advanceToPhase,
    savePhaseContent,
    saveSpecConfig,
  };
}
