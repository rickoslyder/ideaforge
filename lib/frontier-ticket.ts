import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// The collector never receives a Clerk session or the signing key.
function signature(value: string) {
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) throw Error("Clerk is not configured");
  return createHmac("sha256", secret)
    .update("ideaforge/journal/v1\0" + value)
    .digest("hex");
}
export function issueTicket(userId: string, now = Date.now()) {
  const account = createHash("sha256")
    .update("frontier\0" + userId)
    .digest("hex");
  const payload = account + "." + (now + 60000);
  return payload + "." + signature(payload);
}
export function verifyTicket(ticket: string, now = Date.now()) {
  if (!/^[a-f0-9]{64}\.\d{13}\.[a-f0-9]{64}$/.test(ticket)) return null;
  const [account, exp, mac] = ticket.split(".");
  if (+exp <= now || +exp > now + 60000) return null;
  const expected = signature(account + "." + exp);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(mac))
    ? account
    : null;
}
