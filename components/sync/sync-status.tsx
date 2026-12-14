"use client";

import { Cloud, CloudOff, RefreshCw, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAuth } from "@clerk/nextjs";
import { getDb } from "@/lib/local-db/client";
import { downloadFile } from "@/lib/export/clipboard";
import { useSync } from "@/hooks/use-sync";
import { formatDistanceToNow } from "date-fns";

export function SyncStatus() {
  const { userId } = useAuth();
  async function exportRecovery() {
    if (!userId) return;
    const projects = await getDb()
      .projects.where("clerkUserId")
      .equals(userId)
      .toArray();
    const versions = projects.flatMap((p) =>
      (p.recovery || []).map((r) => ({ name: p.name, ...r })),
    );
    if (!versions.length) {
      alert("This browser has no resolved conflicts for your account.");
      return;
    }
    downloadFile(
      JSON.stringify(versions, null, 2),
      "recovered-drafts.json",
      "application/json",
    );
  }
  const {
    syncState,
    lastSyncedAt,
    pendingChanges,
    isOnline,
    isSyncing,
    triggerSync,
    conflicts,
    pulled,
    error,
    lastPushedAt,
  } = useSync();

  const getStatusIcon = () => {
    if (!isOnline) {
      return <CloudOff className="h-4 w-4 text-muted-foreground" />;
    }
    if (isSyncing) {
      return <RefreshCw className="h-4 w-4 animate-spin text-blue-500" />;
    }
    if (syncState === "error") {
      return <AlertCircle className="h-4 w-4 text-destructive" />;
    }
    return <Cloud className="h-4 w-4 text-green-500" />;
  };

  const getStatusText = () => {
    if (!isOnline) return "Offline";
    if (isSyncing) return "Syncing...";
    if (conflicts.length) return conflicts.length + " conflicts";
    if (syncState === "error") return "Sync error";
    if (pendingChanges > 0) return `${pendingChanges} pending`;
    return "Synced";
  };

  const getLastSyncText = () => {
    if (!lastSyncedAt) return "Never synced";
    return `Latest server change ${formatDistanceToNow(new Date(lastSyncedAt), { addSuffix: true })}`;
  };

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className={cn("gap-2 h-8", !isOnline && "text-muted-foreground")}
            onClick={() => isOnline && triggerSync()}
            disabled={isSyncing || !isOnline}
          >
            {getStatusIcon()}
            <span className="text-xs hidden sm:inline">{getStatusText()}</span>
            {pendingChanges > 0 && isOnline && (
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground">
                {pendingChanges}
              </span>
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <p>{getLastSyncText()}</p>
          <p>{pulled} changes pulled</p>
          {lastPushedAt && (
            <p>Last push {new Date(lastPushedAt).toLocaleString()}</p>
          )}
          {error && <p>{error}</p>}
          {pendingChanges > 0 && (
            <p className="text-xs text-muted-foreground">
              {pendingChanges} change{pendingChanges !== 1 ? "s" : ""} pending
            </p>
          )}
        </TooltipContent>
      </Tooltip>
      <Button
        variant="ghost"
        size="sm"
        title="Download both versions of resolved conflicts from this browser"
        onClick={exportRecovery}
      >
        Recovery
      </Button>
    </TooltipProvider>
  );
}
