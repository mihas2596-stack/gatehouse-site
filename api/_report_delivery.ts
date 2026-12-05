import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { dbUpdateCount } from "./_db.js";
import type { Checklist } from "./_room_report.js";

// Keep the exact request for a provider retry. It contains a private client
// link, so encrypt it at rest and never include it in a cabinet response.
type Snapshot = NonNullable<Checklist["delivery"]>;
function key(visitId: string) {
  const secret = process.env.BOOKING_LINK_SECRET || process.env.STRIPE_SECRET_KEY;
  if (!secret) throw new Error("Missing report delivery key");
  return createHash("sha256").update("report-delivery:" + visitId + ":" + secret).digest();
}

function seal(visitId: string, body: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(visitId), iv);
  const bytes = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
}

export function canReplayDelivery(snapshot: Snapshot): boolean {
  // Leave a margin before the provider drops its 24-hour idempotency key.
  const age = Date.now() - Date.parse(snapshot.first_at ?? snapshot.at);
  return Number.isFinite(age) && age < 23.9 * 3600_000;
}

async function deliver(visitId: string, snapshot: Snapshot, providerKey: string) {
  const bytes = Buffer.from(snapshot.sealed, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key(visitId), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const body = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
  return fetch("https://api.resend.com/emails", { method: "POST", body,
    headers: { Authorization: "Bearer " + providerKey, "Content-Type": "application/json",
      "Idempotency-Key": "report/" + visitId + "/" + (snapshot.first_at ?? snapshot.at) }, signal: AbortSignal.timeout(15000) });
}

export async function sendReportEmail(visitId: string, checklist: Checklist | null, at: string, providerKey: string, body: string, pending?: Snapshot, photoIds?: string[]) {
  if (!visitId || !checklist?.rooms.some((r) => r.result)) {
    return fetch("https://api.resend.com/emails", { method: "POST", body,
      headers: { Authorization: "Bearer " + providerKey, "Content-Type": "application/json" }, signal: AbortSignal.timeout(15000) });
  }
  // A rolled-back owner publication can still have reached the provider.
  // Reserve the new database claim against the original body and key.
  const snapshot = pending
    ? { at, first_at: pending.first_at ?? pending.at, sealed: pending.sealed, ...(pending.photo_ids ? { photo_ids: pending.photo_ids } : {}) }
    : { at, sealed: seal(visitId, body), ...(photoIds ? { photo_ids: photoIds } : {}) };
  const saved = await dbUpdateCount("gh_visits", `id=eq.${visitId}&report_status=eq.sent&report_sent_at=eq.${encodeURIComponent(at)}`,
    { checklist: { ...checklist, delivery: snapshot } });
  if (saved !== 1) throw new Error("Report delivery could not be reserved");
  return deliver(visitId, snapshot, providerKey);
}

export async function retryReportEmail(visitId: string, snapshot: Snapshot, providerKey: string) {
  // Resend remembers keys for 24 hours. An unknown outcome beyond its
  // retention window requires a delivery lookup, never a blind second email.
  if (!canReplayDelivery(snapshot)) return { error: "delivery_lookup_required" } as const;
  try {
    const response = await deliver(visitId, snapshot, providerKey);
    if (!response.ok) return { error: "report_email_failed" } as const;
    const message = await response.json() as { id?: string };
    if (!message.id) return { error: "report_email_id_missing" } as const;
    return { id: message.id } as const;
  } catch { return { error: "report_email_failed" } as const; }
}
