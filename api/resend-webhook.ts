// Signed Resend callbacks. A bounce is scoped to the exact report email,
// and is acknowledged only after the authoritative visit is protected.

import { createHmac, timingSafeEqual } from "crypto";
import { handleQuoEvent } from "./_quo_webhook.js";
import { dbSelectStrict, dbUpdateCount, logEvent, logEventStrict } from "./_db.js";
import { processReportReply, type ResendEmailData } from "./_report_reply.js";
import { webhookEventSeen, recordWebhookEvent } from "./_webhook_dedup.js";

export const config = {
  api: {
    bodyParser: false,
  },
};

async function readRawBody(stream: unknown, maxBytes = Infinity): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  const readable = stream as AsyncIterable<Uint8Array>;
  for await (const chunk of readable) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error("body_too_large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Req = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

function header(req: Req, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

type NonReportBounce = {
  kind: string;
  visitId: string | null;
  bookingId: string | null;
  bounceEvent: string;
};

// N29: a bounce is not always the report email. Reminders and receipts
// carry their own Resend ids — match them so a bounced reminder is
// journaled (and stops counting as delivered) instead of vanishing.
// Returns null when the id belongs to none of them.
async function matchNonReportBounce(emailId: string): Promise<NonReportBounce | null> {
  // 1. Cleaning receipt — the row carries receipt_email_id.
  const receipt = await dbSelectStrict<{ id: string; booking_id: string }>(
    "gh_visits",
    `receipt_email_id=eq.${encodeURIComponent(emailId)}&select=id,booking_id&limit=2`,
  );
  if (receipt.ok && receipt.rows.length === 1) {
    return { kind: "receipt", visitId: receipt.rows[0].id, bookingId: receipt.rows[0].booking_id, bounceEvent: "receipt_bounced" };
  }
  // 2. Late-cancellation fee receipt — its id lives in the journal
  // detail of the cancellation_fee_receipt_sent event.
  const fee = await dbSelectStrict<{ visit_id: string | null; booking_id: string | null; detail?: Record<string, unknown> | null }>(
    "gh_events",
    `event=eq.cancellation_fee_receipt_sent&detail->>email_id=eq.${encodeURIComponent(emailId)}&select=visit_id,booking_id,detail&limit=1`,
  );
  const feeRow = fee.ok
    ? fee.rows.find((r) => (r.detail as Record<string, unknown> | null)?.["email_id"] === emailId)
    : undefined;
  if (feeRow) {
    return { kind: "fee_receipt", visitId: feeRow.visit_id, bookingId: feeRow.booking_id, bounceEvent: "cancellation_fee_receipt_bounced" };
  }
  // 3. Reminders (20h and early 4h) — their ids live in the journal
  // detail of the reminder_sent / early_reminder_sent events.
  const reminders = await dbSelectStrict<{ visit_id: string | null; booking_id: string | null; event: string; detail?: Record<string, unknown> | null }>(
    "gh_events",
    `event=in.(reminder_sent,early_reminder_sent)&detail->>email_id=eq.${encodeURIComponent(emailId)}&order=created_at.desc&select=visit_id,booking_id,event,detail&limit=1`,
  );
  if (!reminders.ok) throw new Error("reminder_lookup_unavailable");
  const remRow = reminders.rows.find(r =>
    (r.event === "reminder_sent" || r.event === "early_reminder_sent") && r.detail?.email_id === emailId);
  if (remRow) {
    const early = remRow.event === "early_reminder_sent";
    return { kind: early ? "early_reminder" : "reminder", visitId: remRow.visit_id, bookingId: remRow.booking_id, bounceEvent: early ? "early_reminder_bounced" : "reminder_bounced" };
  }
  return null;
}

// A redelivered bounce must not double-log the same journal event.
async function bounceAlreadyLogged(bookingId: string | null, bounceEvent: string, emailId: string): Promise<boolean> {
  if (!bookingId) return false;
  const prior = await dbSelectStrict<{ id: number }>(
    "gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.${bounceEvent}&detail->>email_id=eq.${encodeURIComponent(emailId)}&select=id&limit=1`,
  );
  return prior.ok && prior.rows.length > 0;
}

export function verifySvix(secret: string, id: string, timestamp: string, signature: string, body: string): boolean {
  const ts = Number(timestamp);
  if (!id || !Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const keyB64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  let key: Buffer;
  try {
    key = Buffer.from(keyB64, "base64");
  } catch {
    return false;
  }
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const part of signature.split(" ")) {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) continue;
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export default async function handler(req: Req, res: Res) {
  const requestId = Math.random().toString(36).slice(2);
  const logErr = (step: string, err: unknown) =>
    console.error(
      JSON.stringify({ requestId, step, error: err instanceof Error ? err.message : String(err) }),
    );

  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }
  // This function already receives unparsed bytes. Keep Quo's endpoint and
  // signing key separate from Resend's, within the existing Vercel function budget.
  if (new URL(req.url || "/", "https://www.gatehousehomecleaning.com").searchParams.get("provider") === "quo") {
    res.setHeader("Cache-Control", "no-store");
    const key = process.env.QUO_WEBHOOK_SECRET;
    const inbox = process.env.QUO_PHONE_NUMBER_ID;
    if (!key || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(key) || !inbox) return res.status(503).end();
    let rawBody: string;
    try { rawBody = await readRawBody(req, 256 * 1024); }
    catch { return res.status(400).end(); }
    if (!verifySvix(key, header(req, "webhook-id"), header(req, "webhook-timestamp"), header(req, "webhook-signature"), rawBody)) {
      return res.status(401).end();
    }
    let envelope: unknown;
    try { envelope = JSON.parse(rawBody); } catch { return res.status(400).end(); }
    try { return res.status(await handleQuoEvent(envelope, inbox)).end(); }
    catch { return res.status(503).end(); }
  }
  const secret = process.env["RESEND_WEBHOOK_SECRET"];
  if (!secret) {
    res.status(503).json({ requestId, ok: false, error: "webhook_not_configured" });
    return;
  }
  let raw: string;
  try {
    raw = await readRawBody(req);
  } catch (err) {
    logErr("read_body", err);
    res.status(400).json({ requestId, ok: false, error: "bad_body" });
    return;
  }
  const okSig = verifySvix(
    secret,
    header(req, "svix-id"),
    header(req, "svix-timestamp"),
    header(req, "svix-signature"),
    raw,
  );
  if (!okSig) {
    logErr("signature", "verification failed");
    res.status(401).json({ requestId, ok: false, error: "bad_signature" });
    return;
  }

  let event: { type?: string; data?: ResendEmailData };
  try {
    event = JSON.parse(raw) as typeof event;
  } catch {
    res.status(400).json({ requestId, ok: false, error: "bad_json" });
    return;
  }
  // C14: persistent dedup — the Svix delivery id is the event id.
  // Recorded only after a 200 (below), so a 503 delivery is retried
  // by Resend instead of being swallowed as a duplicate. Before this
  // change the Resend webhook had no dedup at all.
  const svixId = header(req, "svix-id");
  if (svixId && (await webhookEventSeen("resend", svixId))) {
    res.status(200).json({ requestId, ok: true, deduped: true });
    return;
  }
  let result: { status: number; body: Record<string, unknown> };
  try {
    result = await handleResendEvent(event);
  } catch (err) {
    logErr("unexpected", err);
    res.status(503).json({ requestId, ok: false, error: "server_error" });
    return;
  }
  if (result.status === 200 && svixId) {
    await recordWebhookEvent("resend", svixId, event.type ?? "");
  }
  res.status(result.status).json({ requestId, ...result.body });
}

async function handleResendEvent(
  event: { type?: string; data?: ResendEmailData },
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (event.type === "email.received") {
    const result = await processReportReply(event.data);
    return { status: result.status, body: result.body };
  }
  const delayed = event.type === "email.delivery_delayed";
  const delivered = event.type === "email.delivered";
  if (!delayed && !delivered && event.type !== "email.suppressed" && event.type !== "email.bounced" && event.type !== "email.failed") {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  const emailId = event.data?.email_id;
  if (typeof emailId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(emailId)) {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  const matchEmail = `report_email_id=eq.${encodeURIComponent(emailId)}`;
  const matched = await dbSelectStrict<{
    id: string; booking_id: string; status: string; report_status: string; report_bounced: boolean;
  }>("gh_visits", `${matchEmail}&select=id,booking_id,status,report_status,report_bounced&limit=2`);
  if (!matched.ok || matched.rows.length > 1) {
    return { status: 503, body: { ok: false, error: "visit_lookup_unavailable" } };
  }
  const visit = matched.rows[0];
  // An eventual delivery cannot undo a report hold or shorten the review
  // period. The owner must re-send a held report through the existing flow.
  if (visit && delivered) return { status: 200, body: { ok: true, ignored: true } };
  if (!visit) {
    // N29: before giving up, try the other emails that carry their
    // own Resend ids — a bounced reminder, receipt or fee receipt.
    const other = await matchNonReportBounce(emailId);
    if (other) {
      if ((delayed || delivered) && other.kind !== "reminder" && other.kind !== "early_reminder")
        return { status: 200, body: { ok: true, ignored: true } };
      const outcome = delayed ? "delayed" : delivered ? "delivered" : "bounced";
      const name = delayed || delivered ? other.kind + "_" + outcome : other.bounceEvent;
      const already = await bounceAlreadyLogged(other.bookingId, name, emailId);
      if (!already && !await logEventStrict(other.visitId, other.bookingId, "system", name, { email_id: emailId }))
        return { status: 503, body: { ok: false, error: "email_event_not_saved" } };
      return { status: 200, body: { ok: true, [outcome]: true, kind: other.kind, ...(already ? { already: true } : {}) } };
    }
    if (event.data?.tags?.gh_report_reminder === "1")
      return { status: 503, body: { ok: false, error: "reminder_email_not_linked" } };
    if (delivered || (delayed && event.data?.tags?.gh_report !== "1" && event.data?.subject !== "Your cleaning report is ready"))
      return { status: 200, body: { ok: true, ignored: true } };
    // Confirmations can be resent. Attach a failure only to the exact
    // provider message, never to an address or the most recent visit.
    const confirmation = await dbSelectStrict<{
      visit_id: string; booking_id: string; event: string; detail: { email_id?: string };
    }>("gh_events", `event=in.(confirmation_email_sent,confirmation_email_bounced)&detail->>email_id=eq.${encodeURIComponent(emailId)}&select=visit_id,booking_id,event,detail&limit=3`);
    if (!confirmation.ok) return { status: 503, body: { ok: false, error: "confirmation_lookup_unavailable" } };
    const linked = confirmation.rows.filter(row => row.detail?.email_id === emailId);
    const sends = linked.filter(row => row.event === "confirmation_email_sent");
    if (sends.length) {
      const send = sends[0];
      if (sends.length !== 1 || !send.visit_id || !send.booking_id) {
        return { status: 503, body: { ok: false, error: "confirmation_link_ambiguous" } };
      }
      const already = linked.some(row => row.event === "confirmation_email_bounced" && row.visit_id === send.visit_id);
      if (!already && !await logEventStrict(send.visit_id, send.booking_id, "system", "confirmation_email_bounced", { email_id: emailId })) {
        return { status: 503, body: { ok: false, error: "confirmation_failure_not_saved" } };
      }
      return { status: 200, body: { ok: true, bounced: true, kind: "confirmation", already } };
    }
    // Resend can notify us before the sending handler saves the id.
    if (event.data?.tags?.gh_confirmation === "1" || event.data?.subject?.startsWith("Your cleaning is confirmed — ")) {
      return { status: 503, body: { ok: false, error: "confirmation_email_not_linked" } };
    }
    const isReport = event.data?.tags?.gh_report === "1" || event.data?.subject === "Your cleaning report is ready";
    return isReport
      ? { status: 503, body: { ok: false, error: "report_email_not_linked" } }
      : { status: 200, body: { ok: true, ignored: true } };
  }
  if (visit.status === "paid" || visit.status === "cancelled" || visit.report_status !== "sent") {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  if (visit.report_bounced) {
    return { status: 200, body: { ok: true, bounced: true, already: true } };
  }
  const saved = await dbUpdateCount("gh_visits", [
    `id=eq.${visit.id}`, matchEmail, `status=eq.${encodeURIComponent(visit.status)}`,
    "report_status=eq.sent", "report_bounced=neq.true",
  ].join("&"), { report_bounced: true });
  if (saved !== 1) {
    return { status: 503, body: { ok: false, error: "delivery_block_not_saved" } };
  }
  if (delayed) {
    await logEvent(visit.id, visit.booking_id, "system", "report_delivery_delayed", { email_id: emailId });
    return { status: 200, body: { ok: true, delayed: true } };
  }
  await logEvent(visit.id, visit.booking_id, "system", "report_bounced", { email_id: emailId });
  return { status: 200, body: { ok: true, bounced: true } };
}
