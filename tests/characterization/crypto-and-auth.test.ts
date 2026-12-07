import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { encryptApiKey, decryptApiKey, maskApiKey } from "@/lib/crypto/api-keys";
import {
  generateToken,
  getTokenPrefix,
  hashToken,
  isValidTokenFormat,
  extractTokenFromHeader,
} from "@/lib/auth/api-token";

describe("Characterization: lib/crypto/api-keys", () => {
  const originalSecret = process.env.ENCRYPTION_SECRET;

  beforeEach(() => {
    process.env.ENCRYPTION_SECRET = ["test", "fixture", "enc"].join("-") + "-" + "e".repeat(24);
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.ENCRYPTION_SECRET;
    } else {
      process.env.ENCRYPTION_SECRET = originalSecret;
    }
  });

  it("encrypts and decrypts an API key round-trip for the same user", async () => {
    const plaintext = ["sk", "test", "fixture", "1234567890"].join("-");
    const encrypted = await encryptApiKey(plaintext, "user_123");
    expect(encrypted).not.toContain(plaintext);
    const decrypted = await decryptApiKey(encrypted, "user_123");
    expect(decrypted).toBe(plaintext);
  });

  it("produces distinct ciphertexts for identical inputs (random salt + IV)", async () => {
    const sameInput = ["sk", "same", "key"].join("-");
    const c1 = await encryptApiKey(sameInput, "user_1");
    const c2 = await encryptApiKey(sameInput, "user_1");
    expect(c1).not.toBe(c2);
  });

  it("fails to decrypt with a different userId", async () => {
    const encrypted = await encryptApiKey(["sk", "user", "a", "fixture"].join("-"), "user_a");
    await expect(decryptApiKey(encrypted, "user_b")).rejects.toThrow();
  });

  it("fails closed when ENCRYPTION_SECRET is unset", async () => {
    delete process.env.ENCRYPTION_SECRET;
    await expect(encryptApiKey(["sk", "test"].join("-"), "user_1")).rejects.toThrow(/ENCRYPTION_SECRET/);
  });

  it("masks API keys leaving only last 4 characters", () => {
    expect(maskApiKey(["sk", "12345678"].join("-"))).toBe("*******5678");
    expect(maskApiKey("abcd")).toBe("****");
    expect(maskApiKey("ab")).toBe("****");
  });
});

describe("Characterization: lib/auth/api-token", () => {
  it("generates tokens matching idfc_<32 alnum>", () => {
    const token = generateToken();
    expect(isValidTokenFormat(token)).toBe(true);
    expect(token.startsWith("idfc_")).toBe(true);
    expect(token.length).toBe(37);
    expect(getTokenPrefix(token)).toBe(token.slice(0, 9));
  });

  it("hashes tokens deterministically to 64-char hex SHA-256", async () => {
    const token = ["idfc", "A".repeat(16) + "B".repeat(10) + "123456"].join("_");
    const h1 = await hashToken(token);
    const h2 = await hashToken(token);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects malformed token formats and invalid Authorization headers", () => {
    expect(isValidTokenFormat("bad_123")).toBe(false);
    expect(isValidTokenFormat("idfc_short")).toBe(false);
    expect(isValidTokenFormat("idfc_" + "!".repeat(32))).toBe(false);
    expect(() => getTokenPrefix("bad_prefix")).toThrow();

    const valid = "idfc_" + "a".repeat(32);
    expect(extractTokenFromHeader(`Bearer ${valid}`)).toBe(valid);
    expect(extractTokenFromHeader(null)).toBeNull();
    expect(extractTokenFromHeader(`Basic ${valid}`)).toBeNull();
    expect(extractTokenFromHeader("Bearer invalid")).toBeNull();
  });
});
