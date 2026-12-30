import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { dbConfigured, dbSelectStrict, logEventStrict } from "./_db.js";

type Snapshot = { sealed: string; prepared_at: string };
type DeliveryKind = "receipt" | "payment_failed" | `visit-${string}` | `reminder-${string}`;
type DeliveryResult = { ok: boolean; id?: string; error?: string };

function encryptionKey(secretKey: string, bookingId: string, kind: DeliveryKind) {
  return createHash("sha256").update(`gatehouse-email:${kind}:${bookingId}:${process.env.BOOKING_LINK_SECRET || secretKey}`).digest();
}

function seal(body: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function open(sealed: string, key: Buffer): string {
  const bytes = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

// Persist the complete provider request before its first send. Booking links
// use a random encryption nonce, so reconstructing an email on retry changes
// the body and makes the provider reject an otherwise stable idempotency key.
// The snapshot contains a private link and is encrypted at rest.
export async function sendPreparedClientEmail(input: {
  secretKey: string; providerKey: string; bookingId: string; visitId: string | null;
  kind: DeliveryKind; body: string;
}): Promise<DeliveryResult> {
  const { bookingId, visitId, kind, providerKey } = input;
  let body = input.body;
  if (dbConfigured() && visitId) {
    const event = `${kind}_email_prepared`;
    const prior = await dbSelectStrict<{ event: string; detail: Snapshot }>("gh_events",
      `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.${event}&order=id.asc&limit=1`);
    if (!prior.ok) return { ok: false, error: "email_snapshot_unreadable" };
    let snapshot = prior.rows.find(row => row.event === event)?.detail;
    const key = encryptionKey(input.secretKey, bookingId, kind);
    if (!snapshot) {
      snapshot = { sealed: seal(body, key), prepared_at: new Date().toISOString() };
      if (!await logEventStrict(visitId, bookingId, "system", event, snapshot)) {
        return { ok: false, error: "email_snapshot_unsaved" };
      }
    }
    // Beyond the provider's minimum 24h retention, an uncertain send needs
    // delivery lookup. Never issue a blind second email under an expired key.
    const age = Date.now() - Date.parse(snapshot.prepared_at);
    if (!Number.isFinite(age) || age < 0 || age >= 23.9 * 3600_000) {
      return { ok: false, error: "email_delivery_lookup_required" };
    }
    try { body = open(snapshot.sealed, key); }
    catch { return { ok: false, error: "email_snapshot_unreadable" }; }
  }
  try {
    const idempotencyKey = kind.startsWith("reminder-") || kind.startsWith("visit-")
      ? `gh-${kind}`
      : `gh-${kind === "receipt" ? "receipt" : "payment-failed"}-${bookingId}`;
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST", body,
      headers: { Authorization: `Bearer ${providerKey}`, "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return { ok: false, error: "email_delivery_failed" };
    const result = await response.json() as { id?: string };
    return typeof result.id === "string" && result.id
      ? { ok: true, id: result.id } : { ok: false, error: "email_id_missing" };
  } catch { return { ok: false, error: "email_delivery_unknown" }; }
}
