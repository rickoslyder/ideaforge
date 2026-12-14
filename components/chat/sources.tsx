"use client";
import { useState } from "react";
import {
  createLocalAttachment,
  deleteLocalAttachment,
  useLocalAttachments,
} from "@/lib/local-db/hooks";
import type { LocalAttachment } from "@/lib/local-db/schema";

export function Sources({
  projectId,
  selected,
  onChange,
}: {
  projectId: string;
  selected: LocalAttachment[];
  onChange: (x: LocalAttachment[]) => void;
}) {
  const items = useLocalAttachments(projectId);
  const [url, setUrl] = useState(""),
    [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  async function extract(file?: File) {
    if (busy) return;
    setBusy(true);
    setStatus("Extracting…");
    try {
      const form = new FormData();
      if (file) form.append("file", file);
      const source = file ? undefined : new URL(url).href;
      const r = await fetch(file ? "/api/extract/file" : "/api/extract/url", {
        method: "POST",
        body: file ? form : JSON.stringify({ url: source }),
        headers: file ? {} : { "Content-Type": "application/json" },
      });
      if (!r.ok)
        throw Error(
          "Extraction failed. Check the source or try a smaller document.",
        );
      const data = await r.json();
      if (typeof data.content !== "string" || !data.content.trim())
        throw Error("No readable text");
      if (data.content.length > 250000)
        throw Error("Choose a shorter file (250,000 characters maximum).");
      await createLocalAttachment(projectId, {
        type: file ? "file" : "url",
        name: file?.name || data.title || source,
        sourceUrl: source,
        originalFilename: file?.name,
        mimeType: file?.type,
        sizeBytes: file?.size,
        extractedContent: data.content,
        extractionStatus: "completed",
      });
      setUrl("");
      setStatus("Saved. Select excerpts to include them in your next message.");
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not save source");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="p-3 text-sm space-y-3 border rounded-md max-h-64 overflow-auto mb-2">
      <p>
        Source text syncs with this project. Select and edit excerpts for the
        next prompt only.
      </p>
      <input
        type="file"
        aria-label="Extract document"
        disabled={busy}
        accept=".pdf,.docx,.txt,.md"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void extract(f);
          e.target.value = "";
        }}
      />
      <div className="flex gap-2">
        <input
          className="flex-1 border rounded p-1 bg-background"
          type="url"
          placeholder="https://…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button type="button" disabled={busy || !url} onClick={() => extract()}>
          Extract URL
        </button>
      </div>
      <p role="status">{status}</p>
      {items.map((item) => {
        const excerpt = selected.find((a) => a.localId === item.localId);
        const others = selected.filter((a) => a.localId !== item.localId);
        return (
          <div key={item.localId} className="border-t pt-2">
            <label>
              <input
                type="checkbox"
                checked={!!excerpt}
                onChange={(e) =>
                  onChange(
                    e.target.checked
                      ? [
                          ...others,
                          {
                            ...item,
                            extractedContent: item.extractedContent?.slice(
                              0,
                              12000,
                            ),
                          },
                        ]
                      : others,
                  )
                }
              />{" "}
              {item.name}
            </label>
            <button
              className="float-right"
              onClick={async () => {
                if (confirm("Remove this source from the project?")) {
                  await deleteLocalAttachment(item.localId);
                  onChange(others);
                }
              }}
            >
              Remove
            </button>
            <details>
              <summary>
                Preview · {item.extractedContent?.length} characters
              </summary>
              <p className="whitespace-pre-wrap">
                {item.sourceUrl || item.originalFilename} ·{" "}
                {new Date(item.createdAt).toLocaleString()}
                {"\n"}
                {item.extractedContent}
              </p>
            </details>
            {excerpt && (
              <label>
                Excerpt to send · up to 12,000 characters
                <textarea
                  className="w-full border rounded bg-background"
                  maxLength={12000}
                  value={excerpt.extractedContent}
                  onChange={(e) =>
                    onChange([
                      ...others,
                      { ...excerpt, extractedContent: e.target.value },
                    ])
                  }
                />
              </label>
            )}
          </div>
        );
      })}
    </div>
  );
}
