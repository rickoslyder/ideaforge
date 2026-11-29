import { FILE_EXTRACTION_POLICY } from "@/lib/state/security-policy";

export interface PdfExtractionResult {
  success: boolean;
  content?: string;
  pageCount?: number;
  error?: string;
}

interface PdfData {
  text: string;
  numpages: number;
}

type PdfParseFn = (buffer: Buffer) => Promise<PdfData>;

function resolvePdfParseFn(mod: unknown): PdfParseFn {
  if (typeof mod === "function") {
    return mod as PdfParseFn;
  }
  if (mod && typeof mod === "object" && "default" in mod) {
    const defaultExport = (mod as { default?: unknown }).default;
    if (typeof defaultExport === "function") {
      return defaultExport as PdfParseFn;
    }
  }
  throw new Error("PDF parser module did not export a callable function");
}

function hasPdfSignature(buffer: Buffer): boolean {
  const header = buffer.subarray(0, Math.min(buffer.byteLength, 1024)).toString("latin1");
  return header.includes("%PDF-");
}

export async function extractPdfContent(
  buffer: Buffer
): Promise<PdfExtractionResult> {
  try {
    if (buffer.byteLength === 0) {
      return { success: false, error: "PDF file is empty" };
    }
    if (buffer.byteLength > FILE_EXTRACTION_POLICY.pdf.maxBytes) {
      return { success: false, error: "PDF file exceeds maximum allowed size" };
    }
    if (!hasPdfSignature(buffer)) {
      return { success: false, error: "Invalid PDF file signature" };
    }

    const pdfParseModule: unknown = await import("pdf-parse");
    const pdfParse = resolvePdfParseFn(pdfParseModule);
    const data = await pdfParse(buffer);

    return {
      success: true,
      content: data.text.trim(),
      pageCount: data.numpages,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to parse PDF",
    };
  }
}
