import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";

// API Token generation and validation utilities
// Tokens are hashed (SHA-256) for storage - never stored in plain text

const TOKEN_PREFIX = "idfc_";
const TOKEN_LENGTH = 32; // Characters after prefix
const TOKEN_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// Largest multiple of TOKEN_ALPHABET.length (62) <= 256 to eliminate modulo bias
const MAX_UNBIASED_BYTE = 256 - (256 % TOKEN_ALPHABET.length); // 248

/**
 * Generate a cryptographically secure random token using rejection sampling
 * (zero modulo bias).
 * Format: idfc_ + 32 alphanumeric characters
 */
export function generateToken(): string {
  let token = TOKEN_PREFIX;
  const buf = new Uint8Array(64);

  while (token.length < TOKEN_PREFIX.length + TOKEN_LENGTH) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && token.length < TOKEN_PREFIX.length + TOKEN_LENGTH; i++) {
      const byte = buf[i];
      if (byte < MAX_UNBIASED_BYTE) {
        token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
      }
    }
  }

  return token;
}

/**
 * Extract the prefix from a token for identification
 * Returns idfc_ + first 4 chars of random part (9 chars total)
 */
export function getTokenPrefix(token: string): string {
  if (!token.startsWith(TOKEN_PREFIX)) {
    throw new Error("Invalid token format");
  }
  return token.slice(0, TOKEN_PREFIX.length + 4);
}

/**
 * Hash a token using SHA-256 for secure storage
 */
export async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time UTF-8 string comparison safe against mismatched byte lengths.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");

  if (bufA.length !== bufB.length) {
    // Perform dummy comparison of equal length to avoid early-return timing delta
    nodeTimingSafeEqual(bufA, bufA);
    return false;
  }

  return nodeTimingSafeEqual(bufA, bufB);
}

/**
 * Validate token format
 */
export function isValidTokenFormat(token: string): boolean {
  if (!token.startsWith(TOKEN_PREFIX)) {
    return false;
  }
  const randomPart = token.slice(TOKEN_PREFIX.length);
  if (randomPart.length !== TOKEN_LENGTH) {
    return false;
  }
  return /^[A-Za-z0-9]+$/.test(randomPart);
}

/**
 * Extract token from Authorization header
 * Expects: "Bearer idfc_..."
 */
export function extractTokenFromHeader(
  authHeader: string | null
): string | null {
  if (!authHeader) {
    return null;
  }
  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7);
  if (!isValidTokenFormat(token)) {
    return null;
  }
  return token;
}

export interface TokenValidationResult {
  valid: true;
  userId: string;
  tokenId: string;
  scopes: string[];
}

export interface TokenValidationError {
  valid: false;
  error: string;
}

export type TokenValidation = TokenValidationResult | TokenValidationError;
