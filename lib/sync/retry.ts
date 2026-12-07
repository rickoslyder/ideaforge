import { SYNC_RETRY_POLICY } from "@/lib/state/sync-machine";

export interface RetryOptions {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
  backoffFactor: number;
  signal?: AbortSignal;
  randomFn?: () => number;
}

const DEFAULT_OPTIONS: Omit<RetryOptions, "signal" | "randomFn"> = {
  maxRetries: SYNC_RETRY_POLICY.maxRetries,
  baseDelay: SYNC_RETRY_POLICY.baseDelayMs,
  maxDelay: SYNC_RETRY_POLICY.maxDelayMs,
  backoffFactor: SYNC_RETRY_POLICY.backoffFactor,
};

export function calculateBackoff(
  attempt: number,
  options: Partial<RetryOptions> = {}
): number {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const rawDelay = opts.baseDelay * Math.pow(opts.backoffFactor, safeAttempt);
  const rand = options.randomFn ? options.randomFn() : Math.random();
  // Add jitter (±10%)
  const jitter = rawDelay * 0.1 * (rand * 2 - 1);
  return Math.max(0, Math.min(rawDelay + jitter, opts.maxDelay));
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: Partial<RetryOptions> = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const maxAttempts = Math.max(1, Math.floor(opts.maxRetries));
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      return await fn();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }

      lastError = error instanceof Error ? error : new Error(String(error));

      // Don't retry on client errors (4xx except 429)
      if (
        error instanceof Response &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
      ) {
        throw lastError;
      }

      if (attempt < maxAttempts - 1) {
        const delay = calculateBackoff(attempt, opts);
        await waitWithSignal(delay, options.signal);
      }
    }
  }

  throw lastError || new Error("Max retries exceeded");
}

export function isRetryableError(error: unknown): boolean {
  // Network errors
  if (error instanceof TypeError && error.message.toLowerCase().includes("fetch")) {
    return true;
  }

  // HTTP errors
  if (error instanceof Response) {
    return error.status >= 500 || error.status === 429;
  }

  // PostgREST / transient network errors
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code);
    if (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "57014") {
      return true;
    }
  }

  return false;
}
