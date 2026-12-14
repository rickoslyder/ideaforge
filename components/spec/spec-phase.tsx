"use client";

import { ComparisonContainer } from "@/components/comparison/comparison-container";
import { useLocalProject, updateLocalProject } from "@/lib/local-db/hooks";
import { archive, revision, type Source } from "@/lib/implementation";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Settings, FileText, ArrowRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ChatInterface } from "@/components/chat/chat-interface";
import { MarkdownPreview } from "./markdown-preview";
import { useChat } from "@/hooks/use-chat";
import { useProject } from "@/hooks/use-project";
import { useSpecConfig } from "@/hooks/use-spec-config";
import { useModelConfig } from "@/hooks/use-model-config";
import { getFullSpecPrompt } from "@/prompts/spec-phase";
import { toast } from "@/hooks/use-toast";

interface SpecPhaseProps {
  projectId: string;
  projectName: string;
  projectRequest?: string;
  initialSpec?: string | null;
}

export function SpecPhase({
  projectId,
  projectName,
  projectRequest,
  initialSpec,
}: SpecPhaseProps) {
  const router = useRouter();
  const { advanceToPhase, savePhaseContent } = useProject(projectId);
  const { config, getEnabledSections } = useSpecConfig(projectId);
  const { getModelForPhase } = useModelConfig();
  const [generatedSpec, setGeneratedSpec] = useState<string>(initialSpec || "");
  const [activeTab, setActiveTab] = useState<"chat" | "preview" | "compare">(
    initialSpec ? "preview" : "chat",
  );
  const [isSaving, setIsSaving] = useState(false);

  const project = useLocalProject(projectId);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (!dirty) setGeneratedSpec(initialSpec || "");
  }, [initialSpec, dirty]);
  async function merge(content: string, sources: Source[]) {
    if (
      !project ||
      (project.requestContent || project.initialIdea) !== projectRequest
    )
      throw Error("Request changed. Reopen comparison.");
    const next = {
      ...project,
      specContent: content,
      specConfig: {
        sections: [],
        ...project.specConfig,
        handoff: { ...project.specConfig?.handoff, sources },
      },
    };
    const handoff = archive(
      next.specConfig.handoff,
      revision(next, "Merged specification"),
    );
    await updateLocalProject(
      projectId,
      { specContent: content, specConfig: { ...next.specConfig, handoff } },
      project,
    );
    setGeneratedSpec(content);
    setDirty(false);
    setActiveTab("preview");
  }
  const systemPrompt = projectRequest
    ? getFullSpecPrompt(
        projectRequest,
        getEnabledSections(),
        config.customInstructions,
      )
    : undefined;
  const model = getModelForPhase("spec");

  const { messages, streamingMessage, isLoading, error, sendMessage, stop } =
    useChat({
      projectId,
      phase: "spec",
      systemPrompt,
      model,
      maxTokens: 32768, // Specs can be very long, need lots of tokens
      onMessage: async (message) => {
        if (message.role === "assistant") {
          setGeneratedSpec(message.content);
          // Auto-save spec content after generation
          try {
            await savePhaseContent("spec", message.content);
          } catch (err) {
            console.error("Failed to auto-save spec:", err);
          }
        }
      },
    });

  function handleGenerate() {
    if (!projectRequest) {
      router.push(`/projects/${projectId}/request`);
      return;
    }
    sendMessage("Generate the complete specification document.");
  }

  async function handleProceedToPlan() {
    if (!generatedSpec) {
      toast({
        title: "No specification",
        description: "Please generate a specification first",
        variant: "destructive",
      });
      return;
    }

    setIsSaving(true);
    try {
      // Save spec content and advance to plan phase
      await advanceToPhase("plan", generatedSpec);
      toast({
        title: "Specification saved",
        description: "Moving to plan phase",
      });
      router.push(`/projects/${projectId}/plan`);
    } catch (error) {
      console.error("Failed to save spec:", error);
      toast({
        title: "Error saving specification",
        description: "Please try again",
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  }

  const hasSpec = generatedSpec.length > 0;

  return (
    <div className="h-full flex flex-col">
      <div className="border-b px-4 py-3 flex flex-wrap gap-2 items-center justify-between">
        <div className="flex items-center gap-4">
          <Tabs
            value={activeTab}
            onValueChange={(v) =>
              setActiveTab(v as "chat" | "preview" | "compare")
            }
          >
            <TabsList>
              <TabsTrigger value="chat">Chat</TabsTrigger>
              <TabsTrigger
                value="compare"
                disabled={!projectRequest || dirty || isLoading}
              >
                Compare
              </TabsTrigger>
              <TabsTrigger value="preview" disabled={!hasSpec}>
                Preview
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => router.push(`/projects/${projectId}/spec/configure`)}
          >
            <Settings className="mr-2 h-4 w-4" />
            Configure
          </Button>
          {dirty && (
            <Button
              size="sm"
              onClick={async () => {
                try {
                  await savePhaseContent("spec", generatedSpec);
                  setDirty(false);
                } catch {
                  toast({
                    title: "Could not save your changes",
                    variant: "destructive",
                  });
                }
              }}
            >
              Save edits
            </Button>
          )}
          {hasSpec && (
            <Button size="sm" onClick={handleProceedToPlan} disabled={isSaving}>
              {isSaving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  Proceed to Plan
                  <ArrowRight className="ml-2 h-4 w-4" />
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-hidden">
        {activeTab === "compare" ? (
          <div className="h-full overflow-auto p-4">
            <ComparisonContainer
              key={JSON.stringify([projectId, systemPrompt, initialSpec])}
              prompt="Generate the complete specification document."
              systemPrompt={systemPrompt}
              onMerge={merge}
            />
          </div>
        ) : activeTab === "chat" ? (
          !projectRequest ? (
            <div className="h-full flex items-center justify-center">
              <Card className="max-w-md">
                <CardHeader>
                  <CardTitle>No Request Found</CardTitle>
                  <CardDescription>
                    You need to complete the Request phase before generating a
                    specification.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button
                    onClick={() =>
                      router.push(`/projects/${projectId}/request`)
                    }
                    className="w-full"
                  >
                    Go to Request Phase
                  </Button>
                </CardContent>
              </Card>
            </div>
          ) : messages.length === 0 && !streamingMessage ? (
            <div className="h-full flex items-center justify-center">
              <Card className="max-w-md">
                <CardHeader>
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 mb-4">
                    <FileText className="h-6 w-6 text-primary" />
                  </div>
                  <CardTitle>Generate Specification</CardTitle>
                  <CardDescription>
                    Ready to generate your technical specification based on your
                    project request.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="text-sm text-muted-foreground">
                    <strong>{getEnabledSections().length}</strong> sections will
                    be generated
                  </div>
                  <Button onClick={handleGenerate} className="w-full">
                    Generate Specification
                  </Button>
                </CardContent>
              </Card>
            </div>
          ) : (
            <ChatInterface
              projectId={projectId}
              messages={messages}
              streamingMessage={streamingMessage}
              isLoading={isLoading}
              error={error}
              phase="spec"
              projectName={projectName}
              onSend={sendMessage}
              onStop={stop}
              placeholder="Ask questions about the specification or request changes..."
            />
          )
        ) : (
          <div className="h-full p-4 overflow-auto">
            <MarkdownPreview
              content={generatedSpec}
              editable
              onChange={(v) => {
                setGeneratedSpec(v);
                setDirty(true);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
