import * as cheerio from "cheerio";
import { OUTBOUND_FETCH_LIMITS } from "@/lib/state/security-policy";
import {
  OutboundHttpError,
  assertSafeRemoteUrl,
  readBoundedResponseText,
  safeFetch,
  type DnsLookupFn,
} from "@/lib/primitives/http-safe";

const JINA_READER_URL = "https://r.jina.ai/";

export interface UrlExtractionResult {
  success: boolean;
  content?: string;
  title?: string;
  source: "jina" | "direct" | "failed";
  error?: string;
  blocked?: boolean;
}

export interface ExtractUrlOptions {
  signal?: AbortSignal;
  lookupFn?: DnsLookupFn;
  maxResponseBytes?: number;
  skipJina?: boolean;
}

export async function extractUrlContent(
  url: string,
  options: ExtractUrlOptions = {}
): Promise<UrlExtractionResult> {
  const maxBytes = options.maxResponseBytes ?? OUTBOUND_FETCH_LIMITS.maxResponseBytes;

  // Validate target URL syntax + DNS/IP SSRF rules BEFORE any outbound call (including Jina)
  let validatedTarget: URL;
  try {
    validatedTarget = await assertSafeRemoteUrl(url, {
      allowHttp: false,
      allowLocalOllama: false,
      lookupFn: options.lookupFn,
    });
  } catch (error) {
    return {
      success: false,
      source: "failed",
      blocked: true,
      error:
        error instanceof OutboundHttpError
          ? error.message
          : "URL blocked by security policy",
    };
  }

  const normalizedUrl = validatedTarget.toString();

  // Try Jina Reader first unless skipped
  if (!options.skipJina) {
    try {
      const jinaResponse = await safeFetch(
        `${JINA_READER_URL}${encodeURIComponent(normalizedUrl)}`,
        {
          headers: {
            Accept: "text/plain",
          },
          timeoutMs: OUTBOUND_FETCH_LIMITS.defaultTimeoutMs,
          maxRedirects: 0,
          allowHttp: false,
          allowLocalOllama: false,
          lookupFn: options.lookupFn,
          signal: options.signal,
        }
      );

      if (jinaResponse.ok) {
        const content = await readBoundedResponseText(jinaResponse, maxBytes, {
          signal: options.signal,
        });
        return {
          success: true,
          content: content.trim(),
          source: "jina",
        };
      }
      await jinaResponse.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (
        error instanceof OutboundHttpError &&
        error.code === "client_closed_request"
      ) {
        throw error;
      }
      // Fall back to direct fetch if Jina fails
    }
  }

  // Fallback to direct safe fetch (re-validating redirects per hop) + cheerio
  try {
    const directResponse = await safeFetch(normalizedUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; IdeaForge/1.0; +https://ideaforge.app)",
      },
      timeoutMs: OUTBOUND_FETCH_LIMITS.defaultTimeoutMs,
      maxRedirects: OUTBOUND_FETCH_LIMITS.maxRedirects,
      allowHttp: false,
      allowLocalOllama: false,
      lookupFn: options.lookupFn,
      signal: options.signal,
    });

    if (!directResponse.ok) {
      await directResponse.body?.cancel().catch(() => undefined);
      return {
        success: false,
        source: "failed",
        error: `HTTP ${directResponse.status}`,
      };
    }

    const html = await readBoundedResponseText(directResponse, maxBytes, {
      signal: options.signal,
    });
    const result = extractTextFromHtml(html);

    return {
      success: true,
      content: result.content,
      title: result.title,
      source: "direct",
    };
  } catch (error) {
    if (
      error instanceof OutboundHttpError &&
      error.code === "client_closed_request"
    ) {
      throw error;
    }
    return {
      success: false,
      source: "failed",
      blocked: error instanceof OutboundHttpError && error.code === "bad_request",
      error: error instanceof Error ? error.message : "Failed to extract URL content",
    };
  }
}

export function extractTextFromHtml(html: string): { content: string; title?: string } {
  const $ = cheerio.load(html);

  // Get title
  const title = $("title").text().trim() || $("h1").first().text().trim();

  // Remove unwanted elements
  $(
    "script, style, nav, footer, header, aside, .sidebar, .navigation, .menu, .ads, .advertisement, [role=navigation], [role=banner]"
  ).remove();

  // Try to find main content
  const mainContent = $(
    "main, article, .content, #content, .post, .article, [role=main]"
  ).first();

  const text = mainContent.length ? mainContent.text() : $("body").text();

  // Clean up whitespace
  const cleanedText = text
    .replace(/\s+/g, " ")
    .replace(/\n\s*\n/g, "\n\n")
    .trim();

  return {
    content: cleanedText,
    title: title || undefined,
  };
}
