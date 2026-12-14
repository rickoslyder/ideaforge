"use client";

import { useState, useRef, useEffect } from "react";
import { Sources } from "./sources";
import type { LocalAttachment } from "@/lib/local-db/schema";
import { Send, Square, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils/cn";

interface ChatInputProps {
  projectId: string;
  onSend: (message: string, context?: string) => void;
  onStop?: () => void;
  isLoading?: boolean;
  placeholder?: string;
  disabled?: boolean;
}

export function ChatInput({
  projectId,
  onSend,
  onStop,
  isLoading,
  placeholder = "Type your message...",
  disabled,
}: ChatInputProps) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<LocalAttachment[]>([]);
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(
        textareaRef.current.scrollHeight,
        200,
      )}px`;
    }
  }, [value]);

  function handleSubmit() {
    if (!value.trim() || isLoading || disabled) return;
    const context = selected
      .map(
        (a) => "Source " + (a.sourceUrl || a.name) + "\n" + a.extractedContent,
      )
      .join("\n\n");
    onSend(value.trim(), context);
    setExpanded(false);
    setSelected([]);
    setValue("");
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div className="border-t bg-background p-4">
      {expanded && (
        <Sources
          projectId={projectId}
          selected={selected}
          onChange={setSelected}
        />
      )}
      {selected.length > 0 && (
        <div>{selected.length} excerpts will be sent with this message</div>
      )}
      <div className="relative flex items-end gap-2 max-w-4xl mx-auto">
        <div className="relative flex-1">
          <Textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            disabled={disabled || isLoading}
            className={cn(
              "min-h-[44px] max-h-[200px] resize-none pr-12",
              "scrollbar-thin scrollbar-thumb-muted-foreground/20",
            )}
            rows={1}
          />
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-1 bottom-1 h-8 w-8"
            disabled={isLoading || disabled}
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            title="Project sources"
            aria-label="Project sources"
          >
            <Paperclip className="h-4 w-4 text-muted-foreground" />
          </Button>
        </div>

        {isLoading ? (
          <Button
            variant="destructive"
            size="icon"
            onClick={onStop}
            className="h-11 w-11 shrink-0"
          >
            <Square className="h-4 w-4" />
          </Button>
        ) : (
          <Button
            onClick={handleSubmit}
            disabled={!value.trim() || disabled}
            size="icon"
            className="h-11 w-11 shrink-0"
          >
            <Send className="h-4 w-4" />
          </Button>
        )}
      </div>

      <p className="text-xs text-muted-foreground text-center mt-2">
        Press Enter to send, Shift+Enter for new line
      </p>
    </div>
  );
}
