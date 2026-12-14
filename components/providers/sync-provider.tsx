"use client";
import { Fragment, useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { liveQuery } from "dexie";
import { getDb } from "@/lib/local-db/client";
import { useSyncStore } from "@/stores/sync-store";
import { useSync } from "@/hooks/use-sync";
import { decide } from "@/lib/sync/reconcile";
import { OfflineBanner } from "@/components/sync/offline-banner";
import { ConflictDialog } from "@/components/sync/conflict-dialog";

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { userId } = useAuth();
  const { triggerSync, conflicts, removeConflict, setError } = useSync();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    useSyncStore.setState({
      lastSyncedAt: null,
      lastPushedAt: null,
      pulled: 0,
      conflicts: [],
      pendingChanges: 0,
      error: null,
      syncState: "idle",
    });
    if (!userId) return;
    const sub = liveQuery(async () => {
      const projects = await getDb()
        .projects.where("clerkUserId")
        .equals(userId)
        .toArray();
      const owned = new Set(projects.map((p) => p.localId));
      return (await getDb().syncQueue.toArray()).filter((i) =>
        owned.has(
          i.table === "projects" ? i.localId : String(i.data.projectLocalId),
        ),
      ).length;
    }).subscribe((pendingChanges) => useSyncStore.setState({ pendingChanges }));
    const refresh = () => {
      useSyncStore.getState().setIsOnline(navigator.onLine);
      if (navigator.onLine && !document.hidden) void triggerSync();
    };
    refresh();
    const timer = setInterval(refresh, 60000);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      sub.unsubscribe();
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [userId, triggerSync]);
  const current = conflicts[0];
  useEffect(() => setOpen(!!current), [current]);
  return (
    <>
      <OfflineBanner />
      <Fragment key={userId}>{children}</Fragment>
      <ConflictDialog
        key={current?.id}
        conflict={current ?? null}
        open={open}
        onOpenChange={setOpen}
        onResolve={async (id, side) => {
          if (!userId || !current || id !== current.id) return;
          try {
            await decide(userId, current, side);
            removeConflict(id);
            await triggerSync();
          } catch (e) {
            setError(e instanceof Error ? e.message : "Resolution failed");
          }
        }}
      />
    </>
  );
}
