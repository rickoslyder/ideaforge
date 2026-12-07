import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { extractPdfContent } from "@/lib/extraction/pdf";
import { extractDocxContent } from "@/lib/extraction/docx";
import { chunkContent } from "@/lib/extraction/chunker";
import {
  API_BODY_LIMITS,
  FILE_EXTRACTION_POLICY,
  resolveFileExtractionKind,
} from "@/lib/state/security-policy";
import {
  apiErrorResponse,
  readBoundedBodyBytes,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";

const MAX_MULTIPART_BYTES =
  API_BODY_LIMITS.fileUploadBytes + API_BODY_LIMITS.multipartOverheadBytes;

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return apiErrorResponse("unauthorized", "Unauthorized");
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return apiErrorResponse(
        "unsupported_media_type",
        "Content-Type must be multipart/form-data"
      );
    }

    // Stream-bound the raw multipart upload before calling formData()
    const rawBody = await readBoundedBodyBytes(request, MAX_MULTIPART_BYTES);
    const boundedResponse = new Response(Buffer.from(rawBody), {
      headers: { "content-type": contentType },
    });
    const formData = await boundedResponse.formData();
    const fileEntry = formData.get("file");

    if (!fileEntry || !(fileEntry instanceof File)) {
      return apiErrorResponse("bad_request", "File is required");
    }

    const kind = resolveFileExtractionKind(fileEntry.name, fileEntry.type);
    if (!kind) {
      return apiErrorResponse(
        "unsupported_media_type",
        "Unsupported file type or MIME type. Supported: PDF, DOCX, TXT, MD"
      );
    }

    const maxBytes = FILE_EXTRACTION_POLICY[kind].maxBytes;
    if (fileEntry.size > maxBytes) {
      return apiErrorResponse(
        "payload_too_large",
        "File size exceeds 10MB limit"
      );
    }

    const buffer = Buffer.from(await fileEntry.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      return apiErrorResponse(
        "payload_too_large",
        "File size exceeds 10MB limit"
      );
    }

    let content: string | undefined;
    let pageCount: number | undefined;
    let messages: string[] | undefined;
    let error: string | undefined;

    if (kind === "pdf") {
      const result = await extractPdfContent(buffer);
      if (result.success) {
        content = result.content;
        pageCount = result.pageCount;
      } else {
        error = result.error;
      }
    } else if (kind === "docx") {
      const result = await extractDocxContent(buffer);
      if (result.success) {
        content = result.content;
        messages = result.messages;
      } else {
        error = result.error;
      }
    } else {
      content = buffer.toString("utf-8");
    }

    if (error || !content) {
      return apiErrorResponse(
        "unprocessable_entity",
        error || "Failed to extract content"
      );
    }

    const chunks = chunkContent(content);

    return NextResponse.json({
      success: true,
      content,
      fileName: fileEntry.name,
      fileType: kind,
      pageCount,
      messages,
      chunks: chunks.length > 1 ? chunks : undefined,
      characterCount: content.length,
    });
  } catch (error) {
    return toApiErrorResponse(error, "Internal server error");
  }
}
