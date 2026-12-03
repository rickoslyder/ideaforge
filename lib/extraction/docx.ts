import zlib from "node:zlib";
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

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_MAX_COMMENT_LENGTH = 65535;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const INFLATE_INPUT_SLICE_BYTES = 4096;
const XML_OVERLAP_CHARS = 64;
const FORBIDDEN_XML_DECL_RE = /<!(?:DOCTYPE|ENTITY)\b/i;

interface ZipEntryMeta {
  name: string;
  isDir: boolean;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  dataStart: number;
  dataEnd: number;
}

function hasZipSignature(buffer: Buffer): boolean {
  if (buffer.byteLength < 4) return false;
  return buffer.readUInt32LE(0) === ZIP_LOCAL_HEADER_SIG;
}

function isUnsafeEntryName(name: string): boolean {
  if (!name || name.includes("\0")) return true;
  if (name.startsWith("/") || name.includes("\\")) return true;
  if (/^[a-zA-Z]:/.test(name)) return true;
  const segments = name.split("/");
  return segments.some((seg) => seg === "..");
}

function isXmlEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".xml") || lower.endsWith(".rels");
}

function parseZipDirectory(buffer: Buffer): ZipEntryMeta[] {
  if (buffer.byteLength < ZIP_EOCD_MIN_SIZE) {
    throw new Error("Invalid DOCX archive: truncated ZIP container");
  }

  // Locate End of Central Directory (EOCD) scanning backwards
  const minEocdOffset = Math.max(
    0,
    buffer.byteLength - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT_LENGTH
  );
  let eocdOffset = -1;
  for (let pos = buffer.byteLength - ZIP_EOCD_MIN_SIZE; pos >= minEocdOffset; pos--) {
    if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + ZIP_EOCD_MIN_SIZE + commentLen === buffer.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }

  if (eocdOffset < 0) {
    throw new Error("Invalid DOCX archive: missing ZIP central directory");
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDiskNumber !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Multi-disk or ZIP64 DOCX archives are not supported");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 DOCX archives are not supported");
  }
  if (totalEntries === 0) {
    throw new Error("DOCX archive contains no entries");
  }
  if (totalEntries > ARCHIVE_BOMB_LIMITS.maxEntries) {
    throw new Error(
      `DOCX archive exceeds maximum entry limit (${ARCHIVE_BOMB_LIMITS.maxEntries})`
    );
  }

  const cdEnd = cdOffset + cdSize;
  if (cdOffset > eocdOffset || cdEnd > eocdOffset) {
    throw new Error("Invalid DOCX archive: central directory out of bounds");
  }

  const entries: ZipEntryMeta[] = [];
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdEnd) {
      throw new Error("Invalid DOCX archive: truncated central directory header");
    }
    if (buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_HEADER_SIG) {
      throw new Error("Invalid DOCX archive: corrupt central directory entry");
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    if ((flags & 0x1) !== 0) {
      throw new Error("Encrypted DOCX archives are not supported");
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + fileNameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw new Error("Invalid DOCX archive: central directory entry overflows bounds");
    }

    const name = buffer.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
    if (isUnsafeEntryName(name)) {
      throw new Error("DOCX archive contains unsafe entry path");
    }

    if (
      compressionMethod !== ZIP_METHOD_STORE &&
      compressionMethod !== ZIP_METHOD_DEFLATE
    ) {
      throw new Error(`Unsupported DOCX ZIP compression method (${compressionMethod})`);
    }

    // Validate matching Local File Header to prevent parser-differential attacks
    if (localHeaderOffset + 30 > eocdOffset) {
      throw new Error("Invalid DOCX archive: local file header out of bounds");
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_HEADER_SIG) {
      throw new Error("Invalid DOCX archive: corrupt local file header");
    }

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const localNameStart = localHeaderOffset + 30;
    const localNameEnd = localNameStart + localNameLen;
    if (localNameEnd > eocdOffset) {
      throw new Error("Invalid DOCX archive: local filename out of bounds");
    }
    const localName = buffer.subarray(localNameStart, localNameEnd).toString("utf8");
    if (localName !== name) {
      throw new Error("DOCX archive contains mismatched local/central entry names");
    }

    const dataStart = localNameEnd + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > dataEnd || dataEnd > eocdOffset) {
      throw new Error("Invalid DOCX archive: entry payload out of bounds");
    }

    const isDir = name.endsWith("/");
    entries.push({
      name,
      isDir,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      dataStart,
      dataEnd,
    });

    cursor = headerEnd;
  }

  return entries;
}

class IncrementalXmlScanner {
  private decoder: TextDecoder | null = null;
  private encodingInitialized = false;
  private tail = "";
  private pendingBomBytes: Buffer = Buffer.alloc(0);

  private initDecoder(sample: Buffer): Buffer {
    if (sample.byteLength >= 2) {
      // UTF-16 LE BOM (FF FE) or BOM-less UTF-16 LE XML ('<' 0x00)
      if (
        (sample[0] === 0xff && sample[1] === 0xfe) ||
        (sample[0] === 0x3c && sample[1] === 0x00)
      ) {
        this.decoder = new TextDecoder("utf-16le");
        this.encodingInitialized = true;
        return sample[0] === 0xff && sample[1] === 0xfe ? sample.subarray(2) : sample;
      }
      // UTF-16 BE BOM (FE FF) or BOM-less UTF-16 BE XML (0x00 '<')
      if (
        (sample[0] === 0xfe && sample[1] === 0xff) ||
        (sample[0] === 0x00 && sample[1] === 0x3c)
      ) {
        this.decoder = new TextDecoder("utf-16be");
        this.encodingInitialized = true;
        return sample[0] === 0xfe && sample[1] === 0xff ? sample.subarray(2) : sample;
      }
    }

    this.decoder = new TextDecoder("utf-8");
    this.encodingInitialized = true;
    return sample;
  }

  scanChunk(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;

    let data = chunk;
    if (!this.encodingInitialized) {
      const combined =
        this.pendingBomBytes.byteLength > 0
          ? Buffer.concat([this.pendingBomBytes, chunk])
          : chunk;
      if (combined.byteLength < 2) {
        this.pendingBomBytes = combined;
        return;
      }
      this.pendingBomBytes = Buffer.alloc(0);
      data = this.initDecoder(combined);
    }

    const decoded = this.decoder!.decode(data, { stream: true });
    if (!decoded) return;

    const windowText = this.tail + decoded;
    if (FORBIDDEN_XML_DECL_RE.test(windowText)) {
      throw new Error("DOCX XML contains forbidden DOCTYPE/ENTITY declaration");
    }
    this.tail =
      windowText.length > XML_OVERLAP_CHARS
        ? windowText.slice(-XML_OVERLAP_CHARS)
        : windowText;
  }

  finish(): void {
    if (!this.encodingInitialized) {
      if (this.pendingBomBytes.byteLength === 0) return;
      const data = this.initDecoder(this.pendingBomBytes);
      this.pendingBomBytes = Buffer.alloc(0);
      const decoded = this.decoder!.decode(data);
      if (FORBIDDEN_XML_DECL_RE.test(this.tail + decoded)) {
        throw new Error("DOCX XML contains forbidden DOCTYPE/ENTITY declaration");
      }
      return;
    }

    const flushed = this.decoder!.decode();
    if (flushed && FORBIDDEN_XML_DECL_RE.test(this.tail + flushed)) {
      throw new Error("DOCX XML contains forbidden DOCTYPE/ENTITY declaration");
    }
  }
}

function classifyLimitError(
  isXml: boolean,
  entryBytes: number,
  totalUncompressed: number,
  compressedFloor: number
): Error | null {
  if (isXml && entryBytes > ARCHIVE_BOMB_LIMITS.maxSingleXmlBytes) {
    return new Error("DOCX XML entry exceeds maximum size limit");
  }
  if (totalUncompressed > ARCHIVE_BOMB_LIMITS.maxUncompressedBytes) {
    return new Error("DOCX uncompressed content exceeds safety limit");
  }
  if (
    totalUncompressed > 1024 * 1024 &&
    totalUncompressed / compressedFloor > ARCHIVE_BOMB_LIMITS.maxCompressionRatio
  ) {
    return new Error("DOCX compression ratio exceeds zip-bomb safety threshold");
  }
  return null;
}

async function inspectDeflatedEntry(
  compressedPayload: Buffer,
  isXml: boolean,
  startingTotalUncompressed: number,
  compressedFloor: number
): Promise<number> {
  const remainingTotalBudget =
    ARCHIVE_BOMB_LIMITS.maxUncompressedBytes - startingTotalUncompressed;
  const maxTotalForRatio = Math.max(
    1024 * 1024,
    Math.floor(compressedFloor * ARCHIVE_BOMB_LIMITS.maxCompressionRatio)
  );
  const remainingRatioBudget = maxTotalForRatio - startingTotalUncompressed;

  const entryHardLimit = Math.min(
    remainingTotalBudget,
    remainingRatioBudget,
    isXml ? ARCHIVE_BOMB_LIMITS.maxSingleXmlBytes : ARCHIVE_BOMB_LIMITS.maxUncompressedBytes
  );

  if (entryHardLimit < 0) {
    const err = classifyLimitError(
      isXml,
      1,
      startingTotalUncompressed + 1,
      compressedFloor
    );
    throw err ?? new Error("DOCX uncompressed content exceeds safety limit");
  }

  let entryBytes = 0;
  let totalUncompressed = startingTotalUncompressed;
  const xmlScanner = isXml ? new IncrementalXmlScanner() : null;

  await new Promise<void>((resolve, reject) => {
    // Hard C-level zlib output cap + incremental chunk accounting
    const inflater = zlib.createInflateRaw({
      chunkSize: 16 * 1024,
      maxOutputLength: entryHardLimit + 1,
    });
    let settled = false;
    let offset = 0;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.removeAllListeners("data");
      inflater.removeAllListeners("drain");
      inflater.removeAllListeners("end");
      inflater.destroy();
      reject(err);
    };

    const feedNextSlice = () => {
      while (!settled && offset < compressedPayload.byteLength) {
        const nextEnd = Math.min(
          offset + INFLATE_INPUT_SLICE_BYTES,
          compressedPayload.byteLength
        );
        const slice = compressedPayload.subarray(offset, nextEnd);
        offset = nextEnd;
        const canContinue = inflater.write(slice);
        if (!canContinue) {
          return;
        }
      }
      if (!settled && offset >= compressedPayload.byteLength) {
        inflater.end();
      }
    };

    inflater.on("data", (chunk: Buffer) => {
      if (settled) return;
      entryBytes += chunk.byteLength;
      totalUncompressed += chunk.byteLength;

      const limitErr = classifyLimitError(
        isXml,
        entryBytes,
        totalUncompressed,
        compressedFloor
      );
      if (limitErr) {
        fail(limitErr);
        return;
      }

      if (xmlScanner) {
        try {
          xmlScanner.scanChunk(chunk);
        } catch (err) {
          fail(err instanceof Error ? err : new Error("DOCX XML validation failed"));
          return;
        }
      }
    });

    inflater.on("drain", () => {
      if (!settled) {
        feedNextSlice();
      }
    });

    inflater.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (err.code === "ERR_BUFFER_TOO_LARGE") {
        // Map C-level zlib maxOutputLength trip to the exact safety limit reason
        const mapped =
          classifyLimitError(
            isXml,
            entryHardLimit + 1,
            startingTotalUncompressed + entryHardLimit + 1,
            compressedFloor
          ) ?? new Error("DOCX uncompressed content exceeds safety limit");
        fail(mapped);
        return;
      }
      fail(new Error(`Invalid DOCX deflate stream: ${err.message}`));
    });

    inflater.on("end", () => {
      if (settled) return;
      try {
        xmlScanner?.finish();
      } catch (err) {
        fail(err instanceof Error ? err : new Error("DOCX XML validation failed"));
        return;
      }
      settled = true;
      resolve();
    });

    feedNextSlice();
  });

  return totalUncompressed;
}

/**
 * Inspect and stream-decompress a DOCX ZIP container using native `node:zlib`
 * (`createInflateRaw` with hard C-level `maxOutputLength` and incremental byte accounting)
 * to defend against zip bombs, excessive entry counts, path-traversal entries,
 * and XXE/DOCTYPE XML bombs across the ENTIRE XML entry before invoking mammoth.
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

  const entries = parseZipDirectory(buffer);
  let totalUncompressed = 0;
  const compressedFloor = Math.max(buffer.byteLength, 1);

  for (const entry of entries) {
    if (entry.isDir) continue;

    const isXml = isXmlEntry(entry.name);
    const payload = buffer.subarray(entry.dataStart, entry.dataEnd);

    if (entry.compressionMethod === ZIP_METHOD_STORE) {
      const entryBytes = payload.byteLength;
      totalUncompressed += entryBytes;
      const limitErr = classifyLimitError(
        isXml,
        entryBytes,
        totalUncompressed,
        compressedFloor
      );
      if (limitErr) {
        throw limitErr;
      }
      if (isXml) {
        const scanner = new IncrementalXmlScanner();
        scanner.scanChunk(payload);
        scanner.finish();
      }
    } else {
      totalUncompressed = await inspectDeflatedEntry(
        payload,
        isXml,
        totalUncompressed,
        compressedFloor
      );
    }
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
