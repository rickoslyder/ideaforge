// API Key encryption/decryption utilities
// Uses authenticated AES-256-GCM with a key derived via PBKDF2-SHA256 from
// ENCRYPTION_SECRET + userId + fresh random salt, with a fresh 96-bit random IV per encrypt.

const ALGORITHM = "AES-GCM";
const KEY_LENGTH = 256;
const IV_LENGTH = 12;
const SALT_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const MIN_SECRET_LENGTH = 16;
const ITERATIONS = 100000;

function encodeBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64(encoded: string): Uint8Array {
  const trimmed = encoded.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error("Invalid encrypted key format");
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(trimmed, "base64"));
  }
  const binary = atob(trimmed);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveKey(
  password: string,
  salt: Uint8Array
): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: ALGORITHM, length: KEY_LENGTH },
    false,
    ["encrypt", "decrypt"]
  );
}

function getEncryptionPassword(userId: string): string {
  const secret = process.env.ENCRYPTION_SECRET?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `ENCRYPTION_SECRET environment variable must be set and at least ${MIN_SECRET_LENGTH} characters`
    );
  }
  if (!userId || typeof userId !== "string" || userId.trim().length === 0) {
    throw new Error("A valid userId is required for key derivation");
  }
  return `${secret}:${userId}`;
}

export async function encryptApiKey(
  apiKey: string,
  userId: string
): Promise<string> {
  if (!apiKey || typeof apiKey !== "string") {
    throw new Error("API key must be a non-empty string");
  }

  const password = getEncryptionPassword(userId);
  const encoder = new TextEncoder();
  const data = encoder.encode(apiKey);

  // Generate fresh random salt and 96-bit IV per encryption
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));

  // Derive key and encrypt with authenticated AES-256-GCM
  const key = await deriveKey(password, salt);
  const encrypted = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv, tagLength: AUTH_TAG_LENGTH * 8 },
    key,
    data
  );

  // Combine salt + iv + ciphertext||authTag
  const combined = new Uint8Array(
    salt.length + iv.length + encrypted.byteLength
  );
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(new Uint8Array(encrypted), salt.length + iv.length);

  return encodeBase64(combined);
}

export async function decryptApiKey(
  encryptedKey: string,
  userId: string
): Promise<string> {
  const password = getEncryptionPassword(userId);
  const combined = decodeBase64(encryptedKey);

  // Must contain salt + iv + at least 16-byte GCM auth tag
  if (combined.byteLength < SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Encrypted API key payload is truncated or malformed");
  }

  const salt = combined.slice(0, SALT_LENGTH);
  const iv = combined.slice(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const encrypted = combined.slice(SALT_LENGTH + IV_LENGTH);

  const key = await deriveKey(password, salt);
  const decrypted = await crypto.subtle.decrypt(
    { name: ALGORITHM, iv, tagLength: AUTH_TAG_LENGTH * 8 },
    key,
    encrypted
  );

  return new TextDecoder().decode(decrypted);
}

// Mask API key for display (show last 4 characters)
export function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 4) {
    return "****";
  }
  return "*".repeat(apiKey.length - 4) + apiKey.slice(-4);
}
