import JSZip from "jszip";
import mammoth from "mammoth";
import {
  ARCHIVE_BOMB_LIMITS,
  FILE_EXTRACTION_POLICY,
} from "@/lib/state/security-policy";

export interface DocxExtractionResult {
  success: boolean;
  content?: string;
  messages?: string[];
  error?: string;
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

function hasZipSignature(buffer: Buffer): boolean {
  if (buffer.byteLength < ZIP_MAGIC.length) return false;
  return (
    buffer[0] === ZIP_MAGIC[0] &&
    buffer[1] === ZIP_MAGIC[1] &&
    buffer[2] === ZIP_MAGIC[2] &&
    buffer[3] === ZIP_MAGIC[3]
  );
}

/**
 * Stream-inspect a DOCX ZIP container to defend against zip bombs, excessive entry counts,
 * path-traversal entries, and XXE/DOCTYPE XML bombs before invoking mammoth.
 */
export async function validateDocxArchiveSafety(buffer: Buffer): Promise<void> {
  if (buffer.byteLength === 0) {
    throw new Error("DOCX file is empty");
  }
  if (buffer.byteLength > FILE_EXTRACTION_POLICY.docx.maxBytes) {
    throw new Error("DOCX file exceeds maximum allowed size");
  }
  if (!hasZipSignature(buffer)) {
    throw new Error("Invalid DOCX archive signature");
  }

  const zip = await JSZip.loadAsync(buffer);
  const entryNames = Object.keys(zip.files);

  if (entryNames.length === 0) {
    throw new Error("DOCX archive contains no entries");
  }
  if (entryNames.length > ARCHIVE_BOMB_LIMITS.maxEntries) {
    throw new Error(
      `DOCX archive exceeds maximum entry limit (${ARCHIVE_BOMB_LIMITS.maxEntries})`
    );
  }

  let totalUncompressed = 0;
  const compressedFloor = Math.max(buffer.byteLength, 1);

  for (const name of entryNames) {
    if (name.includes("..") || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
      throw new Error("DOCX archive contains unsafe entry path");
    }

    const entry = zip.files[name];
    if (!entry || entry.dir) continue;

    const isXml = name.toLowerCase().endsWith(".xml") || name.toLowerCase().endsWith(".rels");
    let entryBytes = 0;
    let xmlPrefix = "";

    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream("nodebuffer");
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        stream.pause();
        if ("destroy" in stream && typeof (stream as { destroy?: () => void }).destroy === "function") {
          (stream as { destroy: () => void }).destroy();
        }
        reject(err);
      };

      stream.on("data", (chunk: Buffer) => {
        entryBytes += chunk.byteLength;
        totalUncompressed += chunk.byteLength;

        if (isXml && entryBytes > ARCHIVE_BOMB_LIMITS.maxSingleXmlBytes) {
          fail(new Error("DOCX XML entry exceeds maximum size limit"));
          return;
        }
        if (totalUncompressed > ARCHIVE_BOMB_LIMITS.maxUncompressedBytes) {
          fail(new Error("DOCX uncompressed content exceeds safety limit"));
          return;
        }
        if (
          totalUncompressed > 1024 * 1024 &&
          totalUncompressed / compressedFloor > ARCHIVE_BOMB_LIMITS.maxCompressionRatio
        ) {
          fail(new Error("DOCX compression ratio exceeds zip-bomb safety threshold"));
          return;
        }

        if (isXml && xmlPrefix.length < 4096) {
          xmlPrefix += chunk.toString("utf8", 0, Math.min(chunk.byteLength, 4096 - xmlPrefix.length));
          if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xmlPrefix)) {
            fail(new Error("DOCX XML contains forbidden DOCTYPE/ENTITY declaration"));
            return;
          }
        }
      });

      stream.on("error", (err: Error) => fail(err));
      stream.on("end", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    });
  }
}

export async function extractDocxContent(
  buffer: Buffer
): Promise<DocxExtractionResult> {
  try {
    await validateDocxArchiveSafety(buffer);
    const result = await mammoth.extractRawText({ buffer });

    return {
      success: true,
      content: result.value.trim(),
      messages: result.messages.map((m) => m.message),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to parse DOCX",
    };
  }
}
