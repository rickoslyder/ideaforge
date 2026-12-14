"use client";

import { sections, type Source } from "@/lib/implementation";
import { useComparisonStore } from "@/stores/comparison-store";
import { useState, useEffect } from "react";
import { Play, Square, RefreshCw, Columns, Grid3X3 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ModelSelector } from "./model-selector";
import { CostEstimate } from "./cost-estimate";
import { ComparisonGrid } from "./comparison-grid";
import { useComparison } from "@/hooks/use-comparison";
import { useParallelChat } from "@/hooks/use-parallel-chat";
import type { ComparisonMode } from "@/types/comparison";

interface ComparisonContainerProps {
  prompt: string;
  systemPrompt?: string;
  apiEndpoint?: string;
  onMerge: (content: string, sources: Source[]) => Promise<void>;
  className?: string;
}

export function ComparisonContainer({
  prompt,
  systemPrompt,
  apiEndpoint = "/api/llm/chat",
  onMerge,
  className,
}: ComparisonContainerProps) {
  const [selectedOutputId, setSelectedOutputId] = useState<string | null>(null);

  const {
    selectedModels,
    columns,
    mode,
    setMode,
    removeModel,
    isAnyStreaming,
  } = useComparison();

  const { startParallelStreams, stopAllStreams } = useParallelChat();

  const [picked, setPicked] = useState<
    (Source & { content: string; key: string })[]
  >([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    useComparisonStore.getState().clearColumns();
    return () => useComparisonStore.getState().clearColumns();
  }, []);
  const alternatives = selectedModels.flatMap((m) => {
    const col = columns[m.id];
    return col?.streamState === "completed"
      ? sections(col.content).map((part) => ({
          ...part,
          model: m.model,
          key: m.id + "-" + part.start,
        }))
      : [];
  });
  const chosen = picked.filter((p) =>
    alternatives.some((a) => a.key === p.key),
  );
  const merged = chosen.map((s) => s.content.trim()).join("\n\n");
  async function save() {
    setSaving(true);
    setError("");
    try {
      await onMerge(
        merged,
        chosen.map(({ heading, model }) => ({ heading, model })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Merge failed");
    } finally {
      setSaving(false);
    }
  }
  const handleGenerate = () => {
    setPicked([]);
    setSelectedOutputId(null);
    setError("");
    startParallelStreams(prompt, systemPrompt, apiEndpoint);
  };

  const handleStop = () => {
    stopAllStreams();
  };

  const handleSelectOutput = (modelId: string) => {
    setSelectedOutputId(modelId);
    const column = columns[modelId];
    if (column?.streamState === "completed") {
      setPicked(alternatives.filter((s) => s.key === modelId + "-" + s.start));
    }
  };

  const toggleMode = () => {
    const modes: ComparisonMode[] = ["side-by-side", "grid", "sequential"];
    const currentIndex = modes.indexOf(mode);
    const nextMode = modes[(currentIndex + 1) % modes.length];
    setMode(nextMode);
  };

  return (
    <Card className={cn("w-full", className)}>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-lg">Model Comparison</CardTitle>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={toggleMode}
              title={`Current: ${mode}`}
            >
              {mode === "grid" ? (
                <Grid3X3 className="h-4 w-4" />
              ) : (
                <Columns className="h-4 w-4" />
              )}
            </Button>

            {isAnyStreaming ? (
              <Button variant="destructive" size="sm" onClick={handleStop}>
                <Square className="h-4 w-4 mr-1" />
                Stop
              </Button>
            ) : (
              <Button
                variant="default"
                size="sm"
                onClick={handleGenerate}
                disabled={selectedModels.length === 0 || !prompt}
              >
                <Play className="h-4 w-4 mr-1" />
                Generate
              </Button>
            )}

            <Button
              variant="outline"
              size="sm"
              onClick={handleGenerate}
              disabled={
                isAnyStreaming || selectedModels.length === 0 || !prompt
              }
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <ModelSelector />
        {!!selectedModels.length && (
          <CostEstimate
            taskType="spec"
            models={selectedModels.map((m) => m.model)}
            prompt={(systemPrompt || "") + prompt}
            actualUsage={Object.fromEntries(
              selectedModels.flatMap((m) => {
                const c = columns[m.id];
                return c?.inputTokens != null && c.outputTokens != null
                  ? [
                      [
                        m.model,
                        {
                          inputTokens: c.inputTokens,
                          outputTokens: c.outputTokens,
                        },
                      ],
                    ]
                  : [];
              }),
            )}
          />
        )}

        <ComparisonGrid
          models={selectedModels}
          columns={columns}
          selectedModelId={selectedOutputId || undefined}
          onSelectModel={handleSelectOutput}
          onRemoveModel={removeModel}
        />
        {!!alternatives.length && !isAnyStreaming && (
          <div className="space-y-3">
            <h3 className="font-semibold">Build a specification</h3>
            <p className="text-sm">
              Select sections in the order you want them to appear, or choose
              one complete response above. Saving replaces the specification and
              keeps the previous version in Handoff.
            </p>
            {alternatives.map((part) => (
              <label key={part.key} className="block text-sm">
                <input
                  type="checkbox"
                  checked={chosen.some((p) => p.key === part.key)}
                  onChange={(e) =>
                    setPicked(
                      e.target.checked
                        ? [...chosen, part]
                        : chosen.filter((p) => p.key !== part.key),
                    )
                  }
                />{" "}
                {part.heading} · {part.model}
              </label>
            ))}
            {!!merged && (
              <>
                <pre className="whitespace-pre-wrap max-h-80 overflow-auto border rounded-md p-3">
                  {merged}
                </pre>
                <Button disabled={saving} onClick={save}>
                  Save merged specification
                </Button>
              </>
            )}
            {error && <p role="alert">{error}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
