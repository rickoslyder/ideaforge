import { NextResponse } from "next/server";
import {
  API_BODY_LIMITS,
  API_ERROR_HTTP_STATUS,
  type ApiErrorCode,
} from "@/lib/state/security-policy";
import { OutboundHttpError } from "@/lib/primitives/http-safe";
import { redactSecrets, stripPrototypeKeys } from "@/lib/primitives/url-safety";

// Layer-0 API route boundary primitive:
// - Streaming bounded body reading via request.body.getReader() (never request.text() first)
// - AbortError -> 499 mapping
// - Prototype-safe JSON parsing
// - Canonical HTTP status taxonomy with zero stack/secret leakage

export class ApiBoundaryError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;

  constructor(code: ApiErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = "ApiBoundaryError";
    this.code = code;
    this.status = API_ERROR_HTTP_STATUS[code];
  }
}

export function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  return name === "AbortError";
}

/**
 * Incrementally read request body bytes using request.body.getReader() with a strict byte cap.
 * Immediately cancels the reader if the stream exceeds maxBytes.
 */
export async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number = API_BODY_LIMITS.defaultJsonBytes
): Promise<Uint8Array> {
  if (request.signal?.aborted) {
    throw new ApiBoundaryError("client_closed_request", "Client closed request");
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new ApiBoundaryError(
        "payload_too_large",
        `Request body exceeds ${maxBytes} byte limit`
      );
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (error) {
        if (isAbortLikeError(error) || request.signal?.aborted) {
          throw new ApiBoundaryError("client_closed_request", "Client closed request");
        }
        throw error;
      }

      const { done, value } = readResult;
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiBoundaryError(
          "payload_too_large",
          `Request body exceeds ${maxBytes} byte limit`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function readBoundedText(
  request: Request,
  maxBytes: number = API_BODY_LIMITS.defaultJsonBytes
): Promise<string> {
  const bytes = await readBoundedBodyBytes(request, maxBytes);
  return new TextDecoder().decode(bytes);
}

/**
 * Parse a bounded JSON request body and strip __proto__/constructor/prototype keys.
 */
export async function readBoundedJson<T = Record<string, unknown>>(
  request: Request,
  maxBytes: number = API_BODY_LIMITS.defaultJsonBytes,
  options: { allowEmpty?: boolean } = {}
): Promise<T> {
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.trim()) {
    if (options.allowEmpty) {
      return {} as T;
    }
    throw new ApiBoundaryError("bad_request", "Request body is required");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiBoundaryError("bad_request", "Invalid JSON request body");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiBoundaryError("bad_request", "Request body must be a JSON object");
  }

  return stripPrototypeKeys(parsed) as T;
}

/**
 * Build a sanitized JSON error response with canonical HTTP status codes and zero internal leakage.
 */
export function apiErrorResponse(
  code: ApiErrorCode,
  message: string,
  extraHeaders?: HeadersInit
): NextResponse {
  return NextResponse.json(
    { error: redactSecrets(message) },
    {
      status: API_ERROR_HTTP_STATUS[code],
      headers: extraHeaders,
    }
  );
}

/**
 * Convert an arbitrary thrown error into a safe NextResponse using canonical status mapping.
 */
export function toApiErrorResponse(
  error: unknown,
  fallbackMessage: string = "Internal server error",
  extraHeaders?: HeadersInit
): NextResponse {
  if (error instanceof ApiBoundaryError) {
    return apiErrorResponse(error.code, error.message, extraHeaders);
  }
  if (error instanceof OutboundHttpError) {
    return apiErrorResponse(error.code, error.message, extraHeaders);
  }
  if (isAbortLikeError(error)) {
    return apiErrorResponse("client_closed_request", "Client closed request", extraHeaders);
  }
  return apiErrorResponse("internal_error", fallbackMessage, extraHeaders);
}
