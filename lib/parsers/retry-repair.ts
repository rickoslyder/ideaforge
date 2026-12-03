import { stripPrototypeKeys } from "@/lib/primitives/url-safety";

// Retry and repair utilities for handling LLM response issues

export interface RetryConfig {
  maxRetries: number;
  delayMs: number;
  backoffMultiplier: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  delayMs: 1000,
  backoffMultiplier: 2,
  maxDelayMs: 10000,
};

export async function withRetry<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {}
): Promise<T> {
  const { maxRetries, delayMs, backoffMultiplier, maxDelayMs } = {
    ...DEFAULT_RETRY_CONFIG,
    ...config,
  };

  let lastError: Error | undefined;
  let currentDelay = delayMs;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (isNonRetryableError(lastError)) {
        throw lastError;
      }

      if (attempt < maxRetries) {
        await sleep(currentDelay);
        currentDelay = Math.min(currentDelay * backoffMultiplier, maxDelayMs);
      }
    }
  }

  throw lastError;
}

function isNonRetryableError(error: Error): boolean {
  const message = error.message.toLowerCase();

  if (message.includes("unauthorized") || message.includes("invalid api key")) {
    return true;
  }

  if (message.includes("invalid") || message.includes("required")) {
    return true;
  }

  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Attempt to repair malformed JSON responses (bounded, non-recursive)
export function repairJson(text: string): string {
  let repaired = text.trim();

  // Remove markdown code fences
  repaired = repaired.replace(/^```json?\s*/i, "").replace(/\s*```$/i, "");

  // Try to find JSON object or array start
  const startMatch = repaired.match(/[\[{]/);
  if (startMatch && startMatch.index !== undefined) {
    repaired = repaired.slice(startMatch.index);
  }

  // Trailing commas before closing brackets
  repaired = repaired.replace(/,(\s*[}\]])/g, "$1");

  // Missing quotes around keys
  repaired = repaired.replace(
    /([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g,
    '$1"$2"$3'
  );

  // Handle truncated JSON iteratively without recursion
  repaired = attemptToCloseTruncatedJson(repaired);

  return repaired;
}

// Close truncated JSON safely using a single-pass stack (guaranteed linear time)
function attemptToCloseTruncatedJson(input: string): string {
  const stack: Array<"}" | "]"> = [];
  let inString = false;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (char === "\\") {
        escape = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      stack.push("}");
    } else if (char === "[") {
      stack.push("]");
    } else if (char === "}" || char === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === char) {
        stack.pop();
      }
    }
  }

  let result = input;
  if (inString) {
    if (escape) {
      // Remove dangling trailing escape before closing quote
      result = result.slice(0, -1);
    }
    result += '"';
  }

  // Clean trailing partial key/colon/comma outside strings
  result = result.replace(/,\s*$/, "");
  result = result.replace(/:\s*$/, ": null");

  // Close open structures in exact LIFO nesting order
  while (stack.length > 0) {
    result += stack.pop();
  }

  return result;
}

export function tryParseJson<T>(text: string): T | null {
  try {
    return stripPrototypeKeys(JSON.parse(text)) as T;
  } catch {
    try {
      return stripPrototypeKeys(JSON.parse(repairJson(text))) as T;
    } catch {
      return null;
    }
  }
}
