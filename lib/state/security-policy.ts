// Canonical pure security, boundary, URL, file extraction, and HTTP error policies.
// Zero I/O, zero runtime globals. Single source of truth consumed by
// lib/primitives/*, app/api/**, lib/extraction/*, and exported to Lean 4.

export const OUTBOUND_URL_SCHEMES = ["https:", "http:"] as const;
export type OutboundUrlScheme = (typeof OUTBOUND_URL_SCHEMES)[number];

export const DEFAULT_ALLOWED_OUTBOUND_SCHEMES: readonly OutboundUrlScheme[] = [
  "https:",
];

export const OLLAMA_ALLOWED_OUTBOUND_SCHEMES: readonly OutboundUrlScheme[] =
  OUTBOUND_URL_SCHEMES;

export const SAFE_HREF_SCHEMES = ["https:", "http:", "mailto:"] as const;
export type SafeHrefScheme = (typeof SAFE_HREF_SCHEMES)[number];

export const OUTBOUND_STANDARD_PORTS = [443, 80] as const;
export const OLLAMA_ALLOWED_PORTS = [11434, 443, 80] as const;

export const OUTBOUND_FETCH_LIMITS = {
  maxRedirects: 3,
  maxResponseBytes: 5 * 1024 * 1024, // 5 MiB
  defaultTimeoutMs: 15_000,
  llmTimeoutMs: 60_000,
  pricingMaxBytes: 10 * 1024 * 1024, // 10 MiB LiteLLM JSON catalog
} as const;

export const API_BODY_LIMITS = {
  defaultJsonBytes: 256 * 1024, // 256 KiB
  llmChatJsonBytes: 2 * 1024 * 1024, // 2 MiB
  syncJsonBytes: 4 * 1024 * 1024, // 4 MiB
  webhookBytes: 256 * 1024, // 256 KiB
  fileUploadBytes: 10 * 1024 * 1024, // 10 MiB
  multipartOverheadBytes: 256 * 1024, // 256 KiB multipart framing budget
} as const;

export const EXTRACTION_FILE_KINDS = ["pdf", "docx", "txt", "md"] as const;
export type ExtractionFileKind = (typeof EXTRACTION_FILE_KINDS)[number];

export interface FileExtractionPolicy {
  readonly extension: `.${ExtractionFileKind}`;
  readonly allowedMimeTypes: readonly string[];
  readonly maxBytes: number;
}

export const FILE_EXTRACTION_POLICY: Record<
  ExtractionFileKind,
  FileExtractionPolicy
> = {
  pdf: {
    extension: ".pdf",
    allowedMimeTypes: ["application/pdf", "application/octet-stream"],
    maxBytes: API_BODY_LIMITS.fileUploadBytes,
  },
  docx: {
    extension: ".docx",
    allowedMimeTypes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/zip",
      "application/octet-stream",
    ],
    maxBytes: API_BODY_LIMITS.fileUploadBytes,
  },
  txt: {
    extension: ".txt",
    allowedMimeTypes: ["text/plain", "application/octet-stream"],
    maxBytes: API_BODY_LIMITS.fileUploadBytes,
  },
  md: {
    extension: ".md",
    allowedMimeTypes: ["text/markdown", "text/plain", "application/octet-stream"],
    maxBytes: API_BODY_LIMITS.fileUploadBytes,
  },
};

export const ARCHIVE_BOMB_LIMITS = {
  maxEntries: 500,
  maxUncompressedBytes: 50 * 1024 * 1024, // 50 MiB
  maxCompressionRatio: 100,
  maxSingleXmlBytes: 10 * 1024 * 1024, // 10 MiB
} as const;

export const API_ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "payload_too_large",
  "unsupported_media_type",
  "unprocessable_entity",
  "too_many_requests",
  "client_closed_request",
  "internal_error",
  "bad_gateway",
  "gateway_timeout",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const API_ERROR_HTTP_STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  payload_too_large: 413,
  unsupported_media_type: 415,
  unprocessable_entity: 422,
  too_many_requests: 429,
  client_closed_request: 499,
  internal_error: 500,
  bad_gateway: 502,
  gateway_timeout: 504,
};

export function resolveFileExtractionKind(
  fileName: string,
  mimeType?: string | null
): ExtractionFileKind | null {
  const lower = fileName.trim().toLowerCase();
  let matchedKind: ExtractionFileKind | null = null;

  for (const kind of EXTRACTION_FILE_KINDS) {
    if (lower.endsWith(FILE_EXTRACTION_POLICY[kind].extension)) {
      matchedKind = kind;
      break;
    }
  }

  if (!matchedKind) return null;

  const normalizedMime = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (!normalizedMime) {
    return matchedKind;
  }

  return FILE_EXTRACTION_POLICY[matchedKind].allowedMimeTypes.includes(
    normalizedMime
  )
    ? matchedKind
    : null;
}

export function isAllowedOutboundScheme(
  scheme: string,
  allowHttp: boolean
): boolean {
  const lower = scheme.toLowerCase();
  if (allowHttp) {
    return (OLLAMA_ALLOWED_OUTBOUND_SCHEMES as readonly string[]).includes(lower);
  }
  return (DEFAULT_ALLOWED_OUTBOUND_SCHEMES as readonly string[]).includes(lower);
}

export function isAllowedOutboundPort(
  port: number,
  allowOllamaPort: boolean
): boolean {
  if (allowOllamaPort) {
    return (OLLAMA_ALLOWED_PORTS as readonly number[]).includes(port);
  }
  return (OUTBOUND_STANDARD_PORTS as readonly number[]).includes(port);
}
