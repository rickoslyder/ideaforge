"use client";

import { useState, useEffect } from "react";
import { useLocalProject, updateLocalProject, updateProjectPhase } from "@/lib/local-db/hooks";
import { getDb } from "@/lib/local-db/client";
import type { LocalProject } from "@/lib/local-db/schema";
import type { Phase, SpecConfig } from "@/lib/db/types";
import type { ProjectDetail, UpdateProjectInput } from "@/types/project";

export function useProject(localId: string) {
  const localProject = useLocalProject(localId);
  const [serverProject, setServerProject] = useState<ProjectDetail | null>(null);
  const [isLoadingFromServer, setIsLoadingFromServer] = useState(false);

  // If project not found locally, try to fetch from server
  useEffect(() => {
    // localProject is undefined when loading, null would mean not found
    // We check after initial local DB check completes
    const checkServer = async () => {
      if (localProject === undefined) return; // Still loading from local DB
      if (localProject !== undefined && localProject !== null) return; // Found locally

      // Not found locally - try server
      setIsLoadingFromServer(true);
      try {
        const response = await fetch(`/api/projects/${localId}`);
        if (response.ok) {
          const data = await response.json();
          if (data.project) {
            // Add to local DB for future access
            const db = getDb();
            const now = new Date();
            const localProjectData: LocalProject = {
              localId: data.project.local_id,
              remoteId: data.project.id,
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
            await db.projects.put(localProjectData);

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
      }
    };

    checkServer();
  }, [localId, localProject]);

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

  // Loading if local DB hasn't returned yet OR if we're fetching from server
  const isLoading = localProject === undefined || isLoadingFromServer;

  return {
    project,
    isLoading,
    updateProject,
    advanceToPhase,
    savePhaseContent,
    saveSpecConfig,
  };
}
