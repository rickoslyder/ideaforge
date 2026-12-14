"use client";

import { opportunities } from "@/lib/opportunities";
import { useState, useMemo } from "react";
import Link from "next/link";
import {
  Inbox,
  ArrowRight,
  Trash2,
  ExternalLink,
  Clock,
  Globe,
  FileText,
  Loader2,
  CheckCircle2,
  FolderOpen,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCaptures, type ConvertedCapture } from "@/hooks/use-captures";
import type { QuickCapture } from "@/lib/db/types";
import { sanitizeSafeHref } from "@/lib/primitives/url-safety";

function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function getSourceIcon(sourceType: string) {
  switch (sourceType) {
    case "extension":
      return <Globe className="h-3 w-3" />;
    case "pwa":
      return <FileText className="h-3 w-3" />;
    default:
      return <FileText className="h-3 w-3" />;
  }
}

function InboxCaptureCard({
  capture,
  onConvert,
  onDelete,
  isConverting,
  isDeleting,
}: {
  capture: QuickCapture;
  onConvert: () => void;
  onDelete: () => void;
  isConverting: boolean;
  isDeleting: boolean;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1 min-w-0">
            <CardTitle className="text-lg truncate">{capture.title}</CardTitle>
            <CardDescription className="flex items-center gap-2 mt-1">
              <Clock className="h-3 w-3" />
              {formatDate(capture.created_at)}
              <Badge variant="secondary" className="text-xs">
                {getSourceIcon(capture.source_type)}
                <span className="ml-1">{capture.source_type}</span>
              </Badge>
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button size="sm" onClick={onConvert} disabled={isConverting}>
              {isConverting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <ArrowRight className="h-4 w-4 mr-1" />
                  Convert to Project
                </>
              )}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              onClick={onDelete}
              disabled={isDeleting}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0 space-y-2">
        {capture.idea && (
          <p className="text-sm text-muted-foreground line-clamp-3">
            {capture.idea}
          </p>
        )}
        {capture.selected_text && (
          <div className="text-sm bg-muted/50 p-2 rounded-md border-l-2 border-primary/30">
            <p className="text-muted-foreground line-clamp-2">
              &ldquo;{capture.selected_text}&rdquo;
            </p>
          </div>
        )}
        {capture.source_url && sanitizeSafeHref(capture.source_url) && (
          <a
            href={sanitizeSafeHref(capture.source_url) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ExternalLink className="h-3 w-3" />
            {capture.source_title || capture.source_url}
          </a>
        )}
        {capture.tags && capture.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {capture.tags.map((tag, i) => (
              <Badge key={i} variant="outline" className="text-xs">
                {tag}
              </Badge>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ConvertedCaptureCard({ capture }: { capture: ConvertedCapture }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1 min-w-0">
            <CardTitle className="text-lg truncate">{capture.title}</CardTitle>
            <CardDescription className="flex items-center gap-2 mt-1">
              <CheckCircle2 className="h-3 w-3 text-green-500" />
              Converted{" "}
              {capture.converted_at && formatDate(capture.converted_at)}
              <Badge variant="secondary" className="text-xs">
                {getSourceIcon(capture.source_type)}
                <span className="ml-1">{capture.source_type}</span>
              </Badge>
            </CardDescription>
          </div>
          {capture.project && (
            <Link href={`/projects/${capture.project.local_id}/request`}>
              <Button size="sm" variant="outline">
                <FolderOpen className="h-4 w-4 mr-1" />
                Open Project
              </Button>
            </Link>
          )}
        </div>
      </CardHeader>
      <CardContent className="pt-0 space-y-2">
        {capture.project && (
          <div className="text-sm">
            <span className="text-muted-foreground">Project: </span>
            <Link
              href={`/projects/${capture.project.local_id}/request`}
              className="text-primary hover:underline"
            >
              {capture.project.name}
            </Link>
          </div>
        )}
        {capture.idea && (
          <p className="text-sm text-muted-foreground line-clamp-2">
            {capture.idea}
          </p>
        )}
        {capture.source_url && sanitizeSafeHref(capture.source_url) && (
          <a
            href={sanitizeSafeHref(capture.source_url) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ExternalLink className="h-3 w-3" />
            {capture.source_title || capture.source_url}
          </a>
        )}
      </CardContent>
    </Card>
  );
}

export default function CapturesPage() {
  const {
    captures,
    convertedCaptures,
    isLoading,
    isLoadingConverted,
    deleteCapture,
    convertToProject,
  } = useCaptures();
  const ranked = useMemo(() => opportunities(captures), [captures]);
  const [converting, setConverting] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const handleConvert = async (id: string) => {
    setConverting(id);
    try {
      await convertToProject(id);
    } catch (error) {
      console.error("Failed to convert:", error);
    } finally {
      setConverting(null);
    }
  };

  const handleDelete = async (id: string) => {
    setDeleting(id);
    try {
      await deleteCapture(id);
    } catch (error) {
      console.error("Failed to delete:", error);
    } finally {
      setDeleting(null);
      setConfirmDelete(null);
    }
  };

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-3xl font-bold flex items-center gap-3">
          <Inbox className="h-8 w-8" />
          Captures
        </h1>
        <p className="text-muted-foreground mt-1">
          Quick ideas captured for later development
        </p>
      </div>

      <Tabs defaultValue="inbox" className="w-full">
        <TabsList className="flex flex-wrap h-auto w-fit">
          <TabsTrigger value="opportunities">Opportunities</TabsTrigger>
          <TabsTrigger value="inbox" className="gap-2">
            <Inbox className="h-4 w-4" />
            Inbox
            {captures.length > 0 && (
              <Badge variant="secondary" className="ml-1">
                {captures.length}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="converted" className="gap-2">
            <CheckCircle2 className="h-4 w-4" />
            Converted
            {convertedCaptures.length > 0 && (
              <Badge variant="secondary" className="ml-1">
                {convertedCaptures.length}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="opportunities" className="mt-6 grid gap-5">
          <Link className="font-medium underline" href="/frontier">
            Review new capabilities against project constraints
          </Link>
          <p className="text-sm text-muted-foreground">
            Repeated topics in your inbox, ranked by related captures and
            distinct source URLs. A shared tag or two shared terms count as a
            match.
          </p>
          {!ranked.some((r) => r.related.length > 0) && (
            <p>
              No repeated topics yet. Add tags when capturing related ideas.
            </p>
          )}
          {ranked
            .filter((r) => r.related.length)
            .map(({ capture, related, sources, topics }) => (
              <section key={capture.id} className="space-y-2">
                <h3 className="font-medium">{topics.join(" · ")}</h3>
                <details>
                  <summary className="cursor-pointer text-sm">
                    {related.length} related captures · {sources} distinct
                    source URLs
                  </summary>
                  <ul className="list-disc ml-5 text-sm">
                    {related.map((item) => (
                      <li key={item.id}>{item.title}</li>
                    ))}
                  </ul>
                </details>
                <InboxCaptureCard
                  capture={capture}
                  onConvert={() => handleConvert(capture.id)}
                  onDelete={() => setConfirmDelete(capture.id)}
                  isConverting={converting === capture.id}
                  isDeleting={deleting === capture.id}
                />
              </section>
            ))}
        </TabsContent>
        <TabsContent value="inbox" className="mt-6">
          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : captures.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center">
                <Inbox className="h-12 w-12 mx-auto text-muted-foreground/50 mb-4" />
                <h3 className="text-lg font-medium mb-2">No captures yet</h3>
                <p className="text-sm text-muted-foreground mb-4">
                  Use the Quick Capture API or browser extension to send ideas
                  here.
                </p>
                <Link href="/settings/tokens">
                  <Button variant="outline">
                    Set up API Token
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </Button>
                </Link>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4">
              {captures.map((capture) => (
                <InboxCaptureCard
                  key={capture.id}
                  capture={capture}
                  onConvert={() => handleConvert(capture.id)}
                  onDelete={() => setConfirmDelete(capture.id)}
                  isConverting={converting === capture.id}
                  isDeleting={deleting === capture.id}
                />
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="converted" className="mt-6">
          {isLoadingConverted ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : convertedCaptures.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center">
                <CheckCircle2 className="h-12 w-12 mx-auto text-muted-foreground/50 mb-4" />
                <h3 className="text-lg font-medium mb-2">
                  No converted captures
                </h3>
                <p className="text-sm text-muted-foreground">
                  Captures that you convert to projects will appear here with
                  links to their projects.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4">
              {convertedCaptures.map((capture) => (
                <ConvertedCaptureCard key={capture.id} capture={capture} />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <AlertDialog
        open={!!confirmDelete}
        onOpenChange={() => setConfirmDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Capture?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete this capture. This action cannot be
              undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => confirmDelete && handleDelete(confirmDelete)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
