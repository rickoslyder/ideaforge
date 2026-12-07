import {
  SAFE_HREF_SCHEMES,
  isAllowedOutboundPort,
  isAllowedOutboundScheme,
} from "@/lib/state/security-policy";

// Pure URL, IP, filename, JSON prototype, and secret-redaction primitives.
// Browser- and server-safe (zero Node I/O imports).

const RESERVED_WINDOWS_FILENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
];

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Parse a strict canonical dotted-quad IPv4 address into an unsigned 32-bit integer.
 * Returns null if not a strict canonical IPv4 string.
 */
export function parseStrictIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function inIpv4Cidr(ipNum: number, base: number, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (base & mask);
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8],  // 0.0.0.0/8 ("this" network)
  [0x0a000000, 8],  // 10.0.0.0/8 (RFC1918)
  [0x64400000, 10], // 100.64.0.0/10 (CGNAT RFC6598)
  [0x7f000000, 8],  // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 16], // 169.254.0.0/16 (link-local / cloud metadata)
  [0xac100000, 12], // 172.16.0.0/12 (RFC1918)
  [0xc0000000, 24], // 192.0.0.0/24 (IETF protocol assignments)
  [0xc0000200, 24], // 192.0.2.0/24 (TEST-NET-1)
  [0xc0586300, 24], // 192.88.99.0/24 (6to4 relay anycast)
  [0xc0a80000, 16], // 192.168.0.0/16 (RFC1918)
  [0xc6120000, 15], // 198.18.0.0/15 (benchmarking)
  [0xc6336400, 24], // 198.51.100.0/24 (TEST-NET-2)
  [0xcb007100, 24], // 203.0.113.0/24 (TEST-NET-3)
  [0xe0000000, 4],  // 224.0.0.0/4 (multicast)
  [0xf0000000, 4],  // 240.0.0.0/4 (reserved + 255.255.255.255 broadcast)
];

/**
 * Parse an IPv6 address (with optional brackets or embedded dotted-quad IPv4 suffix)
 * into 8 16-bit groups. Returns null if malformed or contains a zone ID.
 */
export function parseIpv6Groups(raw: string): Uint16Array | null {
  let addr = raw.trim();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  if (!addr || addr.includes("%")) {
    return null;
  }

  // Handle embedded dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = addr.slice(lastColon + 1);
    const ipv4Num = parseStrictIpv4(ipv4Part);
    if (ipv4Num === null) return null;
    const hi = ((ipv4Num >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Num & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    if (left.length !== 8) return null;
    return Uint16Array.from(left);
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  const groups = new Uint16Array(8);
  for (let i = 0; i < left.length; i++) groups[i] = left[i];
  for (let i = 0; i < right.length; i++) groups[left.length + missing + i] = right[i];
  return groups;
}

/**
 * Returns true if the IP address is strictly a loopback address (127.0.0.0/8 or ::1).
 */
export function isLoopbackIp(ip: string): boolean {
  const trimmed = ip.trim();
  const v4 = parseStrictIpv4(trimmed);
  if (v4 !== null) {
    return inIpv4Cidr(v4, 0x7f000000, 8);
  }
  const v6 = parseIpv6Groups(trimmed);
  if (v6 !== null) {
    return (
      v6[0] === 0 &&
      v6[1] === 0 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      v6[6] === 0 &&
      v6[7] === 1
    );
  }
  return false;
}

/**
 * Fail-closed SSRF IP classifier.
 * Returns true if the address is private, loopback, link-local, CGNAT, reserved,
 * multicast, IPv4-mapped/IPv4-compatible/NAT64/6to4/Teredo IPv6, or unparseable.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed) return true;

  // Reject IPv6 zone-scoped addresses immediately (link-local)
  if (trimmed.includes("%")) return true;

  if (!trimmed.includes(":")) {
    const v4 = parseStrictIpv4(trimmed);
    if (v4 === null) return true; // fail closed on non-canonical IPv4
    return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(v4, base, prefix));
  }

  const g = parseIpv6Groups(trimmed);
  if (g === null) return true; // fail closed

  const allZeroPrefix6 =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;

  // ::/96 (covers :: unspecified, ::1 loopback, and deprecated IPv4-compatible)
  if (allZeroPrefix6) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return true;
  }

  // ::ffff:0:0:0/96 (IPv4-translated SIIT)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  ) {
    return true;
  }

  // 64:ff9b::/96 (Well-Known NAT64) and 64:ff9b:1::/48 (Local-Use NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    if (g[2] === 0x0001) return true;
  }

  // 100::/64 (Discard-Only RFC6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 2001::/32 (Teredo)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;

  // 2001:2::/48 (Benchmarking)
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true;

  // 2001:10::/28 & 2001:20::/28 (ORCHID / ORCHIDv2)
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true;
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true;

  // 2001:db8::/32 (Documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // 2002::/16 (6to4)
  if (g[0] === 0x2002) return true;

  // 3fff::/20 (Documentation RFC9637)
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return true;

  // fc00::/7 (Unique Local Addresses)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local) and fec0::/10 (Deprecated Site-Local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  // Only global unicast 2000::/3 is routable public IPv6
  if ((g[0] & 0xe000) !== 0x2000) return true;

  return false;
}

export interface OutboundUrlValidationOptions {
  allowHttp?: boolean;
  allowLocalOllama?: boolean;
}

export type OutboundUrlValidationResult =
  | {
      ok: true;
      url: URL;
      hostname: string;
      port: number;
      isLoopbackTarget: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

function isStrictLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/\.+$/, "").toLowerCase();
  if (normalized === "localhost") return true;
  return isLoopbackIp(normalized);
}

/**
 * Pure lexical + syntax validation of an outbound URL against lib/state/security-policy.ts.
 * Must be paired with DNS resolution in lib/primitives/http-safe.ts on the server.
 */
export function validateOutboundUrlSyntax(
  rawUrl: string,
  options: OutboundUrlValidationOptions = {}
): OutboundUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reason: "URL must be non-empty and at most 2048 characters" };
  }

  // Reject control characters or whitespace inside URL
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, reason: "URL contains forbidden control characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL format" };
  }

  // Reject embedded credentials (user:pass@host)
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "URLs with embedded credentials are not allowed" };
  }

  const allowLocalOllama = options.allowLocalOllama === true;
  const allowHttp = options.allowHttp === true || allowLocalOllama;

  if (!isAllowedOutboundScheme(parsed.protocol, allowHttp)) {
    return {
      ok: false,
      reason: allowHttp
        ? "Only https:// and http:// URLs are allowed"
        : "Only https:// URLs are allowed",
    };
  }

  const rawHostname = parsed.hostname.toLowerCase();
  const normalizedHostname = rawHostname.replace(/\.+$/, "");
  if (!normalizedHostname) {
    return { ok: false, reason: "URL hostname is required" };
  }

  // Determine effective port
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : 80;

  const isLoopbackTarget = isStrictLoopbackHostname(normalizedHostname);

  // If http: is only allowed for local Ollama, reject http: for non-loopback hosts
  if (parsed.protocol === "http:" && !options.allowHttp && !isLoopbackTarget) {
    return {
      ok: false,
      reason: "Plaintext http:// is only permitted for local loopback Ollama endpoints",
    };
  }

  if (isLoopbackTarget) {
    if (!allowLocalOllama) {
      return { ok: false, reason: "Loopback/localhost targets are not allowed" };
    }
    if (!Number.isInteger(effectivePort) || !isAllowedOutboundPort(effectivePort, true)) {
      return {
        ok: false,
        reason: `Port ${effectivePort} is not permitted for local Ollama targets`,
      };
    }
    return {
      ok: true,
      url: parsed,
      hostname: normalizedHostname,
      port: effectivePort,
      isLoopbackTarget: true,
    };
  }

  if (!Number.isInteger(effectivePort) || !isAllowedOutboundPort(effectivePort, false)) {
    return {
      ok: false,
      reason: `Port ${effectivePort} is not permitted by outbound URL policy`,
    };
  }

  if (
    BLOCKED_HOSTNAMES.has(normalizedHostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalizedHostname.endsWith(suffix))
  ) {
    return { ok: false, reason: "Internal or reserved hostname is not allowed" };
  }

  // If hostname is a literal IPv4 or IPv6 address, check CIDR policy immediately
  const unbracketed =
    normalizedHostname.startsWith("[") && normalizedHostname.endsWith("]")
      ? normalizedHostname.slice(1, -1)
      : normalizedHostname;

  const looksLikeIpLiteral =
    unbracketed.includes(":") ||
    /^[0-9.]+$/.test(unbracketed) ||
    /^0x[0-9a-f]+$/i.test(unbracketed);

  if (looksLikeIpLiteral && isPrivateOrReservedIp(unbracketed)) {
    return { ok: false, reason: "Private, loopback, or reserved IP addresses are not allowed" };
  }

  return {
    ok: true,
    url: parsed,
    hostname: normalizedHostname,
    port: effectivePort,
    isLoopbackTarget: false,
  };
}

/**
 * Sanitize an href for safe rendering in <a> tags and storage in quick captures.
 * Rejects javascript:, vbscript:, data:, control chars, protocol-relative //evil.com,
 * and backslash bypasses /\evil.com or \\evil.com.
 */
export function sanitizeSafeHref(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject any ASCII control characters (including tabs/newlines used to obfuscate schemes)
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  // Allow safe in-page anchors
  if (trimmed.startsWith("#")) {
    return trimmed;
  }

  // Allow relative paths starting with a single "/" (reject "//" and "/\")
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.includes("\\")) {
      return null;
    }
    return trimmed;
  }

  // Reject leading backslashes (e.g. \\evil.com)
  if (trimmed.startsWith("\\")) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (!(SAFE_HREF_SCHEMES as readonly string[]).includes(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Zip-slip- and filesystem-safe single filename segment sanitizer.
 * Always returns a non-empty, ASCII lowercase slug safe on POSIX and Windows.
 */
export function sanitizeFilename(name: string, fallback: string = "project"): string {
  const cleaned = String(name ?? "")
    .normalize("NFKC")
    .replace(/\u0000/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 50);

  if (!cleaned || cleaned === "." || cleaned === ".." || RESERVED_WINDOWS_FILENAMES.has(cleaned)) {
    return fallback;
  }
  return cleaned;
}

/**
 * Validate and sanitize a relative ZIP archive entry path against Zip-Slip.
 * Strips/rejects drive letters, leading slashes, backslashes, null bytes, and ".." segments.
 */
export function sanitizeZipEntryPath(entryPath: string): string {
  const normalized = String(entryPath ?? "")
    .replace(/\u0000/g, "")
    .replace(/\\/g, "/")
    .replace(/^[a-zA-Z]:/, "")
    .replace(/^\/+/, "");

  const segments = normalized
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");

  if (segments.length === 0) {
    throw new Error("Invalid ZIP entry path");
  }

  const safeSegments = segments.map((seg) => {
    const dotIdx = seg.lastIndexOf(".");
    if (dotIdx > 0 && dotIdx < seg.length - 1) {
      const rawBase = seg
        .slice(0, dotIdx)
        .normalize("NFKC")
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 50);
      const base =
        !rawBase ||
        rawBase === "." ||
        rawBase === ".." ||
        RESERVED_WINDOWS_FILENAMES.has(rawBase.toLowerCase())
          ? "file"
          : rawBase;
      const ext = seg
        .slice(dotIdx + 1)
        .replace(/[^a-zA-Z0-9]/g, "")
        .toLowerCase()
        .slice(0, 12);
      return ext ? `${base}.${ext}` : base;
    }
    return sanitizeFilename(seg, "file");
  });

  return safeSegments.join("/");
}

/**
 * Recursively clone parsed JSON values while stripping __proto__, constructor, and prototype keys.
 */
export function stripPrototypeKeys<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripPrototypeKeys(item)) as unknown as T;
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    clean[key] = stripPrototypeKeys(val);
  }
  return Object.assign({}, clean) as T;
}

/**
 * Redact API keys, bearer tokens, webhook secrets, and query-param keys from strings/logs.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(idfc_[A-Za-z0-9]{8,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(whsec_[A-Za-z0-9+/=]{8,})\b/g, "[REDACTED_SECRET]")
    .replace(/([?&](?:key|api_key|token|secret)=)[^&\s]+/gi, "$1[REDACTED]");
}

function normalizeAllowedOrigin(raw: string): string | null {
  const entry = raw.trim();
  if (!entry || entry === "*" || entry === "null") return null;
  try {
    const parsed = new URL(entry);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
    if (
      (parsed.protocol === "chrome-extension:" || parsed.protocol === "moz-extension:") &&
      parsed.host
    ) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve an explicit or same-origin CORS origin for Quick Capture preflight.
 * Never returns wildcard "*". Returns null when the Origin header is not allowlisted.
 */
export function resolveAllowedCaptureOrigin(
  requestOrigin: string | null | undefined,
  sameOrigin: string,
  configuredOriginsCsv?: string | null,
  appUrl?: string | null
): string | null {
  const trimmed = requestOrigin?.trim();
  if (!trimmed) {
    return sameOrigin;
  }

  const normalizedRequestOrigin = normalizeAllowedOrigin(trimmed);
  if (!normalizedRequestOrigin) {
    return null;
  }

  const allowedOrigins = new Set<string>([sameOrigin]);
  if (appUrl?.trim()) {
    const normalizedApp = normalizeAllowedOrigin(appUrl);
    if (normalizedApp) allowedOrigins.add(normalizedApp);
  }

  if (configuredOriginsCsv?.trim()) {
    for (const rawEntry of configuredOriginsCsv.split(",")) {
      const normalized = normalizeAllowedOrigin(rawEntry);
      if (normalized) allowedOrigins.add(normalized);
    }
  }

  return allowedOrigins.has(normalizedRequestOrigin) ? normalizedRequestOrigin : null;
}
