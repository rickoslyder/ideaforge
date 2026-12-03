import dns from "node:dns/promises";
import type { LookupAddress, LookupAllOptions, LookupOneOptions } from "node:dns";
import { Agent, type Dispatcher } from "undici";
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
// Enforces URL policy, DNS-resolved IP pinning (anti-DNS-rebinding TOCTOU),
// manual redirect validation with cross-origin credential stripping & RFC 9110
// method/body rewriting, full-lifecycle timeout + AbortSignal propagation,
// and streaming byte caps.

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

export interface ResolvedSafeUrl {
  url: URL;
  hostname: string;
  addresses: DnsLookupAddress[];
  isLoopbackTarget: boolean;
  isIpLiteral: boolean;
}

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

export interface ReadBoundedOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface ResponseLifecycle {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
}

type UndiciFetchInit = RequestInit & {
  dispatcher?: Dispatcher;
};

type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

export type PinnedLookupFn = (
  hostname: string,
  options: LookupOneOptions | LookupAllOptions | number | undefined,
  callback: PinnedLookupCallback
) => void;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
] as const;

const BODY_HEADERS_TO_STRIP_ON_GET_REWRITE = [
  "content-length",
  "content-type",
  "content-encoding",
  "content-language",
  "content-location",
] as const;

const RESPONSE_LIFECYCLES = new WeakMap<Response, ResponseLifecycle>();

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return unbracketed.replace(/\.+$/, "");
}

/**
 * Determine if local loopback Ollama is explicitly enabled for this runtime.
 * Fail-closed unless ALLOW_LOCAL_OLLAMA="true" or explicit NODE_ENV==="development".
 */
export function isLocalOllamaAllowed(): boolean {
  if (process.env.ALLOW_LOCAL_OLLAMA === "true") return true;
  if (process.env.ALLOW_LOCAL_OLLAMA === "false") return false;
  return process.env.NODE_ENV === "development";
}

/**
 * Validate URL syntax AND resolve DNS to verify every resolved IP against SSRF policy,
 * returning the exact pre-validated IP addresses for pinned outbound connections.
 */
export async function resolveSafeRemoteUrl(
  rawUrl: string,
  options: {
    allowHttp?: boolean;
    allowLocalOllama?: boolean;
    lookupFn?: DnsLookupFn;
  } = {}
): Promise<ResolvedSafeUrl> {
  const syntax = validateOutboundUrlSyntax(rawUrl, {
    allowHttp: options.allowHttp,
    allowLocalOllama: options.allowLocalOllama,
  });

  if (!syntax.ok) {
    throw new OutboundHttpError("bad_request", `Blocked outbound URL: ${syntax.reason}`);
  }

  const lookup = options.lookupFn ?? defaultDnsLookup;
  const unbracketed = normalizeHostname(syntax.hostname);

  // If hostname is already a literal IP address, validate it directly without DNS lookup
  const isIpLiteral = unbracketed.includes(":") || /^\d+(?:\.\d+){3}$/.test(unbracketed);
  if (isIpLiteral) {
    const family = unbracketed.includes(":") ? 6 : 4;
    if (syntax.isLoopbackTarget) {
      if (!options.allowLocalOllama || !isLoopbackIp(unbracketed)) {
        throw new OutboundHttpError("bad_request", "Loopback IP address is not allowed");
      }
      return {
        url: syntax.url,
        hostname: unbracketed,
        addresses: [{ address: unbracketed, family }],
        isLoopbackTarget: true,
        isIpLiteral: true,
      };
    }
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new OutboundHttpError("bad_request", "Private or reserved IP address is not allowed");
    }
    return {
      url: syntax.url,
      hostname: unbracketed,
      addresses: [{ address: unbracketed, family }],
      isLoopbackTarget: false,
      isIpLiteral: true,
    };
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
    return {
      url: syntax.url,
      hostname: unbracketed,
      addresses: resolved.map((r) => ({ address: r.address, family: r.family })),
      isLoopbackTarget: true,
      isIpLiteral: false,
    };
  }

  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new OutboundHttpError(
        "bad_request",
        "Remote host resolved to a private, loopback, or reserved IP address"
      );
    }
  }

  return {
    url: syntax.url,
    hostname: unbracketed,
    addresses: resolved.map((r) => ({ address: r.address, family: r.family })),
    isLoopbackTarget: false,
    isIpLiteral: false,
  };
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
  const resolved = await resolveSafeRemoteUrl(rawUrl, options);
  return resolved.url;
}

/**
 * Build a pinned DNS lookup callback that serves ONLY the pre-validated IP(s)
 * for the expected hostname (preventing DNS rebinding TOCTOU) while re-checking
 * SSRF IP safety inside the connect hook as defense-in-depth.
 */
export function createPinnedDnsLookup(
  expectedHostname: string,
  addresses: readonly DnsLookupAddress[],
  options: { isLoopbackTarget: boolean; allowLocalOllama: boolean }
): PinnedLookupFn {
  const normalizedExpected = normalizeHostname(expectedHostname);
  const pinnedRecords = addresses.map((r) => ({
    address: r.address,
    family: r.family === 6 || r.address.includes(":") ? 6 : 4,
  }));

  return (hostname, lookupOptions, callback) => {
    const normalizedRequested = normalizeHostname(hostname);
    if (normalizedRequested !== normalizedExpected) {
      const err = new Error(
        `DNS pinning violation: unexpected hostname '${normalizedRequested}'`
      ) as NodeJS.ErrnoException;
      err.code = "ERR_SSRF_PINNED_HOST_MISMATCH";
      callback(err, "");
      return;
    }

    const safeRecords = pinnedRecords.filter((record) =>
      options.isLoopbackTarget
        ? options.allowLocalOllama && isLoopbackIp(record.address)
        : !isPrivateOrReservedIp(record.address)
    );

    if (safeRecords.length === 0) {
      const err = new Error(
        "DNS pinning violation: no validated safe IP addresses available"
      ) as NodeJS.ErrnoException;
      err.code = "ERR_SSRF_BLOCKED_IP";
      callback(err, "");
      return;
    }

    const requestedFamily =
      typeof lookupOptions === "number"
        ? lookupOptions
        : typeof lookupOptions === "object" && lookupOptions !== null
          ? lookupOptions.family
          : undefined;

    const matching =
      requestedFamily === 4 || requestedFamily === 6
        ? safeRecords.filter((r) => r.family === requestedFamily)
        : safeRecords;

    if (matching.length === 0) {
      const err = new Error(
        `No pinned address matching IPv${requestedFamily} for ${normalizedExpected}`
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      callback(err, "");
      return;
    }

    const wantsAll =
      typeof lookupOptions === "object" &&
      lookupOptions !== null &&
      lookupOptions.all === true;

    if (wantsAll) {
      callback(
        null,
        matching.map((r) => ({ address: r.address, family: r.family }))
      );
      return;
    }

    callback(null, matching[0].address, matching[0].family);
  };
}

/**
 * Create an Undici Agent pinned to the pre-validated IP(s) while preserving
 * the original Host header and TLS SNI `servername`.
 */
export function createPinnedDispatcher(
  resolved: ResolvedSafeUrl,
  allowLocalOllama: boolean
): Dispatcher {
  const pinnedLookup = createPinnedDnsLookup(resolved.hostname, resolved.addresses, {
    isLoopbackTarget: resolved.isLoopbackTarget,
    allowLocalOllama,
  });

  const connectOptions: {
    lookup: PinnedLookupFn;
    servername?: string;
  } = {
    lookup: pinnedLookup,
  };

  if (resolved.url.protocol === "https:" && !resolved.isIpLiteral) {
    connectOptions.servername = resolved.hostname;
  }

  return new Agent({
    connect: connectOptions,
  });
}

function composeAbortSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs?: number
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  let cleaned = false;

  let timer: ReturnType<typeof setTimeout> | null = null;
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("Request timed out", "TimeoutError"));
    }, timeoutMs);
  }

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
      if (cleaned) return;
      cleaned = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

function makeAbortError(didTimeout: () => boolean): OutboundHttpError {
  if (didTimeout()) {
    return new OutboundHttpError("gateway_timeout", "Upstream request timed out");
  }
  return new OutboundHttpError("client_closed_request", "Request aborted");
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof OutboundHttpError) {
    return error.code === "gateway_timeout" || error.code === "client_closed_request";
  }
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

/**
 * Wrap a Response body stream so the composed timeout + caller AbortSignal
 * remains active for the ENTIRE body lifecycle and aborts stalled reads immediately,
 * cleaning up timers, listeners, and the pinned dispatcher once the body ends/cancels/aborts.
 */
function wrapResponseWithLifecycle(
  response: Response,
  validatedUrl: URL,
  lifecycle: ResponseLifecycle
): Response {
  if (!response.body || NULL_BODY_STATUSES.has(response.status)) {
    lifecycle.cleanup();
    return response;
  }

  const origReader = response.body.getReader();
  let finished = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let rejectPendingRead: ((err: OutboundHttpError) => void) | null = null;

  const finalize = () => {
    if (finished) return;
    finished = true;
    lifecycle.signal.removeEventListener("abort", onAbort);
    lifecycle.cleanup();
    try {
      origReader.releaseLock();
    } catch {
      // Lock may already be released
    }
  };

  const onAbort = () => {
    const abortErr = makeAbortError(lifecycle.didTimeout);
    // Reject any pending race BEFORE cancelling origReader (cancel resolves read() with done:true)
    const pendingReject = rejectPendingRead;
    rejectPendingRead = null;
    if (pendingReject) {
      pendingReject(abortErr);
    }
    void origReader.cancel(abortErr).catch(() => undefined);
    if (streamController && !finished) {
      try {
        streamController.error(abortErr);
      } catch {
        // Stream may already be closed or errored
      }
    }
    finalize();
  };

  if (lifecycle.signal.aborted) {
    void origReader.cancel().catch(() => undefined);
    finalize();
  } else {
    lifecycle.signal.addEventListener("abort", onAbort, { once: true });
  }

  const managedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (lifecycle.signal.aborted) {
        controller.error(makeAbortError(lifecycle.didTimeout));
      }
    },
    async pull(controller) {
      streamController = controller;
      if (finished || lifecycle.signal.aborted) {
        const abortErr = makeAbortError(lifecycle.didTimeout);
        finalize();
        try {
          controller.error(abortErr);
        } catch {
          // Stream already closed/errored
        }
        return;
      }

      let readPromise: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
      try {
        const abortPromise = new Promise<never>((_, reject) => {
          rejectPendingRead = reject;
        });

        readPromise = origReader.read();
        const { done, value } = await Promise.race([
          readPromise,
          abortPromise,
        ]);
        rejectPendingRead = null;

        if (finished || lifecycle.signal.aborted) {
          const abortErr = makeAbortError(lifecycle.didTimeout);
          void origReader.cancel(abortErr).catch(() => undefined);
          finalize();
          try {
            controller.error(abortErr);
          } catch {
            // Ignore
          }
          return;
        }

        if (done) {
          finalize();
          try {
            controller.close();
          } catch {
            // Ignore
          }
          return;
        }

        if (value) {
          controller.enqueue(value);
        }
      } catch (err) {
        rejectPendingRead = null;
        void readPromise?.catch(() => undefined);
        void origReader.cancel().catch(() => undefined);
        const mapped =
          err instanceof OutboundHttpError
            ? err
            : lifecycle.didTimeout()
              ? new OutboundHttpError("gateway_timeout", "Upstream request timed out")
              : lifecycle.signal.aborted || isAbortLikeError(err)
                ? new OutboundHttpError("client_closed_request", "Request aborted")
                : err instanceof Error
                  ? err
                  : new OutboundHttpError("bad_gateway", "Upstream stream read failed");
        finalize();
        try {
          controller.error(mapped);
        } catch {
          // Stream may already be errored by onAbort
        }
      }
    },
    async cancel(reason) {
      lifecycle.signal.removeEventListener("abort", onAbort);
      rejectPendingRead = null;
      await origReader.cancel(reason).catch(() => undefined);
      finalize();
    },
  });

  const wrapped = new Response(managedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });

  try {
    Object.defineProperty(wrapped, "url", {
      value: response.url || validatedUrl.toString(),
      configurable: true,
    });
  } catch {
    // Ignore if url property cannot be redefined
  }

  RESPONSE_LIFECYCLES.set(wrapped, lifecycle);
  return wrapped;
}

/**
 * Explicitly release any timeout/AbortSignal/dispatcher resources bound to a safeFetch Response
 * if the caller chooses not to read or cancel response.body.
 */
export function releaseSafeFetchResponse(response: Response): void {
  const lifecycle = RESPONSE_LIFECYCLES.get(response);
  if (lifecycle) {
    lifecycle.cleanup();
    RESPONSE_LIFECYCLES.delete(response);
  }
}

/**
 * Perform a hardened external HTTP fetch with SSRF validation, IP-pinned DNS lookup,
 * manual redirect checking (stripping cross-origin credentials and rewriting POST->GET
 * on 301/302/303), and full-lifecycle timeout + AbortSignal composition.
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
    headers: initialHeaders,
    method: initialMethod,
    body: initialBody,
    ...restFetchInit
  } = options;

  const boundedMaxRedirects = Math.max(
    0,
    Math.min(maxRedirects, OUTBOUND_FETCH_LIMITS.maxRedirects)
  );

  let currentUrl = rawUrl;
  let currentHeaders = new Headers(initialHeaders);
  let currentMethod = initialMethod;
  let currentBody = initialBody;
  let hops = 0;

  while (true) {
    const resolvedTarget = await resolveSafeRemoteUrl(currentUrl, {
      allowHttp,
      allowLocalOllama,
      lookupFn,
    });
    const validatedUrl = resolvedTarget.url;

    const dispatcher = createPinnedDispatcher(resolvedTarget, allowLocalOllama);
    const composed = composeAbortSignal(callerSignal, timeoutMs);

    let hopReleased = false;
    const releaseHop = () => {
      if (hopReleased) return;
      hopReleased = true;
      composed.cleanup();
      void dispatcher.close().catch(() => undefined);
    };

    const requestInit: UndiciFetchInit = {
      ...restFetchInit,
      headers: currentHeaders,
      redirect: "manual",
      signal: composed.signal,
      dispatcher,
    };
    if (currentMethod !== undefined) {
      requestInit.method = currentMethod;
    }
    if (currentBody !== undefined) {
      requestInit.body = currentBody;
    }

    let response: Response;
    try {
      response = await fetch(validatedUrl.toString(), requestInit);
    } catch (error) {
      const timedOut = composed.didTimeout();
      releaseHop();
      if (timedOut) {
        throw new OutboundHttpError("gateway_timeout", "Upstream request timed out");
      }
      if (isAbortLikeError(error) || callerSignal?.aborted) {
        throw new OutboundHttpError("client_closed_request", "Request aborted");
      }
      throw new OutboundHttpError("bad_gateway", "Upstream network request failed");
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      // Cancel redirect response body and release hop resources before following or rejecting
      await response.body?.cancel().catch(() => undefined);
      releaseHop();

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

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, validatedUrl);
      } catch {
        throw new OutboundHttpError("bad_request", "Invalid redirect target URL");
      }

      // Clone headers for next hop so prior hop state is untouched
      const nextHeaders = new Headers(currentHeaders);
      const isCrossOrigin = nextUrl.origin !== validatedUrl.origin;
      const isDowngrade =
        validatedUrl.protocol === "https:" && nextUrl.protocol !== "https:";

      if (isCrossOrigin || isDowngrade) {
        for (const sensitiveHeader of SENSITIVE_REDIRECT_HEADERS) {
          nextHeaders.delete(sensitiveHeader);
        }
      }

      // RFC 9110: rewrite POST -> GET on 301/302 and non-GET/HEAD -> GET on 303, dropping body
      const methodUpper = (currentMethod ?? "GET").toUpperCase();
      const shouldRewriteToGet =
        (response.status === 303 && methodUpper !== "GET" && methodUpper !== "HEAD") ||
        ((response.status === 301 || response.status === 302) && methodUpper === "POST");

      if (shouldRewriteToGet) {
        currentMethod = "GET";
        currentBody = undefined;
        for (const bodyHeader of BODY_HEADERS_TO_STRIP_ON_GET_REWRITE) {
          nextHeaders.delete(bodyHeader);
        }
      }

      currentHeaders = nextHeaders;
      currentUrl = nextUrl.toString();
      hops++;
      continue;
    }

    // Keep composed signal, timeout timer, and pinned dispatcher active for the full body lifecycle
    return wrapResponseWithLifecycle(response, validatedUrl, {
      signal: composed.signal,
      didTimeout: composed.didTimeout,
      cleanup: releaseHop,
    });
  }
}

/**
 * Incrementally read a Response body up to maxBytes, cancelling the stream immediately
 * on overflow, timeout, or caller AbortSignal disconnect.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes,
  options: ReadBoundedOptions = {}
): Promise<Uint8Array> {
  const lifecycle = RESPONSE_LIFECYCLES.get(response);

  // Compose caller signal/timeout with any active response lifecycle signal
  const readAbort = composeAbortSignal(options.signal, options.timeoutMs);
  const cleanupAll = () => {
    readAbort.cleanup();
    lifecycle?.cleanup();
  };

  const didTimeout = () =>
    readAbort.didTimeout() || (lifecycle?.didTimeout() ?? false);

  const isAborted = () =>
    readAbort.signal.aborted || (lifecycle?.signal.aborted ?? false);

  if (isAborted()) {
    await response.body?.cancel().catch(() => undefined);
    const err = makeAbortError(didTimeout);
    cleanupAll();
    throw err;
  }

  const declaredLen = response.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      cleanupAll();
      throw new OutboundHttpError(
        "payload_too_large",
        `Upstream response exceeded ${maxBytes} byte limit`
      );
    }
  }

  if (!response.body) {
    cleanupAll();
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let rejectOnAbort: ((err: OutboundHttpError) => void) | null = null;

  const onAbort = () => {
    const abortErr = makeAbortError(didTimeout);
    // Reject racing promise BEFORE cancelling reader so Promise.race never resolves { done: true }
    const pendingReject = rejectOnAbort;
    rejectOnAbort = null;
    if (pendingReject) {
      pendingReject(abortErr);
    }
    void reader.cancel(abortErr).catch(() => undefined);
  };

  readAbort.signal.addEventListener("abort", onAbort, { once: true });
  lifecycle?.signal.addEventListener("abort", onAbort, { once: true });

  let readPromise: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  try {
    while (true) {
      if (isAborted()) {
        await reader.cancel().catch(() => undefined);
        throw makeAbortError(didTimeout);
      }

      const abortRace = new Promise<never>((_, reject) => {
        rejectOnAbort = reject;
      });

      readPromise = reader.read();
      const { done, value } = await Promise.race([readPromise, abortRace]);
      rejectOnAbort = null;
      readPromise = null;

      if (isAborted()) {
        await reader.cancel().catch(() => undefined);
        throw makeAbortError(didTimeout);
      }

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
  } catch (error) {
    rejectOnAbort = null;
    void readPromise?.catch(() => undefined);
    await reader.cancel().catch(() => undefined);
    if (error instanceof OutboundHttpError) {
      throw error;
    }
    if (didTimeout()) {
      throw new OutboundHttpError("gateway_timeout", "Upstream request timed out");
    }
    if (isAborted() || isAbortLikeError(error)) {
      throw new OutboundHttpError("client_closed_request", "Request aborted");
    }
    throw error;
  } finally {
    rejectOnAbort = null;
    readAbort.signal.removeEventListener("abort", onAbort);
    lifecycle?.signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released
    }
    cleanupAll();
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
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes,
  options: ReadBoundedOptions = {}
): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, maxBytes, options);
  return new TextDecoder().decode(bytes);
}

export async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes: number = OUTBOUND_FETCH_LIMITS.maxResponseBytes,
  options: ReadBoundedOptions = {}
): Promise<T> {
  const text = await readBoundedResponseText(response, maxBytes, options);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new OutboundHttpError("bad_gateway", "Upstream returned malformed JSON");
  }
}
