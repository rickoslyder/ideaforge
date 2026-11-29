import dns from "node:dns/promises";
import {
  OUTBOUND_FETCH_LIMITS,
  type ApiErrorCode,
} from "@/lib/state/security-policy";
import {
  isLoopbackIp,
  isPrivateOrReservedIp,
  redactSecrets,
  validateOutboundUrlSyntax,
} from "@/lib/primitives/url-safety";

// Layer-0 sole owner of server-side external HTTP requests.
// Enforces URL policy, DNS-resolved IP blocking, manual redirect validation,
// timeouts, AbortSignal propagation, and streaming byte caps.

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

export class OutboundHttpError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = "OutboundHttpError";
    this.code = code;
  }
}

export interface SafeFetchOptions extends Omit<RequestInit, "redirect"> {
  timeoutMs?: number;
  maxRedirects?: number;
  allowHttp?: boolean;
  allowLocalOllama?: boolean;
  lookupFn?: DnsLookupFn;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Determine if local loopback Ollama is explicitly enabled for this runtime.
 * Fail-closed in production unless ALLOW_LOCAL_OLLAMA="true".
 */
export function isLocalOllamaAllowed(): boolean {
  if (process.env.ALLOW_LOCAL_OLLAMA === "true") return true;
  if (process.env.ALLOW_LOCAL_OLLAMA === "false") return false;
  return process.env.NODE_ENV !== "production";
}

/**
 * Validate URL syntax AND resolve DNS to verify every resolved IP against SSRF policy.
 */
export async function assertSafeRemoteUrl(
  rawUrl: string,
  options: {
    allowHttp?: boolean;
    allowLocalOllama?: boolean;
    lookupFn?: DnsLookupFn;
  } = {}
): Promise<URL> {
  const syntax = validateOutboundUrlSyntax(rawUrl, {
    allowHttp: options.allowHttp,
    allowLocalOllama: options.allowLocalOllama,
  });

  if (!syntax.ok) {
    throw new OutboundHttpError("bad_request", `Blocked outbound URL: ${syntax.reason}`);
  }

  const lookup = options.lookupFn ?? defaultDnsLookup;
  const unbracketed =
    syntax.hostname.startsWith("[") && syntax.hostname.endsWith("]")
      ? syntax.hostname.slice(1, -1)
      : syntax.hostname;

  // If hostname is already a literal IP address, validate it directly without DNS lookup
  const isIpLiteral = unbracketed.includes(":") || /^\d+(?:\.\d+){3}$/.test(unbracketed);
  if (isIpLiteral) {
    if (syntax.isLoopbackTarget) {
      if (!options.allowLocalOllama || !isLoopbackIp(unbracketed)) {
        throw new OutboundHttpError("bad_request", "Loopback IP address is not allowed");
      }
      return syntax.url;
    }
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new OutboundHttpError("bad_request", "Private or reserved IP address is not allowed");
    }
    return syntax.url;
  }

  // Resolve DNS records and enforce policy on EVERY returned IP
  let resolved: DnsLookupAddress[];
  try {
    resolved = await lookup(unbracketed);
  } catch {
    throw new OutboundHttpError("bad_gateway", "Failed to resolve remote host");
  }

  if (!resolved || resolved.length === 0) {
    throw new OutboundHttpError("bad_gateway", "Remote host resolved to no addresses");
  }

  if (syntax.isLoopbackTarget) {
    // Only loopback IPs allowed for local Ollama
    if (!options.allowLocalOllama || !resolved.every((r) => isLoopbackIp(r.address))) {
      throw new OutboundHttpError("bad_request", "Local Ollama endpoint must resolve strictly to loopback");
    }
    return syntax.url;
  }

  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new OutboundHttpError(
        "bad_request",
        "Remote host resolved to a private, loopback, or reserved IP address"
      );
    }
  }

  return syntax.url;
}

function composeAbortSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Request timed out", "TimeoutError"));
  }, timeoutMs);

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

/**
 * Perform a hardened external HTTP fetch with SSRF validation, manual redirect checking,
 * timeout, and AbortSignal composition.
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<Response> {
  const {
    timeoutMs = OUTBOUND_FETCH_LIMITS.defaultTimeoutMs,
    maxRedirects = 0,
    allowHttp = false,
    allowLocalOllama = false,
    lookupFn,
    signal: callerSignal,
    ...fetchInit
  } = options;

  const boundedMaxRedirects = Math.max(
    0,
    Math.min(maxRedirects, OUTBOUND_FETCH_LIMITS.maxRedirects)
  );

  let currentUrl = rawUrl;
  let hops = 0;

  while (true) {
    const validatedUrl = await assertSafeRemoteUrl(currentUrl, {
      allowHttp,
      allowLocalOllama,
      lookupFn,
    });

    const composed = composeAbortSignal(callerSignal, timeoutMs);
    let response: Response;
    try {
      response = await fetch(validatedUrl.toString(), {
        ...fetchInit,
        redirect: "manual",
        signal: composed.signal,
      });
    } catch (error) {
      composed.cleanup();
      if (composed.didTimeout()) {
        throw new OutboundHttpError("gateway_timeout", "Upstream request timed out");
      }
      if (
        (error instanceof Error && error.name === "AbortError") ||
        callerSignal?.aborted
      ) {
        throw new OutboundHttpError("client_closed_request", "Request aborted");
      }
      throw new OutboundHttpError("bad_gateway", "Upstream network request failed");
    } finally {
      composed.cleanup();
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      // Cancel redirect response body before following or rejecting
      await response.body?.cancel().catch(() => undefined);

      if (hops >= boundedMaxRedirects) {
        throw new OutboundHttpError(
          "bad_request",
          boundedMaxRedirects === 0
            ? "Redirects are not permitted for this upstream request"
            : "Too many redirects"
        );
      }

      if (!location) {
        throw new OutboundHttpError("bad_gateway", "Redirect response missing Location header");
      }

      try {
        currentUrl = new URL(location, validatedUrl).toString();
      } catch {
        throw new OutboundHttpError("bad_request", "Invalid redirect target URL");
      }

      hops++;
      continue;
    }

    return response;
  }
}

/**
 * Incrementally read a Response body up to maxBytes, cancelling the stream immediately on overflow.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes
): Promise<Uint8Array> {
  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new OutboundHttpError(
        "payload_too_large",
        `Upstream response exceeded ${maxBytes} byte limit`
      );
    }
  }

  if (!response.body) {
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OutboundHttpError(
          "payload_too_large",
          `Upstream response exceeded ${maxBytes} byte limit`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes
): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, maxBytes);
  return new TextDecoder().decode(bytes);
}

export async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes
): Promise<T> {
  const text = await readBoundedResponseText(response, maxBytes);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new OutboundHttpError("bad_gateway", "Upstream returned malformed JSON");
  }
}
