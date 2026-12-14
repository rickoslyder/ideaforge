// The original schema has UUID primary keys. Derive a stable UUIDv8 from the
// server-verified scope and local ID so two concurrent retries cannot both
// insert, even before the optional composite indexes have been installed.
// Existing IDs always take precedence and are never rewritten.
export async function syncIdentity(
  table: "projects" | "messages" | "attachments",
  scope: string,
  localId: string,
): Promise<string> {
  const name = JSON.stringify(["ideaforge-sync-v1", table, scope, localId]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(name),
  );
  const bytes = new Uint8Array(digest, 0, 16);
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
