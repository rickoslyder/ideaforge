import { FILE_EXTRACTION_POLICY } from "@/lib/state/security-policy";

export interface PdfExtractionResult {
  success: boolean;
  content?: string;
  pageCount?: number;
  error?: string;
}

interface PdfParseV1Data {
  text: string;
  numpages?: number;
}

type PdfParseV1Fn = (buffer: Buffer) => Promise<PdfParseV1Data>;

interface PdfParseV2TextResult {
  text: string;
  total?: number;
  pages?: ReadonlyArray<unknown>;
}

interface PdfParseV2Instance {
  getText: () => Promise<PdfParseV2TextResult>;
  destroy?: () => Promise<void>;
}

type PdfParseV2Constructor = new (options: {
  data: Buffer | Uint8Array;
}) => PdfParseV2Instance;

type ResolvedPdfParser =
  | { kind: "v2"; PDFParse: PdfParseV2Constructor }
  | { kind: "v1"; parse: PdfParseV1Fn };

function resolvePdfParser(mod: unknown): ResolvedPdfParser {
  // Primary: pdf-parse v2+ class API (`export class PDFParse`)
  if (mod && typeof mod === "object") {
    const obj = mod as {
      PDFParse?: unknown;
      default?: unknown;
    };

    if (typeof obj.PDFParse === "function") {
      return { kind: "v2", PDFParse: obj.PDFParse as PdfParseV2Constructor };
    }

    if (obj.default && typeof obj.default === "object") {
      const defObj = obj.default as { PDFParse?: unknown };
      if (typeof defObj.PDFParse === "function") {
        return { kind: "v2", PDFParse: defObj.PDFParse as PdfParseV2Constructor };
      }
    }

    // Fallback: pdf-parse v1 default function export (e.g. mocked in unit tests)
    if (typeof obj.default === "function") {
      return { kind: "v1", parse: obj.default as PdfParseV1Fn };
    }
  }

  // Fallback: direct v1 callable module export
  if (typeof mod === "function") {
    return { kind: "v1", parse: mod as PdfParseV1Fn };
  }

  throw new Error("PDF parser module did not export a supported PDFParse class or function");
}

function hasPdfSignature(buffer: Buffer): boolean {
  const header = buffer
    .subarray(0, Math.min(buffer.byteLength, 1024))
    .toString("latin1");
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
    const resolved = resolvePdfParser(pdfParseModule);

    if (resolved.kind === "v2") {
      const parser = new resolved.PDFParse({ data: buffer });
      try {
        const result = await parser.getText();
        return {
          success: true,
          content: (result.text ?? "").trim(),
          pageCount:
            typeof result.total === "number"
              ? result.total
              : result.pages?.length,
        };
      } finally {
        await parser.destroy?.().catch(() => undefined);
      }
    }

    const data = await resolved.parse(buffer);
    return {
      success: true,
      content: (data.text ?? "").trim(),
      pageCount: data.numpages,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to parse PDF",
    };
  }
}
