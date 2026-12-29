import { readPriority } from "./_visit_priority.js";
import { authorizeSmsVisitScope, bookingReadToken, type SmsVisitScope } from "./_booking_links.js";
import { teamApprovalOnly, customerRooms, roomPhotosBlocked, type Checklist } from "./_room_report.js";
// /api/report — client-facing photo-report portal endpoint.
//
// The client reaches /report?bt=<booking token> from the "your report is
// ready" email. The token (same v2 AES-256-GCM booking link as /save-card)
// is the only credential: it identifies the booking, nothing more.
//
//   GET  /api/report?bt=...        → report state + photos + deadline
//   POST /api/report {bt, action: "approve"|"issue", reason?}
//
// State lives in Stripe Customer metadata (written by booking-action's
// send_report and by this endpoint):
//   gh_state: ... → report_sent → approved → payment_pending → paid
//             report_sent → issue_open (blocks any charge until resolved)
//   gh_report_sent_at (ISO), gh_report_version, gh_rp_0..3 (photo URL JSON
//   chunks, 450 chars each — Stripe metadata values cap at 500 chars),
//   gh_report_client_action, gh_report_responded_at.
// Safety: approve/issue require a sent report; issue after paid is refused
// (a paid visit needs the refund flow, not a state flip); approve while an
// issue is open is the client withdrawing their own issue — allowed, and it
// re-checks happen server-side at charge time anyway.

import { createHmac, timingSafeEqual, createDecipheriv, createHash } from "crypto";
import { dbConfigured, dbRpc, dbSelectStrict, dbInsert, dbUpdate, dbUpdateCount, logEvent, logEventStrict, storageSignDownload, storagePut } from "./_db.js";
import { sendReceiptEmailOnce, sendPaymentFailedEmailOnce } from "./booking-action.js";
import { loadBookingFrequency } from "./_booking_frequency.js";
import { clientApprovedEvent, issueStateFrom, latestIssueDecision, everWaivedDecision } from "./_payment_basis.js";
import { ownerNotificationEmail, ownerPanelUrl } from "./_owner_email.js";
import { CLIENT_PHOTO_URL_TTL_SECONDS, PHOTO_RETENTION_MS, photoDownloadTtl, photoPublicationSentAt, photoRetentionExpiresAt } from "./_photo_policy.js";
import { loadPhotoPublications } from "./_photo_retention.js";

import { chargeVisit } from "./_payment_obligation.js";
import { listCustomerCards } from "./card-status.js";
import { pickCustomerByEmail, pickCard, confirmedPaymentMethodId, resolveCustomerByRowId } from "./_stripe_customer.js";
import { autoChargeDeadlineMs, effectiveVisitDate, isFutureVisitDate } from "./_visit_date.js";
// G3: isFutureVisitDate is the shared, calendar-validated copy from
// api/_visit_date.ts (an impossible date like "2026-13-40" is never
// future). The regex-only local copy used to read it as future.
// Re-exported so existing imports keep working.
export { isFutureVisitDate };

// Booking-scoped truth: the Stripe customer is shared by every booking of
// one email, so its metadata may describe a different booking. gh_visits
// (pinned at submission) and gh_events (per-booking journal) win for any
// booking the customer is not currently bound to.
type BookingRow = {
  is_test?: boolean;
  service?: string | null;
  id: string; booking_id: string; status: string | null;
  amount_cents: number | null; report_sent_at: string | null;
  report_status: string | null; receipt_email_id?: string | null;
  report_bounced: boolean | null; cleaner_name: string | null;
  visit_date?: string | null;
  issue_open?: boolean | null; issue_ever?: boolean | null;
  // Waive durability (fix round 2): the `charge_waived` column
  // (migration 20261112_charge_waived). Absent (not yet migrated) =
  // undefined at runtime, which reads as "not waived".
  charge_waived?: boolean | null;
  // Re-clean durability (task 4, 12.11.2026): the `reclean_*` columns
  // (migration 20261112_reclean_fields). Absent (not yet migrated) =
  // undefined at runtime, which reads as "no re-clean arranged" and
  // the journal (issue_resolved / issue_decision) is the fallback.
  reclean_date?: string | null;
  reclean_cleaner_id?: string | null;
  reclean_cleaner_name?: string | null;
  reclean_status?: string | null;
  checklist?: Checklist | null;
  no_photo_zones?: string | null;
  stripe_customer_id?: string | null;
  cleaner_profile?: unknown;
};
// Cleaner photo from the per-visit profile (v2): the row is the truth,
// mirroring rowCleanerPhoto in api/visit.ts. The report page shows the
// cleaner's photo (or the generic fallback icon) next to "Cleaned by".
function rowCleanerPhoto(row: BookingRow | null): string {
  const raw = row?.cleaner_profile;
  if (raw && typeof raw === "object") {
    const photo = (raw as Record<string, unknown>)["photo"];
    return typeof photo === "string" ? photo : "";
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const photo = (parsed as Record<string, unknown>)["photo"];
        return typeof photo === "string" ? photo : "";
      }
    } catch { /* fall through */ }
  }
  return "";
}
type BookingEvent = { event: string; detail: Record<string, unknown> | null; created_at: string; actor?: string };
// RA04: strict loaders that tell "no row" apart from "the DB could
// not be read". A state-changing POST must fail closed on a read
// error, never silently fall back to shared customer metadata.
async function latestBookingRowStrict(bookingId: string): Promise<{ ok: boolean; row: BookingRow | null }> {
  if (!dbConfigured()) return { ok: true, row: null };
  const r = await dbSelectStrict<BookingRow>(
    "gh_visits",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
  );
  if (!r.ok) return { ok: false, row: null };
  return { ok: true, row: r.rows[0] ?? null };
}
async function bookingEventsStrict(bookingId: string): Promise<{ ok: boolean; events: BookingEvent[] }> {
  if (!dbConfigured()) return { ok: true, events: [] };
  const r = await dbSelectStrict<BookingEvent>(
    "gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=created_at.desc&limit=60`,
  );
  if (!r.ok) return { ok: false, events: [] };
  return { ok: true, events: r.rows };
}
const latestEvent = (events: BookingEvent[], name: string): BookingEvent | null =>
  events.find((e) => e.event === name) ?? null;
const evStr = (ev: BookingEvent | null, key: string): string =>
  ev && typeof ev.detail?.[key] === "string" ? (ev.detail[key] as string) : "";
function issueOpenFrom(events: BookingEvent[]): boolean {
  const opened = latestEvent(events, "issue_opened");
  if (!opened) return false;
  const resolved = latestEvent(events, "issue_resolved");
  return !resolved || resolved.created_at < opened.created_at;
}

// C26 / Terms §7 + §10.2: the two complaint windows. §7: a missed-item
// issue must be reported within 24h after the photo report is sent.
// §10.2: a damage claim must be submitted within 48h of service
// completion, else it is waived. No completion timestamp is stored, so
// completion is the END of the visit day (visit_date, UTC); when the
// visit date is unknown the report publication stands in for it. A
// window is enforced only when its anchor parses — an unparseable
// anchor fails open (the complaint is accepted), never closed.
const REPORT_ISSUE_WINDOW_MS = 24 * 3600 * 1000;
const DAMAGE_CLAIM_WINDOW_MS = 48 * 3600 * 1000;
function reportIssueWindowEnds(sentAt: string | null): number | null {
  const sentMs = Date.parse(sentAt ?? "");
  return Number.isFinite(sentMs) ? sentMs + REPORT_ISSUE_WINDOW_MS : null;
}
function damageClaimWindowEnds(row: BookingRow | null, sentAt: string | null): number | null {
  const dayMs = Date.parse(row?.visit_date ?? "");
  if (Number.isFinite(dayMs)) return dayMs + 24 * 3600 * 1000 + DAMAGE_CLAIM_WINDOW_MS;
  const sentMs = Date.parse(sentAt ?? "");
  return Number.isFinite(sentMs) ? sentMs + DAMAGE_CLAIM_WINDOW_MS : null;
}
// G3: the approve gate and the cleaner submit gate share one date
// rule (effectiveGateDate — the mirror of api/cleaner.ts): the
// re-clean date when one is scheduled, else the effective visit date
// (confirmed date when set, else the scheduled date).
export function effectiveGateDate(
  recleanDate: string,
  confirmedDate: string,
  visitDate: string | null | undefined,
): string {
  return recleanDate || effectiveVisitDate(confirmedDate, visitDate);
}

/** G3: the re-clean date from the journal, mirroring
 * journalRecleanDate in api/cleaner.ts — the fallback for rows
 * arranged before migration 20261112_reclean_fields. DA-01: the date
 * lives on the issue_decision event (issue_arrange_reclean logs
 * reclean_date there); the legacy resolve path logs it on
 * issue_resolved instead. A date counts only when the latest decision
 * was a re-clean; any other decision means no re-clean was arranged.
 * When both events exist, the NEWER agreement wins — the arrange
 * path leaves the issue open, so a later legacy resolve can re-agree
 * the date; a dateless newer agreement means no date is agreed.
 * Events are newest-first, so the first match is the latest. */
function journalRecleanDateFromEvents(events: BookingEvent[]): string {
  const decision = events.find((e) => e.event === "issue_decision");
  const decided = decision?.detail?.["decision"];
  if (typeof decided === "string" && decided !== "reclean") return "";
  const resolved = events.find((e) => e.event === "issue_resolved");
  const valid = (d: unknown): string =>
    typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
  const dValid = valid(decision?.detail?.["reclean_date"]);
  const rValid = valid(resolved?.detail?.["reclean_date"]);
  if (decision && resolved) {
    return resolved.created_at > decision.created_at ? rValid : dValid;
  }
  return dValid || rValid;
}

function approvalDateBlock(row: BookingRow | null, events: BookingEvent[], meta: Record<string, string>) {
  const scheduledReclean = row?.reclean_status === "scheduled" && typeof row.reclean_date === "string"
    ? row.reclean_date
    : "";
  const recleanDate = scheduledReclean || journalRecleanDateFromEvents(events);
  const confirmedDate = evStr(latestEvent(events, "visit_confirmed"), "date") || meta["gh_confirmed_date"] || "";
  const date = effectiveGateDate(recleanDate, confirmedDate, row?.visit_date);
  return isFutureVisitDate(date) ? { date, reclean: Boolean(recleanDate) } : null;
}

async function findCustomerByEmail(
  secretKey: string,
  email: string,
  bookingId?: string | null,
): Promise<{ id: string; metadata: Record<string, string>; email?: string; name?: string } | null> {
  const query = `email:'${email.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query, limit: "10" })}`);
  const list = res.ok
    ? ((res.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [])
    : [];
  // C13: never take list[0] unchecked — the pick requires an exact
  // email match and prefers the customer bound to this booking.
  const picked = pickCustomerByEmail(list, email, bookingId);
  return picked
    ? { id: picked.id, metadata: picked.metadata ?? {}, email: picked.email, name: picked.name }
    : null;
}
function buildEffectiveMeta(row: BookingRow, events: BookingEvent[]): Record<string, string> {
  const confirmEv = latestEvent(events, "visit_confirmed");
  const opened = latestEvent(events, "issue_opened");
  const resolved = latestEvent(events, "issue_resolved");
  // An operator approval is not client consent (G3): it must not surface
  // as an approved report here either. P01: a superseded approval (a newer
  // report was published after it) is not consent for the new report.
  const approvedEv = clientApprovedEvent(events);
  const cancelledEv = latestEvent(events, "visit_cancelled");
  const issueOpen = issueStateFrom(events, row.issue_open, row.issue_ever).open;
  // M5: a failed approve-charge must survive a page reload. Without this,
  // the journal's payment_failed was invisible here and the customer saw
  // "approved — payment is being completed" with no retry path.
  const failedEv = events.find(e => e.event === "payment_failed" || e.event === "payment_requires_action") ?? null;
  const succeededEv = latestEvent(events, "payment_succeeded");
  const paymentFailed = Boolean(
    failedEv && (!succeededEv || succeededEv.created_at < failedEv.created_at),
  );
  // H1: an unknown charge outcome must survive a reload like a failed
  // charge does (M5) — never resurface as "approved". Any of the
  // unknown-outcome journal events counts; a later success or a later
  // confirmed failure supersedes it.
  const unknownEv = events.reduce<BookingEvent | null>((best, e) => {
    if (e.event !== "payment_unknown" && e.event !== "payment_unconfirmed" && e.event !== "payment_create_unknown") return best;
    return !best || e.created_at > best.created_at ? e : best;
  }, null);
  const paymentUnknown = Boolean(
    unknownEv &&
    (!succeededEv || succeededEv.created_at < unknownEv.created_at) &&
    (!failedEv || failedEv.created_at < unknownEv.created_at),
  );
  return {
    gh_state: row.status === "paid" ? "paid"
      : row.status === "refunded" ? "refunded"
      : row.status === "cancelled" || cancelledEv ? "cancelled"
      : issueOpen ? "issue_open"
      : paymentFailed ? "payment_failed"
      : paymentUnknown ? "payment_unknown"
      : approvedEv ? "approved" : "",
    gh_report_sent_at: row.report_sent_at ?? "",
    gh_report_amount_cents: row.amount_cents != null ? String(row.amount_cents) : "",
    gh_first_price_cents: row.amount_cents != null ? String(row.amount_cents) : "",
    gh_report_bounced: row.report_bounced ? "1" : "",
    gh_rp_source: row.report_sent_at ? "db" : "",
    gh_confirmed_date: evStr(confirmEv, "date"),
    gh_issue_open: issueOpen ? "1" : "",
    gh_issue_reason: issueOpen ? evStr(opened, "reason") : "",
    // C10: whose words is the reason? Only a client-filed issue
    // (journal actor "client", filed from the report page) may ever
    // render as "You told us". An owner-opened dispute (actor
    // "owner") and the report-email auto-issue (actor "client" but
    // via "report_email" — canned text, not the client's words) are
    // operator notes. Unknown (no journal, e.g. the legacy
    // Stripe-metadata fallback) is "" — the UI treats anything but
    // "client" as an operator note.
    gh_issue_source: !issueOpen
      ? ""
      : opened?.actor === "client" && opened.detail?.["via"] !== "report_email"
        ? "client"
        : "operator",
    gh_issue_room: issueOpen ? evStr(opened, "room") : "",
    gh_issue_resolved_at: resolved && !issueOpen ? resolved.created_at : "",
    // Task 4: the re-clean date lives on the row now — prefer it over
    // the journal (which caps at 60 events). The journal is the
    // fallback until migration 20261112_reclean_fields is applied.
    // (Still gated on resolved && !issueOpen like before: this field
    // feeds the "resolved" record; the live re-clean date for an open
    // issue is surfaced separately as reclean_date in the view.)
    gh_reclean_date:
      typeof row.reclean_date === "string" && row.reclean_date
        ? row.reclean_date
        : resolved && !issueOpen
          ? journalRecleanDateFromEvents(events)
          : "",
  };
}
async function hydrateCustomerMeta(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  row: BookingRow,
  events: BookingEvent[],
): Promise<void> {
  const eff = buildEffectiveMeta(row, events);
  const params: Record<string, string> = { "metadata[gh_booking_id]": row.booking_id };
  for (const [k, v] of Object.entries(eff)) params[`metadata[${k}]`] = v;
  params["metadata[gh_booking_confirmed]"] = eff["gh_confirmed_date"] ? "1" : "";
  params["metadata[gh_cleaner_name]"] = row.cleaner_name ?? "";
  await stripePost(secretKey, `/customers/${customer.id}`, params);
  for (const [k, v] of Object.entries(eff)) customer.metadata[k] = v;
  customer.metadata["gh_booking_id"] = row.booking_id;
  customer.metadata["gh_booking_confirmed"] = params["metadata[gh_booking_confirmed]"];
  customer.metadata["gh_cleaner_name"] = row.cleaner_name ?? "";
}

type BookingPayload = SmsVisitScope & {
  bid: string;
  email: string;
  name: string;
  ts: number;
  first?: string;
  recurring?: string;
  service?: string;
  date?: string;
  // P0-4: preview tokens (minted by preview_link only) are read-only:
  // every POST refuses with preview_read_only.
  preview?: boolean;
};

const TOKEN_TTL_SECONDS = 60 * 24 * 3600;
const TOKEN_TTL_V2_SECONDS = 30 * 24 * 3600;

const b64urlDecode = (s: string): string =>
  Buffer.from(s, "base64url").toString("utf8");

function tokenKey(secret: string): Buffer {
  return createHash("sha256").update(`gatehouse-booking-link:${secret}`).digest();
}

function decryptBookingPayload(secret: string, token: string): BookingPayload | null {
  try {
    const raw = Buffer.from(token.slice(3), "base64url");
    if (raw.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", tokenKey(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const pt = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    return JSON.parse(pt.toString("utf8")) as BookingPayload;
  } catch {
    return null;
  }
}

function verifyBooking(
  secret: string,
  token: string,
): { ok: boolean; payload: BookingPayload | null; reason?: string } {
  let payload: BookingPayload | null = null;
  let ttl = TOKEN_TTL_SECONDS;
  if (token.startsWith("v2.")) {
    payload = decryptBookingPayload(secret, token);
    if (!payload) return { ok: false, payload: null, reason: "bad_token" };
    ttl = TOKEN_TTL_V2_SECONDS;
  } else {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, payload: null, reason: "bad_format" };
    }
    const [payloadB64, sig] = parts;
    let expected: string;
    try {
      expected = createHmac("sha256", secret).update(payloadB64).digest("base64url");
    } catch {
      return { ok: false, payload: null, reason: "sign_error" };
    }
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, payload: null, reason: "bad_signature" };
    }
    try {
      payload = JSON.parse(b64urlDecode(payloadB64)) as BookingPayload;
    } catch {
      return { ok: false, payload: null, reason: "bad_payload" };
    }
  }
  if (!payload.bid || !payload.email || !payload.ts) {
    return { ok: false, payload: null, reason: "missing_fields" };
  }
  const age = Math.floor(Date.now() / 1000) - payload.ts;
  if (age < 0 || age > ttl) {
    return { ok: false, payload: null, reason: "expired" };
  }
  return { ok: true, payload };
}

function verifyBookingLink(
  stripeKey: string,
  token: string,
): { ok: boolean; payload: BookingPayload | null; reason?: string } {
  const dedicated = process.env["BOOKING_LINK_SECRET"];
  if (dedicated) {
    const r = verifyBooking(dedicated, token);
    if (r.ok) return r;
  }
  return verifyBooking(stripeKey, token);
}

const _rlHits = new Map<string, number[]>();
function rateLimit(ip: string, maxPerMinute: number): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const arr = (_rlHits.get(ip) ?? []).filter((t) => t > windowStart);
  if (arr.length >= maxPerMinute) return false;
  arr.push(now);
  _rlHits.set(ip, arr);
  if (_rlHits.size > 5000) _rlHits.clear();
  return true;
}

function clientIp(headers: Record<string, string | string[] | undefined>): string {
  const fwd = headers["x-forwarded-for"];
  const first = Array.isArray(fwd) ? fwd[0] : fwd;
  return (first ?? "unknown").split(",")[0].trim();
}

const STRIPE_API = "https://api.stripe.com/v1";

const ALLOWED_ORIGINS = [
  "https://gatehousehomecleaning.com",
  "https://www.gatehousehomecleaning.com",
  "http://localhost:8080",
];

type Req = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

async function stripeGet(
  secretKey: string,
  path: string,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${STRIPE_API}${path}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${secretKey}` },
    signal: AbortSignal.timeout(15000),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return { ok: response.ok, status: response.status, data };
}

async function stripePost(
  secretKey: string,
  path: string,
  params: Record<string, string>,
  idempotencyKey?: string,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${STRIPE_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(15000),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return { ok: response.ok, status: response.status, data };
}

async function findCustomerByBooking(
  secretKey: string,
  bookingId: string,
): Promise<{ id: string; email: string; name: string; metadata: Record<string, string> } | null> {
  const query = `metadata['gh_booking_id']:'${bookingId.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query, limit: "1" })}`);
  type RawCust = { id: string; email?: string; name?: string; metadata?: Record<string, string> };
  const shape = (c: RawCust) => ({
    id: c.id,
    email: typeof c.email === "string" ? c.email : "",
    name: typeof c.name === "string" ? c.name : "",
    metadata: c.metadata ?? {},
  });
  if (res.ok) {
    const list = (res.data["data"] as RawCust[] | undefined) ?? [];
    if (list.length > 0) return shape(list[0]);
    return null;
  }
  const listRes = await stripeGet(secretKey, `/customers?${new URLSearchParams({ limit: "100" })}`);
  if (!listRes.ok) return null;
  const list = (listRes.data["data"] as RawCust[] | undefined) ?? [];
  const found = list.find((c) => c.metadata?.["gh_booking_id"] === bookingId);
  return found ? shape(found) : null;
}

// The saved-card webhook can miss (its secret is an owner action), so a
// missing gh_payment_method must not block a charge Stripe can actually
// make: read the customer's cards from Stripe and backfill the cache.
async function reconcilePaymentMethod(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  meta: Record<string, string>,
  confirmedPmId?: string | null,
): Promise<{ pm: string | null; ambiguous: boolean }> {
  const existing = meta["gh_payment_method"] ?? "";
  if (existing) return { pm: existing, ambiguous: false };
  // LB-06/DA-20: the single page of 10 cards used to silently drop
  // the booking's own card past 10 cards on file. Reuse the paginated
  // listCustomerCards (10x100 + direct fetch of the confirmed card
  // inside card-status) instead; a Stripe read failure is still a
  // soft no-card, never a throw up the stack.
  let list: Array<{ id: string }>;
  try {
    list = await listCustomerCards(secretKey, customer.id);
  } catch {
    return { pm: null, ambiguous: false };
  }
  // C13: the booking's card_confirmed event wins; else a lone card.
  // Several cards with no booking signal is ambiguous — the client
  // must confirm a card, not be charged on a guessed one.
  const picked = pickCard(list, { confirmedPmId, cachedPmId: null });
  if (picked.status === "ambiguous") return { pm: null, ambiguous: true };
  if (picked.status !== "ok") return { pm: null, ambiguous: false };
  const pm = picked.pm;
  await stripePost(secretKey, `/customers/${customer.id}`, { "metadata[gh_payment_method]": pm });
  customer.metadata["gh_payment_method"] = pm;
  meta["gh_payment_method"] = pm;
  return { pm, ambiguous: false };
}

type ReportState = "not_ready" | "awaiting" | "approved" | "issue_open" | "paid" | "payment_issue" | "payment_unknown" | "waived" | "refunded" | "cancelled";

function deriveState(meta: Record<string, string>): ReportState {
  const state = meta["gh_state"] ?? "";
  if (state === "paid") return "paid";
  // Fix round 2: a refunded visit is its own state — it must never
  // fall through to "awaiting" (which would offer an Approve button
  // for a visit whose payment was returned).
  if (state === "refunded") return "refunded";
  if (state === "cancelled") return "cancelled";
  if (state === "payment_failed") return "payment_issue";
  if (meta["gh_issue_open"] === "1" || state === "issue_open") return "issue_open";
  // H1: an unknown charge outcome is its own state — it must never
  // surface as "approved": no outcome has been confirmed yet.
  if (state === "payment_unknown") return "payment_unknown";
  if (state === "approved" || state === "payment_pending") {
    return "approved";
  }
  if (meta["gh_report_sent_at"]) return "awaiting";
  return "not_ready";
}

export type PhotoItem = { url: string | null; thumb_url?: string | null; room?: string; note?: string; kind?: string; unavailable?: boolean };

function readPhotoItems(meta: Record<string, string>): PhotoItem[] {
  let json = "";
  for (let i = 0; i < 4; i++) {
    const part = meta[`gh_rp_${i}`];
    if (!part) break;
    json += part;
  }
  if (!json) return [];
  try {
    const arr = JSON.parse(json) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: PhotoItem[] = [];
    for (const it of arr) {
      if (typeof it === "string" && it.startsWith("https://")) {
        out.push({ url: it });
      } else if (it && typeof it === "object") {
        const o = it as Record<string, unknown>;
        if (typeof o["url"] === "string" && (o["url"] as string).startsWith("https://")) {
          out.push({
            url: o["url"] as string,
            ...(typeof o["room"] === "string" ? { room: (o["room"] as string).slice(0, 40) } : {}),
            ...(typeof o["note"] === "string" ? { note: (o["note"] as string).slice(0, 120) } : {}),
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function money(centsRaw: string | undefined): string | null {
  const cents = parseInt(centsRaw ?? "", 10);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  return `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;
}

const q = (v: string | string[] | undefined): string =>
  Array.isArray(v) ? v[0] ?? "" : v ?? "";

async function readIssuePhotoCount(visitId: string): Promise<number | null> {
  const result = await dbSelectStrict<{ id: string; created_at?: string }>(
    "gh_photos",
    `visit_id=eq.${encodeURIComponent(visitId)}&kind=eq.client&created_at=gt.${encodeURIComponent(new Date(Date.now() - PHOTO_RETENTION_MS).toISOString())}&select=id,created_at&limit=10`,
  );
  return result.ok ? result.rows.filter((photo) => photoDownloadTtl(photo.created_at, null, 1) > 0).length : null;
}

export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "private, no-store");
  const origin = req.headers["origin"];
  const o = Array.isArray(origin) ? origin[0] : origin;
  if (o && ALLOWED_ORIGINS.includes(o)) {
    res.setHeader("Access-Control-Allow-Origin", o);
    res.setHeader("Vary", "Origin");
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }

  const requestId = Math.random().toString(36).slice(2);
  const logErr = (step: string, err: unknown) =>
    console.error(
      JSON.stringify({ requestId, step, error: err instanceof Error ? err.message : String(err) }),
    );

  try {
    const STRIPE_SECRET_KEY = process.env["STRIPE_SECRET_KEY"];
    if (!STRIPE_SECRET_KEY) {
      logErr("config", "STRIPE_SECRET_KEY is not configured");
      res.status(500).json({ requestId, ok: false, error: "server_error" });
      return;
    }
    if (!rateLimit(clientIp(req.headers), 60)) {
      res.status(429).json({ requestId, ok: false, error: "too_many_requests" });
      return;
    }

    let bt = "";
    let action = "";
    let reason = "";
    let room = "";
    let photoB64 = "";
    let photoSupplied = false;
    let seenPublicationId = "";
    let visitIdForRequest = "";
    let resolveIssue = false;
    let issueRequestId = "";
    if (req.method === "GET") {
      bt = bookingReadToken(req.headers.authorization, q((req.query ?? {})["bt"]));
    } else {
      const body = (req.body ?? {}) as Record<string, unknown>;
      bt = typeof body["bt"] === "string" ? body["bt"] : "";
      action = typeof body["action"] === "string" ? body["action"] : "";
      reason = typeof body["reason"] === "string" ? body["reason"].slice(0, 500) : "";
      room = typeof body["room"] === "string" ? body["room"].slice(0, 60) : "";
      seenPublicationId = typeof body["seen_publication_id"] === "string" ? body["seen_publication_id"] : "";
      visitIdForRequest = typeof body["visit_id"] === "string" ? body["visit_id"] : "";
      resolveIssue = body["resolve_issue"] === true;
      if (body["issue_request_id"] !== undefined) {
        if (typeof body["issue_request_id"] !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(body["issue_request_id"])) {
          res.status(400).json({ requestId, ok: false, error: "invalid_issue_request" });
          return;
        }
        issueRequestId = body["issue_request_id"];
      }
      // Optional photo from the client (data URL or raw base64, ~1MB cap).
      // A failed or oversized photo NEVER blocks the issue itself.
      photoSupplied = typeof body["photo"] === "string" && body["photo"].length > 0;
      if (typeof body["photo"] === "string" && body["photo"].length <= 1_400_000) {
        photoB64 = body["photo"].replace(/^data:image\/[a-zA-Z]+;base64,/, "");
        if (!/^[A-Za-z0-9+/=\s]+$/.test(photoB64)) photoB64 = "";
        // L8: the photo is stored and emailed as .jpg / image/jpeg, so
        // verify it really is a JPEG (SOI marker FF D8 FF). A PNG/WebP
        // would otherwise be stored mislabelled and never render.
        if (photoB64) {
          const head = Buffer.from(photoB64, "base64").subarray(0, 3);
          if (!(head.length === 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)) photoB64 = "";
        }
      }
    }
    if (!bt) {
      res.status(200).json({ requestId, ok: false, state: "invalid_link" });
      return;
    }
    const verified = verifyBookingLink(STRIPE_SECRET_KEY, bt);
    if (!verified.ok || !verified.payload) {
      logErr("booking_token", verified.reason);
      res.status(200).json({ requestId, ok: false, state: "invalid_link" });
      return;
    }
    const payload = verified.payload;
    if (!(await authorizeSmsVisitScope(payload, res))) return;
    // P0-4: a preview token is read-only — Approve and Report an issue
    // are refused here, before any write. GET stays open: the preview
    // page reads this same payload.
    if (req.method === "POST" && payload.preview === true) {
      res.status(403).json({ requestId, ok: false, error: "preview_read_only" });
      return;
    }
    // These two actions use only the visit database. Customer lookup, card
    // reconciliation, report delivery and billing have no role in a request.
    if (action === "view_report" || action === "request_same_cleaner") {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(visitIdForRequest)
          || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(seenPublicationId)
          || !Number.isFinite(Date.parse(seenPublicationId))) {
        res.status(400).json({ ok: false, error: "invalid_report_reference" });
        return;
      }
      if (payload.visit && visitIdForRequest !== payload.visit) {
        res.status(404).json({ ok: false, error: "visit_not_found" });
        return;
      }
      const state = await dbRpc<string>("gh_same_cleaner_request", {
        p_action: action, p_visit_id: visitIdForRequest, p_booking_id: payload.bid,
        p_email: payload.email, p_publication: seenPublicationId,
      });
      if (state === "requested" || state === "available" || (state === "unavailable" && action === "view_report")) {
        res.status(200).json({ ok: true, same_cleaner: state });
      } else if (state === "visit_not_found") {
        res.status(404).json({ ok: false, error: "visit_not_found" });
      } else if (state === "report_changed" || state === "report_not_viewed" || state === "unavailable") {
        res.status(409).json({ ok: false, error: state });
      } else {
        res.status(503).json({ ok: false, error: "request_unavailable" });
      }
      return;
    }
    const boundCustomer = await findCustomerByBooking(STRIPE_SECRET_KEY, payload.bid);
    const rowRes = await latestBookingRowStrict(payload.bid);
    // H7: a DB read error is a 502 on GET too, never a wrong empty
    // state (an empty report for a report that exists).
    if (!rowRes.ok) {
      res.status(502).json({ requestId, ok: false, error: "db_unreadable" });
      return;
    }
    const row = rowRes.row;
    if (payload.visit && row?.id !== payload.visit) {
      res.status(200).json({ requestId, ok: false, state: "invalid_link" });
      return;
    }
    let events: BookingEvent[] = [];
    if (row) {
      const evRes = await bookingEventsStrict(payload.bid);
      if (!evRes.ok) {
        res.status(502).json({ requestId, ok: false, error: "db_unreadable" });
        return;
      }
      events = evRes.events;
    }
    let customer = boundCustomer;
    // C13: the visit row's own stripe_customer_id, where present, is
    // the strongest binding — resolve it directly and verify its
    // email, before falling back to the email search.
    if (!customer && row?.stripe_customer_id) {
      const byRow = await resolveCustomerByRowId(
        (id) => stripeGet(STRIPE_SECRET_KEY, `/customers/${encodeURIComponent(id)}`),
        row.stripe_customer_id, payload.email,
      );
      if (byRow) {
        customer = {
          id: byRow.id, metadata: byRow.metadata ?? {},
          email: byRow.email ?? payload.email, name: byRow.name ?? payload.name ?? "",
        };
      }
    }
    if (!customer && payload.email) {
      const found = await findCustomerByEmail(STRIPE_SECRET_KEY, payload.email, payload.bid);
      // Normalize: the token's own email/name are the verified fallback
      // for a customer record without them.
      if (found) {
        customer = {
          id: found.id, metadata: found.metadata,
          email: found.email ?? payload.email, name: found.name ?? payload.name ?? "",
        };
      }
    }
    const bound = Boolean(boundCustomer);

    const payloadBooking: Record<string, string> = {};
    const frequency = await loadBookingFrequency(payload.bid, { events, payload });
    if (frequency) payloadBooking.frequency = frequency;
    if (payload.service) payloadBooking.service = payload.service;
    if (payload.date) payloadBooking.date = payload.date;
    if (payload.first) payloadBooking.first = payload.first;

    if (!customer && !row) {
      // No Stripe customer yet (card never saved): a report cannot exist.
      if (req.method === "POST") {
        res.status(404).json({ requestId, ok: false, error: "booking_not_found" });
        return;
      }
      res.status(200).json({
        requestId, ok: true, state: "not_ready" as ReportState,
        booking: payloadBooking, photos: [], report_sent_at: null, deadline: null,
      });
      return;
    }
    if (!customer) {
      customer = { id: "", metadata: {}, email: payload.email, name: payload.name };
    }
    if (req.method === "POST" && !customer.id) {
      res.status(404).json({ requestId, ok: false, error: "booking_not_found" });
      return;
    }
    // Before a WRITE on an unbound booking, sync the shared customer's
    // metadata to this booking's own state (another booking may be bound).
    if (req.method === "POST" && row && !bound) {
      try {
        await hydrateCustomerMeta(STRIPE_SECRET_KEY, customer, row, events);
      } catch {
        /* the action handlers re-check state before writing */
      }
    }

    const meta = row
      ? { ...customer.metadata, ...buildEffectiveMeta(row, events) }
      : customer.metadata;
    // DB-sourced report photos: send_report no longer stores signed URLs
    // in Stripe metadata (they overflow it). Re-read the visit's photos
    // and sign fresh download URLs on every view — a link from an old
    // email keeps working for the whole 90-day retention window.
    let dbPhotoItems: PhotoItem[] | null = null;
    // Cabinets audit (fix 1): how many photos the client attached to
    // the complaint (kind "client" in gh_photos). Null = unknown (DB
    // branch not used or the count read failed) — the page then shows
    // no attachment line instead of a possibly-wrong "none".
    let dbIssuePhotoCount: number | null = null;
    // M7: a photo whose signed URL could not be minted is NOT silently
    // dropped — it stays in the list as unavailable, and the response
    // carries a partial-load flag, so the client sees 7/8 WITH the
    // explanation instead of 7/8 with no word at all.
    let dbPhotosPartial = false;
    let dbPhotosUnavailable = 0;
    // MB-06/DA-15: a failed photo read must NOT degrade to a 200 with
    // an empty report and no flag. dbSelectStrict tells "no rows"
    // apart from "the DB could not be read"; on a read failure the
    // response carries photos_degraded so the page can say the photos
    // failed to load (with a retry) instead of showing an empty
    // report as if the cleaning had no photos.
    let dbPhotosFailed = false;
    let photosExpired = false;
    let photoSaveFailed = photoSupplied && (!photoB64 || !row);
    const zones = row?.no_photo_zones ?? meta["gh_no_photo_zones"] ?? "";
    const previous = row?.report_status !== "sent" && row?.report_sent_at ? row.checklist?.previous_report : null;
    const canReadReport = payload.preview === true || Boolean(meta["gh_report_sent_at"]);
    const publications = row && canReadReport
      ? await loadPhotoPublications(row.id)
      : { ok: true, publications: [] as string[] };
    const reportPhotoAnchor = photoPublicationSentAt(null, "after", meta["gh_report_sent_at"], publications.publications);
    const reportPhotoExpiry = photoRetentionExpiresAt(null, reportPhotoAnchor);
    // A bare report date does not prove that any photo ever existed (for
    // example, an all-room opt-out). Preserve truthful expiry UI after cron
    // deleted the work-photo rows using its durable, kind-specific evidence.
    const deletedWorkPhotos = row && canReadReport
      ? await dbSelectStrict<{ id: string }>("gh_events", `visit_id=eq.${encodeURIComponent(row.id)}&event=eq.photos_retention_deleted&detail->>kind=in.(before,after)&select=id&limit=1`)
      : { ok: true, rows: [] };
    const hadDeletedWorkPhotos = deletedWorkPhotos.ok && deletedWorkPhotos.rows.length > 0;
    if (!publications.ok) dbPhotosFailed = true;
    const visibleRooms = previous?.rooms ?? row?.checklist?.rooms ?? [];
    const allowedPhoto = (roomName: string) => !roomPhotosBlocked({ rooms: visibleRooms }, zones, roomName) &&
      !roomPhotosBlocked(row?.checklist, zones, roomName);
    if (canReadReport && publications.ok && meta["gh_rp_source"] === "db" && dbConfigured()) {
      try {
        const vrowsRes = await dbSelectStrict<{ id: string }>(
          "gh_visits",
          `booking_id=eq.${encodeURIComponent(payload.bid)}&order=visit_no.desc&limit=1`,
        );
        if (!vrowsRes.ok) {
          dbPhotosFailed = true;
        } else {
          const vid = vrowsRes.rows[0]?.id;
          if (vid && (!payload.visit || payload.visit === vid)) {
            // MB-21/LB-18: the 60-photo cap is for report photos — the
            // client's own complaint photos must not eat its slots.
            // Filter kind != client in the query, not after the fetch.
            // (The in-loop skip below stays as defence-in-depth.)
            const photosRes = await dbSelectStrict<{ id: string; room: string; storage_path: string; note: string | null; kind: string; created_at?: string }>(
              "gh_photos",
              `visit_id=eq.${vid}&kind=neq.client&order=created_at.asc&limit=60`,
            );
            if (!photosRes.ok) {
              dbPhotosFailed = true;
            } else {
              const items: PhotoItem[] = [];
              for (const r of photosRes.rows) {
                if (r.kind === "client" || !allowedPhoto(r.room) || (previous && !previous.paths.includes(r.storage_path))) continue; // customer-submitted photos are not part of the report
                const anchor = photoPublicationSentAt(r.created_at, r.kind, row?.report_sent_at ?? meta["gh_report_sent_at"], publications.publications, r.id);
                const expires = photoRetentionExpiresAt(r.created_at, anchor);
                const ttl = photoDownloadTtl(r.created_at, anchor, CLIENT_PHOTO_URL_TTL_SECONDS);
                if (ttl <= 0) {
                  if (expires !== null && expires <= Date.now()) photosExpired = true;
                  continue;
                }
                const url = await storageSignDownload(r.storage_path, ttl);
                // Cabinets audit (fix 6): the grid loads a small
                // variant; the full size is requested only for zoom.
                // A failed transform sign falls back to the full URL.
                const thumbTtl = photoDownloadTtl(r.created_at, anchor, CLIENT_PHOTO_URL_TTL_SECONDS);
                if (thumbTtl <= 0) { photosExpired = true; continue; }
                const thumb = url ? await storageSignDownload(r.storage_path, thumbTtl, { width: 480 }) : null;
                if (url) {
                  items.push({
                    url,
                    ...(thumb ? { thumb_url: thumb } : {}),
                    room: r.room,
                    kind: r.kind === "before" ? "before" : "after",
                    ...(r.note ? { note: r.note } : {}),
                  });
                } else {
                  dbPhotosPartial = true;
                  dbPhotosUnavailable++;
                  items.push({
                    url: null,
                    room: r.room,
                    kind: r.kind === "before" ? "before" : "after",
                    ...(r.note ? { note: r.note } : {}),
                    unavailable: true,
                  });
                }
              }
              dbPhotoItems = items;
              // Cabinets audit (fix 1): count the client's own
              // complaint photos for this visit (kind "client").
              try {
                dbIssuePhotoCount = await readIssuePhotoCount(vid);
              } catch {
                dbIssuePhotoCount = null;
              }
            }
          }
        }
      } catch {
        dbPhotosFailed = true;
        dbPhotoItems = null;
      }
    }
    const booking: Record<string, string> = { ...payloadBooking };
    if (!booking.service && row?.service) booking.service = row.service;
    const firstPrice = money(meta["gh_first_price_cents"]);
    if (firstPrice) booking.first = firstPrice;
    if (meta["gh_confirmed_date"]) booking.date = meta["gh_confirmed_date"];

    // U02: the timer display predicate must match the charge gate — a
    // resolved dispute still blocks the timer forever (issue_ever), as
    // does a bounced report. Otherwise the page shows a countdown for a
    // charge that can never happen.
    const view = () => {
      // MB-07: the timer/decision facts are computed INSIDE the view,
      // from the CURRENT row/events — after a charge attempt the
      // handler re-reads both (refreshAfterCharge below) and the
      // rebuilt view must reflect the reopened issue / new payment
      // state, not the pre-charge snapshot.
      const approvalOnly = teamApprovalOnly(row?.checklist);
      const timerIssue = issueStateFrom(events, row?.issue_open ?? null, row?.issue_ever ?? null);
      const timerBounced = (row?.report_bounced ?? false) || meta["gh_report_bounced"] === "1";
      // TASK 1 (fix6): the owner's latest decision on the issue, and
      // whether the charge was waived — a waived visit is its own
      // client state (no Approve button), not "awaiting".
      const issueDecision = latestIssueDecision(events);
      const sentAt = meta["gh_report_sent_at"] ?? null;
      // N20: a bounced report never starts the 24h clock (the timer
      // is blocked), so there is no deadline to show — a deadline
      // computed from the stale report_sent_at would be a dead one.
      // Extension bug #1: the deadline is NOT sent + 24h when the
      // report went out before the visit date — the charge gate opens
      // only at midnight NY on the visit date, so showing sent + 24h
      // tells the client they will be charged days before the visit.
      // autoChargeDeadlineMs is max(visit-date start NY, sent + 24h).
      const deadlineMs = sentAt && !timerBounced && !approvalOnly
        ? autoChargeDeadlineMs(sentAt, meta["gh_confirmed_date"] || row?.visit_date || "")
        : null;
      // Mirror both POST windows without using the customer's device clock.
      const published = row?.report_sent_at ?? sentAt;
      const reportEnd = reportIssueWindowEnds(published);
      const damageEnd = damageClaimWindowEnds(row, published);
      const issueDeadlineMs = timerBounced ? null : reportEnd;
      const now = Date.now();
      const deadline = deadlineMs !== null ? new Date(deadlineMs).toISOString() : null;
      // Never fall back to metadata URLs after a failed database/history read.
      // Legacy URL reports have no upload timestamps: their first known
      // publication is the compatible retention anchor.
      const legacyExpired = reportPhotoExpiry !== null && reportPhotoExpiry <= Date.now();
      const items = !canReadReport || dbPhotosFailed ? [] : dbPhotoItems ?? (
        meta["gh_rp_source"] === "db" || legacyExpired || !reportPhotoAnchor
          ? [] : readPhotoItems(meta).filter((p) => allowedPhoto(p.room ?? ""))
      );
      const amountCents = parseInt(
        meta["gh_report_amount_cents"] ? meta["gh_report_amount_cents"] : meta["gh_first_price_cents"] ?? "",
        10,
      );
      return {
        requestId,
        ok: true,
        // P0-4: the client page renders read-only when this is true.
        preview: payload.preview === true,
        // TASK 1 (fix6): a waived visit shows its own state — the
        // derived "awaiting" would wrongly offer an Approve button
        // for a visit the owner closed without payment. Ever-waived
        // (fix round 2), not latest-decision: a waive followed by a
        // new complaint and a request for payment must still show
        // "waived", never an Approve button.
        state: row?.charge_waived === true || everWaivedDecision(events) ? "waived" as ReportState : deriveState(meta),
        booking,
        is_test: row?.is_test === true,
        approval_date_block: approvalDateBlock(row, events, meta),
        // The cleaner who did the visit — /visit names them, /report
        // must too, so the two pages of one report agree.
        cleaner_name: row?.cleaner_name ?? meta["gh_cleaner_name"] ?? null,
        // A5: the cleaner's roster photo ("" when the roster has none —
        // the page then renders the generic fallback icon).
        cleaner_photo: rowCleanerPhoto(row) || meta["gh_cleaner_photo"] || "",
        photos: items.flatMap((p) => (p.url ? [p.url] : [])),
        photo_items: items,
        photos_expired: photosExpired || (!dbPhotosFailed && canReadReport &&
          !(visibleRooms.length > 0 && visibleRooms.every((room) => !allowedPhoto(room.name))) &&
          (hadDeletedWorkPhotos || (legacyExpired && (readPhotoItems(meta).length > 0 || Boolean(previous?.paths.length) || Boolean(meta["gh_photos_deleted_at"]))))),
        photo_save_failed: photoSaveFailed,
        // M7: partial-load flag + count — the page renders an honest
        // note and an "unavailable" tile per failed photo.
        photos_partial: dbPhotosPartial,
        photos_unavailable: dbPhotosUnavailable,
        // MB-06: the photo read itself failed (DB unreadable) — the
        // empty photo list above is NOT "no photos", it is a failed
        // load; the page must say so (with a retry) instead of
        // showing an empty report.
        photos_degraded: dbPhotosFailed,
        // Rooms the client asked not to photograph (comma-separated in
        // gh_no_photo_zones) — the client report labels them explicitly
        // instead of silently omitting them.
        no_photo_zones: Array.from(new Set([...zones.split(",").map((z) => z.trim()).filter(Boolean), ...visibleRooms.filter((r) => r.no_photos).map((r) => r.name)])),
        amount: Number.isFinite(amountCents) && amountCents > 0 ? money(String(amountCents)) : null,
        amount_cents: Number.isFinite(amountCents) && amountCents > 0 ? amountCents : null,
        report_sent_at: sentAt,
        issue_window_closed: (reportEnd !== null || damageEnd !== null) &&
          now > Math.max(reportEnd ?? 0, damageEnd ?? 0),
        review_elapsed: issueDeadlineMs !== null && now > issueDeadlineMs,
        report_window_ends: issueDeadlineMs !== null ? new Date(issueDeadlineMs).toISOString() : null,
        deadline,
        delivery_failed: meta["gh_report_bounced"] === "1",
        // V3: the auto-charge timer's real eligibility, identical on
        // /visit and /report. The deadline warning must render only
        // when the timer actually runs: an open issue, a resolved
        // dispute (ever) or a bounced report blocks it, and "sent"
        // never means delivered or read.
        charge_timer_blocked: approvalOnly || timerIssue.open || timerIssue.ever || timerBounced,
        charge_timer_block_reason: timerIssue.open ? "issue_open" : (timerBounced ? "bounced" : (timerIssue.ever ? "issue_ever" : approvalOnly ? "approval_required" : null)),
        // RA19: with a visit row, receipt and post-payment-issue flags
        // come ONLY from this visit (row + its journal). Shared
        // customer metadata may carry another booking's flags — a null
        // row marker must never fall back to another visit's marker.
        // N13: a "claim:<ms>" placeholder means a receipt send is
        // IN FLIGHT, not sent — only a real Resend id counts.
        receipt_sent: row
          ? Boolean(row.receipt_email_id && !row.receipt_email_id.startsWith("claim:"))
          : Boolean(meta["gh_receipt_email_id"]),
        postpay_issue: row
          ? events.some((e) => e.event === "postpay_issue")
          : meta["gh_postpay_issue"] === "1",
        // RA08: the publication the client is looking at. Approve must
        // send this id back; a stale tab (older publication) never pays
        // for a newer report.
        report_visit_id: row?.report_status === "sent" && "viewed_report_publication" in row && payload.preview !== true ? row.id : null,
        publication_id: row?.report_sent_at ?? meta["gh_report_sent_at"] ?? null,
        report_version: (() => {
          const sentEv = events.find((e) => e.event === "report_sent");
          return typeof sentEv?.detail?.["version"] === "number"
            ? (sentEv.detail["version"] as number)
            : (parseInt(meta["gh_report_version"] ?? "", 10) || 1);
        })(),
        // A paid visit with an open issue shows both facts: the money
        // moved AND the complaint is still open (RA07 honest state).
        paid: row?.status === "paid" || meta["gh_state"] === "paid",
        payment_in_flight: row ? row.status === "payment_pending" : meta["gh_state"] === "payment_pending",
        issue_reason: meta["gh_issue_open"] === "1" ? meta["gh_issue_reason"] ?? "" : "",
        // C10: "client" = the client's own words ("You told us");
        // "operator" or "" = an operator note — never render it as
        // the client's words.
        issue_source: meta["gh_issue_open"] === "1" ? meta["gh_issue_source"] ?? "" : "",
        issue_room: meta["gh_issue_open"] === "1" ? meta["gh_issue_room"] ?? "" : "",
        // Cabinets audit (fix 1): photos the client attached to the
        // complaint. Null = unknown — the page shows no attachment
        // line rather than a possibly-wrong "none".
        issue_photo_count: dbIssuePhotoCount,
        // TASK 1 (fix6): the owner's latest decision on the issue
        // (payment_requested / reclean / waived, with its text) — the
        // report page renders its state from this, never from a stale
        // resolution field.
        issue_decision: issueDecision,
        // §10/§11: the cleaner's completed checklist travels with the
        // report — the client sees what was actually done, room by room.
        checklist: canReadReport && visibleRooms.length ? {
          rooms: customerRooms(visibleRooms),
          ...(row?.checklist?.priority_reviewed && readPriority(row.checklist.visit_priority)
            ? { visit_priority: row.checklist.visit_priority } : {}),
        } : null,
        resolution: meta["gh_issue_resolved_at"]
          ? {
              resolved_at: meta["gh_issue_resolved_at"],
              reclean_date: meta["gh_reclean_date"] ?? "",
            }
          : null,
        // Task 4: the live re-clean (date + cleaner) for the client —
        // visible while the issue is still open, not only after it is
        // resolved. Row first, then the decision journal, then the
        // effective metadata (which is resolution-gated).
        reclean_date: (() => {
          if (typeof row?.reclean_date === "string" && row.reclean_date) return row.reclean_date;
          const dec = events.find((e) => e.event === "issue_decision" && e.detail?.["decision"] === "reclean");
          if (dec && typeof dec.detail?.["reclean_date"] === "string") return dec.detail["reclean_date"] as string;
          return meta["gh_reclean_date"] ?? "";
        })(),
        reclean_cleaner_name:
          (typeof row?.reclean_cleaner_name === "string" && row.reclean_cleaner_name) ||
          (typeof row?.cleaner_name === "string" ? row.cleaner_name : "") ||
          "",
      };
    };

    // MB-07/DA-16: rebuild the view from FRESH row + journal after a
    // charge attempt. The in-memory meta/events predate the attempt:
    // the issue close, the payment_failed / payment_unknown markers
    // and a reopen by chargeVisit are all missing from them, so a
    // plain view() after a failed charge briefly shows payment_issue
    // while the issue is already open again (a reload fixed it — the
    // response must not need one). A failed re-read keeps the stale
    // view rather than failing the whole response: the charge outcome
    // itself is already in the response's error field.
    const refreshAfterCharge = async (): Promise<ReturnType<typeof view>> => {
      try {
        const freshRowRes = await latestBookingRowStrict(payload.bid);
        if (payload.visit && freshRowRes.row?.id !== payload.visit) return view();
        if (freshRowRes.ok && freshRowRes.row && row) Object.assign(row, freshRowRes.row);
        const freshEvRes = await bookingEventsStrict(payload.bid);
        if (freshEvRes.ok) events = freshEvRes.events;
        const freshMeta = row
          ? { ...customer.metadata, ...buildEffectiveMeta(row, events) }
          : customer.metadata;
        for (const k of Object.keys(meta)) delete meta[k];
        Object.assign(meta, freshMeta);
      } catch {
        /* keep the pre-charge view — the error field carries the outcome */
      }
      return view();
    };

    if (req.method === "GET") {
      res.status(200).json(view());
      return;
    }

    // POST actions.
    if (action !== "approve" && action !== "issue") {
      res.status(400).json({ requestId, ok: false, error: "invalid_action" });
      return;
    }
    const state = deriveState(meta);
    if (state === "paid" && action === "approve") {
      res.status(409).json({ requestId, ok: false, error: "already_paid" });
      return;
    }
    // A lost response must not turn the same complaint into a follow-up.
    // Query the request itself, outside the bounded activity feed, and
    // repair an interrupted row-flag write before acknowledging it.
    const issueRequestKey = issueRequestId
      ? createHash("sha256").update(`${payload.bid}:${issueRequestId}`).digest("hex") : "";
    const issueRequestDetail = issueRequestId ? { issue_request_id: issueRequestId } : {};
    const issueEmailHeaders = (recipient: string) => issueRequestKey
      ? { "Idempotency-Key": `gh-issue-${issueRequestKey}-${recipient}` } : {};
    if (action === "issue" && issueRequestId && row) {
      const priorResult = await dbSelectStrict<BookingEvent>("gh_events",
        `booking_id=eq.${encodeURIComponent(payload.bid)}&event=in.(issue_opened,issue_followup,postpay_issue)&detail->>issue_request_id=eq.${encodeURIComponent(issueRequestId)}&order=created_at.desc&limit=1`);
      if (!priorResult.ok) {
        res.status(502).json({ requestId, ok: false, error: "db_error" });
        return;
      }
      const prior = priorResult.rows.find(e => e.detail?.["issue_request_id"] === issueRequestId);
      if (prior) {
        const resolutionResult = await dbSelectStrict<BookingEvent>("gh_events",
          `booking_id=eq.${encodeURIComponent(payload.bid)}&event=eq.issue_resolved&order=created_at.desc&limit=1`);
        if (!resolutionResult.ok) {
          res.status(502).json({ requestId, ok: false, error: "db_error" });
          return;
        }
        const resolved = resolutionResult.rows.find(e => e.event === "issue_resolved");
        if ((!resolved || resolved.created_at < prior.created_at) && (row.issue_open !== true || row.issue_ever !== true)) {
          const repaired = await dbUpdateCount("gh_visits", `id=eq.${row.id}`, { issue_open: true, issue_ever: true });
          if (repaired !== 1) {
            res.status(502).json({ requestId, ok: false, error: "db_error" });
            return;
          }
          row.issue_open = true;
          row.issue_ever = true;
          Object.assign(meta, buildEffectiveMeta(row, events));
        }
        res.status(200).json({ ...view(), already: true, issue_replayed: true,
          ...(prior.event === "issue_followup" ? { followup_recorded: true } : {}) });
        return;
      }
    }
    const storeIssuePhoto = async (visitId: string): Promise<void> => {
      if (!photoB64) return;
      photoSaveFailed = true;
      try {
        const bytes = Buffer.from(photoB64, "base64");
        if (bytes.length > 0 && bytes.length <= 15 * 1024 * 1024) {
          const path = `visits/${visitId}/client-issue/${issueRequestKey || Date.now()}.jpg`;
          if (await storagePut(path, bytes, "image/jpeg")) {
            const inserted = await dbInsert("gh_photos", {
              visit_id: visitId,
              room: room || "Client photo",
              storage_path: path,
              kind: "client",
              note: reason.slice(0, 300) || null,
            });
            if (inserted) {
              photoSaveFailed = false;
              if (dbIssuePhotoCount === null) {
                const count = await readIssuePhotoCount(visitId);
                dbIssuePhotoCount = count !== null && count > 0 ? count : null;
              } else {
                dbIssuePhotoCount++;
              }
            }
            await logEvent(visitId, payload.bid, "system",
              inserted ? "client_photo_stored" : "client_photo_store_failed", {});
          } else {
            await logEvent(visitId, payload.bid, "system", "client_photo_store_failed", {});
          }
        }
      } catch {
        /* The complaint stays recorded; the response asks the client to retry the photo. */
      }
    };
    const issuePhotoNotice = () => !photoSupplied ? "No photo supplied.\n"
      : photoSaveFailed ? "The client supplied a photo, but saving it was not confirmed. Ask them to retry from their report.\n"
      : "The client’s photo is available in the private owner view below.\n";
    if (state === "paid" && action === "issue") {
      // Post-payment issue: the visit is already paid, so this does NOT
      // pause or reverse anything automatically. The issue is recorded,
      // the owner is notified, and the owner decides on a re-clean or a
      // refund. The client is told exactly that.
      // P09: the post-payment dedupe is per-booking (journal event), never
      // shared customer metadata — another booking's complaint must not
      // suppress this booking's complaint. The metadata flag remains
      // only as the legacy fallback when no journal exists at all.
      const RESEND_PP = process.env["RESEND_API_KEY"];
      // MA-04/MA-05: a client photo attached to a post-payment complaint
      // is stored with the visit (kind "client") like a pre-payment one,
      // so it stays visible in the owner review for 90 days from upload.
      // Email contains only a link to the private owner view.
      if (events.some((e) => e.event === "postpay_issue") || (!dbConfigured() && meta["gh_postpay_issue"] === "1")) {
        // MA-04: a second complaint after payment is a FOLLOW-UP, not a
        // silent drop. Mirror the pre-payment follow-up branch below
        // (issue_followup): journal the new words, store an attached
        // photo with the visit, and notify the owner (and the client).
        // The old code returned already:true here and the message never
        // reached anyone.
        let followupRecorded = false;
        if (reason.trim() || photoB64) {
          if (!row) {
            followupRecorded = true;
          } else {
            const flagged = await dbUpdateCount("gh_visits", `id=eq.${row.id}`, { issue_open: true, issue_ever: true });
            if (flagged !== 1) {
              logErr("postpay_issue", `follow-up flag re-assert updated=${flagged}`);
              res.status(502).json({ requestId, ok: false, error: "db_error" });
              return;
            }
            followupRecorded = await logEventStrict(row.id, payload.bid, "client", "issue_followup", {
              reason: reason.slice(0, 200), room: room.slice(0, 60),
              ...issueRequestDetail,
            });
            if (followupRecorded) await storeIssuePhoto(row.id);
          }
          if (followupRecorded && RESEND_PP) {
            const followupFirstName = (customer.name || "").trim().split(/\s+/)[0] || "there";
            try {
              await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: { Authorization: `Bearer ${RESEND_PP}`, "Content-Type": "application/json", ...issueEmailHeaders("owner") },
                body: JSON.stringify({
                  from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
                  to: [ownerNotificationEmail()],
                  subject: `Follow-up on a post-payment issue — booking ${payload.bid}`,
                  text:
                    `A client added to a post-payment issue.\n\n` +
                    `Booking: ${payload.bid}\nRoom: ${room}\nWhat they added: ${reason}\n` +
                    issuePhotoNotice() +
                    `\nThe payment is complete — nothing was reversed automatically. ` +
                    `Review and decide: offer a re-clean or a refund, and reply to the client.\n\nOpen visit: ${ownerPanelUrl(row?.id)}`,
                }),
                signal: AbortSignal.timeout(15000),
              });
            } catch { /* the follow-up is recorded server-side regardless */ }
            if (customer.email) {
              try {
                await fetch("https://api.resend.com/emails", {
                  method: "POST",
                  headers: { Authorization: `Bearer ${RESEND_PP}`, "Content-Type": "application/json", ...issueEmailHeaders("client") },
                  body: JSON.stringify({
                    from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
                    to: [customer.email],
                    reply_to: "hello@gatehousehomecleaning.com",
                    subject: "We added your note to your open issue",
                    text:
                      `Hi ${followupFirstName},\n\nWe added your note. Payment was already complete. No refund has been issued automatically.\n\nWe’ll reply within one business day. If the cleaning fell short, we’ll arrange a re-clean or a refund.\n\nGatehouse Home Cleaning\n`,
                  }),
                  signal: AbortSignal.timeout(15000),
                });
              } catch { /* the follow-up is recorded server-side regardless */ }
            }
          }
        }
        res.status(200).json({ ...view(), already: true, ...(followupRecorded ? { followup_recorded: true } : {}) });
        return;
      }
      // C26: a post-payment complaint is timely under EITHER Terms
      // window — §7 (24h after the report) or §10.2 (48h after service
      // completion). The endpoint cannot tell a missed-item report from
      // a damage claim, so it rejects only a complaint outside BOTH.
      const postpaySentAt = row?.report_sent_at ?? meta["gh_report_sent_at"] ?? null;
      const postpayReportEnds = reportIssueWindowEnds(postpaySentAt);
      const postpayDamageEnds = damageClaimWindowEnds(row, postpaySentAt);
      const postpayTimely =
        (postpayReportEnds !== null && Date.now() <= postpayReportEnds) ||
        (postpayDamageEnds !== null && Date.now() <= postpayDamageEnds);
      const postpayEnforceable = postpayReportEnds !== null || postpayDamageEnds !== null;
      if (postpayEnforceable && !postpayTimely) {
        res.status(409).json({
          requestId, ok: false, error: "claim_window_expired",
          report_window_ends: postpayReportEnds !== null ? new Date(postpayReportEnds).toISOString() : null,
          damage_window_ends: postpayDamageEnds !== null ? new Date(postpayDamageEnds).toISOString() : null,
        });
        return;
      }
      const updPost = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_postpay_issue]": "1",
        "metadata[gh_postpay_issue_reason]": reason.slice(0, 200),
        "metadata[gh_postpay_issue_room]": room.slice(0, 60),
        "metadata[gh_postpay_issue_at]": new Date().toISOString(),
      });
      if (!updPost.ok) {
        res.status(502).json({ requestId, ok: false, error: "stripe_error" });
        return;
      }
      meta["gh_postpay_issue"] = "1";
      if (row) {
        const recorded = await logEventStrict(row.id, payload.bid, "client", "postpay_issue", {
          room: room.slice(0, 60), reason: reason.slice(0, 200),
          ...issueRequestDetail,
        });
        if (!recorded) {
          res.status(502).json({ requestId, ok: false, error: "db_error" });
          return;
        }
        // The owner queue and photo retention both depend on the visit flags.
        // A retry after this write fails repairs them in the follow-up branch.
        const flagged = await dbUpdateCount("gh_visits", `id=eq.${row.id}`, { issue_open: true, issue_ever: true });
        if (flagged !== 1) {
          logErr("postpay_issue", `issue flags not set (updated=${flagged}) — complaint recorded in journal only`);
          res.status(502).json({ requestId, ok: false, error: "db_error" });
          return;
        }
        await storeIssuePhoto(row.id);
      }
      if (RESEND_PP) {
        try {
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${RESEND_PP}`, "Content-Type": "application/json", ...issueEmailHeaders("owner") },
            body: JSON.stringify({
              from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
              to: [ownerNotificationEmail()],
              subject: `POST-PAYMENT issue reported — ${customer.name ?? payload.bid}`,
              text:
                `A client reported an issue AFTER the visit was paid.\n\n` +
                `Booking: ${payload.bid}\nRoom: ${room}\nWhat they said: ${reason}\n` +
                issuePhotoNotice() +
                `\nThe payment is complete — nothing was reversed automatically. ` +
                `Review and decide: offer a re-clean or a refund, and reply to the client.\n\nOpen visit: ${ownerPanelUrl(row?.id)}`,
            }),
            signal: AbortSignal.timeout(15000),
          });
        } catch { /* the issue is recorded server-side regardless */ }
      }
      res.status(200).json({ ...view(), postpay: true, postpay_issue: true });
      return;
    }
    if (!meta["gh_report_sent_at"]) {
      res.status(409).json({ requestId, ok: false, error: "report_not_sent" });
      return;
    }
    const nowIso = new Date().toISOString();

    if (action === "approve") {
      // Payment-date gate (B): the visit has not happened yet — the
      // client cannot approve and pay for a future visit. The visit
      // may be approved on or after its date, never before.
      // G3: the gate date is the SAME as the cleaner submit gate
      // (effectiveGateDate): the re-clean date when one is scheduled,
      // else the effective visit date (confirmed date when set, else
      // the scheduled visit date). A client must not be able to
      // approve — and pay — the old report before the re-clean the
      // cleaner cannot yet submit.
      const dateBlock = approvalDateBlock(row, events, meta);
      if (dateBlock) {
        res.status(409).json({
          requestId,
          ok: false,
          error: "report_too_early",
          visit_date: dateBlock.date,
          ...(dateBlock.reclean ? { reclean: true } : {}),
          approval_date_block: dateBlock,
        });
        return;
      }
      // P06: only a CURRENT published report can be approved and paid.
      // A cancelled visit never charges; a returned (or merely
      // submitted, unpublished) report is not a fresh publication.
      // Events are newest-first, so a report_returned BEFORE the latest
      // report_sent in this list is NEWER than that publication.
      const sentIdx = events.findIndex((e) => e.event === "report_sent");
      const returnedIdx = events.findIndex((e) => e.event === "report_returned");
      const returnedAfterSent = sentIdx >= 0 && returnedIdx >= 0 && returnedIdx < sentIdx;
      if (row && (row.status === "cancelled" || row.status === "refunded")) {
        res.status(409).json({ requestId, ok: false, error: "visit_not_chargeable" });
        return;
      }
      if (row && ((row.report_status != null && row.report_status !== "sent") || returnedAfterSent)) {
        res.status(409).json({ requestId, ok: false, error: "report_not_current" });
        return;
      }
      // TASK 1 (fix6): a waived charge is terminal — the visit was
      // closed without payment, so no approval may arm a charge for
      // it, not even from a stale tab or an approval logged before
      // the waive. chargeVisit enforces the same gate; this returns
      // the honest error before logging any approval. Ever-waived
      // (fix round 2), not latest-decision, plus the durable row flag.
      if (everWaivedDecision(events) || row?.charge_waived === true) {
        res.status(409).json({ ...view(), error: "charge_waived" });
        return;
      }
      // RA08: the client pays for the publication they actually saw.
      // A stale tab (older publication id, or none at all) gets the
      // fresh report and must approve again — it never pays for a
      // report published after the tab loaded.
      const currentPublication = row?.report_sent_at ?? meta["gh_report_sent_at"] ?? null;
      if (currentPublication) {
        if (!seenPublicationId || seenPublicationId !== currentPublication) {
          res.status(409).json({ ...view(), error: "report_changed" });
          return;
        }
      }
      // Terms 5.2: the card is charged WHEN the client approves the
      // report. Approval is recorded first (it is a fact even if the
      // payment then fails), then the pinned amount is charged at once.
      // An operator approval does not count as the client's: a client
      // press after one must still log a genuine client approval (G3).
      // P01/RA09: an approval superseded by a newer publication, or
      // voided by a later dispute, is not consent for this charge.
      // A regular approval from a tab opened before a complaint cannot
      // close the complaint. Only the separate resolve-and-pay control
      // records the client's decision to withdraw it and pay.
      const issueOpenNow = row
        ? issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open
        : meta["gh_issue_open"] === "1";
      if (issueOpenNow && !resolveIssue) {
        res.status(409).json({ ...view(), ok: false, error: "issue_open" });
        return;
      }
      const approvalLogged = Boolean(clientApprovedEvent(events));
      if (!approvalLogged) {
        // H1: record the client's action, but do NOT write
        // gh_state="approved" yet — "approved" claims a confirmed
        // outcome, and the charge below may end unknown. The journal
        // event (the consent basis for chargeVisit) is recorded
        // first; the outcome state is written only once the charge
        // result is known (paid / payment_failed / payment_unknown).
        const upd = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
          ...(issueOpenNow ? {
            "metadata[gh_issue_open]": "",
            "metadata[gh_issue_reason]": "",
          } : {}),
          "metadata[gh_report_client_action]": "approved",
          "metadata[gh_report_responded_at]": nowIso,
        });
        if (!upd.ok) {
          logErr("approve", `stripe ${upd.status}`);
          res.status(502).json({ requestId, ok: false, error: "stripe_error" });
          return;
        }
        Object.assign(meta, {
          ...(issueOpenNow ? { gh_issue_open: "", gh_issue_reason: "" } : {}),
        });
        if (row) {
          const approved = await logEventStrict(row.id, payload.bid, "client", "report_approved", {});
          if (!approved) {
            logErr("approve", "approval journal failed — charge refused");
            res.status(502).json({ requestId, ok: false, error: "db_error" });
            return;
          }
        }
      }
      const cardChoice = await reconcilePaymentMethod(
        STRIPE_SECRET_KEY, customer, meta, confirmedPaymentMethodId(events),
      );
      if (cardChoice.ambiguous) {
        // Several cards on file, none confirmed for this booking: ask
        // the client to pick one — never charge a guessed card. No
        // failure is recorded: a card exists, the choice is missing.
        // A resolve-and-pay concern remains open while the customer
        // chooses a card; no charge or resolution happened yet.
        res.status(409).json({ ...(await refreshAfterCharge()), error: "card_confirmation_required" });
        return;
      }
      const paymentMethod = cardChoice.pm;
      if (!paymentMethod) {
        await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
          "metadata[gh_state]": "payment_failed",
        });
        meta["gh_state"] = "payment_failed";
        if (row) await logEvent(row.id, payload.bid, "system", "payment_failed", { reason: "no_payment_method" });
        await sendPaymentFailedEmailOnce(STRIPE_SECRET_KEY, customer.id, payload.bid, row?.id ?? null);
        // No charge was attempted and an existing concern stays open.
        res.status(402).json({ ...(await refreshAfterCharge()), error: "no_payment_method" });
        return;
      }
      // Row-backed bookings charge through the single shared flow
      // (RA01-RA13): pinned amount, journal version, atomic claim,
      // reconcile-before-create, verified paid write.
      if (row) {
        // Keep the complaint open until consent and a usable card are
        // durable. An earlier Stripe/DB/network failure must not make
        // an unpaid complaint disappear from the owner's queue.
        if (issueOpenNow) {
          const resolved = await logEventStrict(row.id, payload.bid, "client", "issue_resolved", {
            via: "client_resolve_and_pay",
          });
          const cleared = resolved
            ? await dbUpdateCount("gh_visits", `id=eq.${row.id}`, { issue_open: false })
            : -1;
          if (!resolved || cleared !== 1) {
            logErr("approve", "issue resolve failed — charge refused");
            res.status(502).json({ requestId, ok: false, error: "db_error" });
            return;
          }
        }
        const chargedVisitId = row.id;
        const chargedAmountCents = row.amount_cents;
        const outcome = await chargeVisit({
          expectedVisitId: payload.visit,
          secretKey: STRIPE_SECRET_KEY,
          bookingId: payload.bid,
          customerId: customer.id,
          customerEmail: customer.email || null,
          paymentMethod,
          source: "client_approve",
          allowedBases: ["client_approved"],
          seenPublicationId: seenPublicationId || null,
          nowMs: Date.now(),
          deps: {
            setCustomerMeta: async (patch) => {
              const params: Record<string, string> = {};
              for (const [k, v] of Object.entries(patch)) params[`metadata[${k}]`] = v;
              await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, params);
              Object.assign(meta, patch);
            },
            sendReceipt: (amountCents) => sendReceiptEmailOnce(
              STRIPE_SECRET_KEY, customer.id,
              { ...meta, gh_report_amount_cents: String(amountCents) },
              payload.bid,
            ),
            sendPaymentFailedEmail: async (visitId) => {
              await sendPaymentFailedEmailOnce(
                STRIPE_SECRET_KEY, customer.id, payload.bid, visitId,
              );
            },
          },
        });
        if (outcome.outcome === "paid") {
          Object.assign(meta, { gh_state: "paid", gh_last_payment: outcome.payment_intent });
          if (outcome.receipt_sent) {
            meta["gh_receipt_email_id"] = meta["gh_receipt_email_id"] || "sent";
            row.receipt_email_id = row.receipt_email_id ?? "sent";
          }
          res.status(200).json(view());
          return;
        }
        if (outcome.outcome === "blocked") {
          // MB-07: chargeVisit already reopened a resolved dispute on
          // this unsettled outcome — rebuild the view from fresh
          // row/journal so the client sees the reopened issue, not
          // the pre-charge snapshot.
          res.status(409).json({ ...(await refreshAfterCharge()), error: outcome.error });
          return;
        }
        if (outcome.outcome === "processing") {
          res.status(409).json({ ...(await refreshAfterCharge()), error: "payment_processing" });
          return;
        }
        if (outcome.outcome === "mismatch") {
          res.status(409).json({ ...(await refreshAfterCharge()), error: "payment_intent_mismatch" });
          return;
        }
        if (outcome.outcome === "failed") {
          meta["gh_state"] = "payment_failed";
          const requiresAction = outcome.error === "payment_requires_action";
          // 3DS (H1): hand the client what Stripe.js needs to complete
          // the cardholder challenge — the PaymentIntent's client_secret
          // and the account's publishable key. The publishable key is
          // public by design (it ships in client code); it comes from
          // STRIPE_PUBLISHABLE_KEY in the server env — the owner must
          // set it in Vercel for 3DS to work. Without it the client
          // shows a "contact us" message instead of a dead button.
          res.status(402).json({
            ...(await refreshAfterCharge()),
            error: requiresAction ? "payment_requires_action" : "payment_failed",
            ...(requiresAction
              ? {
                  client_secret: outcome.client_secret ?? "",
                  confirmation_method_id: outcome.confirmation_method_id,
                  payment_intent: outcome.payment_intent ?? "",
                  publishable_key: process.env["STRIPE_PUBLISHABLE_KEY"] ?? "",
                }
              : {}),
          });
          return;
        }
        // H1: the charge outcome is UNKNOWN — no confirmed success,
        // no confirmed failure. Never report this as "approved": log
        // a durable marker (so a reload shows the same state, M5
        // pattern) and return the distinct payment_unknown state
        // with a retry path. The payment_pending claim stays held;
        // a retry reconciles it before any new charge.
        if (row) {
          await logEvent(row.id, payload.bid, "system", "payment_unknown", {
            error: outcome.error,
            ...(outcome.payment_intent ? { payment_intent: outcome.payment_intent } : {}),
          });
        }
        meta["gh_state"] = "payment_unknown";
        const refreshed = await refreshAfterCharge();
        // The timer may settle this same obligation while Approve observes
        // an in-flight claim. A fresh, durable paid row resolves that race;
        // shared metadata, another visit or a changed amount cannot do so.
        if (row.id === chargedVisitId && row.amount_cents === chargedAmountCents && row.status === "paid") {
          res.status(409).json({ ...refreshed, error: "already_paid" });
          return;
        }
        res.status(502).json({ ...refreshed, error: outcome.error });
        return;
      }
      // No visit row: no durable obligation exists, so no charge.
      // Shared metadata is not proof of amount, consent, payment or
      // absence of a dispute (N08/RA01) — the booking needs an
      // explicit migration record first, not a metadata charge.
      logErr("approve_charge", "blocked: no visit row");
      res.status(409).json({ requestId, ok: false, error: "no_visit_row" });
      return;
    }

    // action === "issue"
    // Best-effort Resend sender, shared by the first issue and a
    // follow-up on an already-open issue (hoisted so the already-open
    // branch below can notify the owner too).
    const RESEND_API_KEY = process.env["RESEND_API_KEY"];
    const firstName = (customer.name || "").trim().split(/\s+/)[0] || "there";
    const sendMail = async (payload: Record<string, unknown>) => {
      if (!RESEND_API_KEY) return;
      try {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${RESEND_API_KEY}`,
            "Content-Type": "application/json",
            ...issueEmailHeaders(createHash("sha256").update(JSON.stringify(payload["to"])).digest("hex").slice(0, 16)),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        /* best-effort */
      }
    };
    // N03: "already open" is decided from DURABLE state (row +
    // journal), never from shared metadata alone. A previous attempt
    // that updated metadata but failed the journal/row writes must
    // NOT look resolved to a retry — the retry redoes the durable
    // writes instead of returning a false success.
    const durableIssueOpen = row
      ? issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open
      : meta["gh_issue_open"] === "1";
    if (durableIssueOpen) {
      // A follow-up on an already-open issue: the original issue stays
      // exactly as recorded (gh_issue_reason untouched — the first
      // report is the record), but the client's new words are journaled
      // and emailed to the owner instead of being silently dropped.
      // The old code returned already:true here and the message never
      // reached anyone.
      let followupRecorded = false;
      if (reason.trim() || photoB64) {
        followupRecorded = row
          ? await logEventStrict(row.id, payload.bid, "client", "issue_followup", {
              reason: reason.slice(0, 200), room: room.slice(0, 60),
              ...issueRequestDetail,
            })
          : true;
        if (followupRecorded) {
          if (row) await storeIssuePhoto(row.id);
          await sendMail({
            from: "Gatehouse site <info@gatehousehomecleaning.com>",
            to: [ownerNotificationEmail()],
            reply_to: "hello@gatehousehomecleaning.com",
            subject: `Client added to an open issue — booking ${payload.bid}`,
            text:
              `A client added to an already-open issue from the photo report. The charge stays PAUSED and will not resume on its own — the client approves again to pay after the fix.\n\n` +
              `Booking: ${payload.bid}\nClient: ${customer.name} <${customer.email}>\n` +
              `Room: ${room || "(not specified)"}\nWhat they added: ${reason || "(no description)"}\n` +
              issuePhotoNotice() + `\nOpen visit: ${ownerPanelUrl(row?.id)}`,
          });
          if (customer.email) {
            await sendMail({
              from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
              to: [customer.email],
              reply_to: "hello@gatehousehomecleaning.com",
              subject: "We added your note to your open issue",
              text:
                `Hi ${firstName},\n\nWe added your note. Payment stays paused and won’t restart on its own.\n\nWe’ll reply within one business day.\n\nGatehouse Home Cleaning\n`,
            });
          }
        }
      }
      res.status(200).json({ ...view(), already: true, ...(followupRecorded ? { followup_recorded: true } : {}) });
      return;
    }
    // C26 / Terms §7 + §10.2 (MB-13/DA-40): the "Report an issue"
    // button is the §7 mechanism — "within 24 hours after your photo
    // report is sent" — but §10.2 gives DAMAGE claims 48 hours from
    // service completion, and this endpoint cannot tell a missed-item
    // report from a damage claim (same button, same fields). So a
    // pre-payment complaint is timely under EITHER window, mirroring
    // the post-payment branch below: only a complaint outside BOTH is
    // refused. The window it arrived under is journaled so the owner
    // sees a 24–48h claim for what it is. The current publication
    // (row, else metadata) is the anchor, so a re-sent report
    // restarts the 24h window.
    const issueSentAt = row?.report_sent_at ?? meta["gh_report_sent_at"] ?? null;
    const issueWindowEnds = reportIssueWindowEnds(issueSentAt);
    const issueDamageEnds = damageClaimWindowEnds(row, issueSentAt);
    const issueTimely =
      (issueWindowEnds !== null && Date.now() <= issueWindowEnds) ||
      (issueDamageEnds !== null && Date.now() <= issueDamageEnds);
    const issueEnforceable = issueWindowEnds !== null || issueDamageEnds !== null;
    // True only when the 24h report window has already closed and the
    // complaint is saved by the 48h damage window.
    const viaDamageWindow =
      issueTimely && issueWindowEnds !== null && Date.now() > issueWindowEnds;
    if (issueEnforceable && !issueTimely) {
      res.status(409).json({
        requestId, ok: false, error: "issue_window_expired",
        report_window_ends: issueWindowEnds !== null ? new Date(issueWindowEnds).toISOString() : null,
        damage_window_ends: issueDamageEnds !== null ? new Date(issueDamageEnds).toISOString() : null,
      });
      return;
    }
    // RA07: if a charge is already in flight, the issue is still
    // recorded (it blocks every FUTURE charge and stays open), but the
    // client must not be promised a pause of a payment that may
    // already complete. The response and emails say so honestly.
    const paymentInFlight =
      meta["gh_state"] === "payment_pending" || row?.status === "payment_pending";
    // N03: durable writes FIRST, verified. The journal event and the
    // row flags (issue_open + issue_ever, the permanent timer ban)
    // are the authority the cron reads; metadata is display only.
    // If either durable write fails, the client gets an error and
    // retries — never a 200 for a complaint that was not recorded.
    if (row) {
      const journaled = await logEventStrict(row.id, payload.bid, "client", "issue_opened", {
        reason: reason.slice(0, 200), room: room.slice(0, 60),
        window: viaDamageWindow ? "damage" : "report",
        ...issueRequestDetail,
      });
      const flagged = journaled
        ? await dbUpdateCount("gh_visits", `id=eq.${row.id}`, { issue_open: true, issue_ever: true })
        : -1;
      if (!journaled || flagged !== 1) {
        logErr("issue", "durable issue write failed — no success reported");
        res.status(502).json({ requestId, ok: false, error: "db_error" });
        return;
      }
      row.issue_open = true;
      row.issue_ever = true;
    }
    const upd = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
      "metadata[gh_state]": "issue_open",
      "metadata[gh_issue_open]": "1",
      "metadata[gh_issue_ever]": "1",
      "metadata[gh_issue_reason]": reason.slice(0, 200),
      "metadata[gh_issue_source]": "client",
      "metadata[gh_issue_room]": room.slice(0, 60),
      "metadata[gh_report_client_action]": "issue",
      "metadata[gh_report_responded_at]": nowIso,
    }).catch((error: unknown) => {
      // A network failure of this display-only mirror must not skip
      // the photo or notifications after the complaint is durable.
      // Legacy requests without a visit row have no such proof.
      if (!row) throw error;
      logErr("issue_metadata", error);
      return { ok: false, status: 0, data: {} };
    });
    if (!upd.ok) {
      // Durable truth already recorded: the charge IS paused even if
      // this display write failed. The returned view is built from
      // the locally-updated meta below, so the client still sees the
      // honest paused state; the owner triage reads the journal.
      logErr("issue", `stripe ${upd.status} (durable issue already recorded)`);
    }
    Object.assign(meta, {
      gh_state: "issue_open", gh_issue_open: "1",
      gh_issue_reason: reason.slice(0, 200), gh_issue_source: "client", gh_issue_room: room.slice(0, 60),
    });
    if (row) await storeIssuePhoto(row.id);

    // Best-effort notifications — the issue is already recorded on the
    // server at this point; an email failure changes nothing for the
    // client. The subject must not promise a pause when a payment was
    // already in flight: that charge may still complete, and the
    // issue then becomes a re-clean-or-refund case, not a block.
    if (RESEND_API_KEY) {
      // Owner: details and a private cabinet link; no lasting email photo copy.
      await sendMail({
        from: "Gatehouse site <info@gatehousehomecleaning.com>",
        to: [ownerNotificationEmail()],
        reply_to: "hello@gatehousehomecleaning.com",
        subject: `Issue reported — booking ${payload.bid}`,
        text:
          `A client reported an issue from the photo report.${paymentInFlight ? " A payment was already in progress when the issue arrived, so it may still complete — the issue stays open either way; review it for a re-clean or a refund." : " The charge is PAUSED and will not resume on its own — the client approves again to pay after the fix."}\n\n` +
          `Booking: ${payload.bid}\nClient: ${customer.name} <${customer.email}>\n` +
          `Room: ${room || "(not specified)"}\nWhat they said: ${reason || "(no description)"}\n` +
          issuePhotoNotice() + `\nOpen visit: ${ownerPanelUrl(row?.id)}`,
      });
      // Client: the confirmation promised on the page. Subject and
      // body are the spec's "Issue received" text verbatim; the
      // payment-in-flight variant keeps its honest separate wording
      // (the spec does not cover a charge already moving).
      if (customer.email) {
        await sendMail({
          from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
          to: [customer.email],
          reply_to: "hello@gatehousehomecleaning.com",
          subject: paymentInFlight
            ? "We received your report — a payment was already in progress"
            : "We received your cleaning concern",
          text:
            `Hi ${firstName},\n\n${paymentInFlight ? "A payment was already in progress and may still go through. We’ll reply within one business day. If the cleaning fell short, we’ll arrange a re-clean or a refund." : "We've received your message and paused payment for this visit. Your card won't be charged unless you approve the report.\n\nWe'll reply within one business day. We aim to provide a decision within 72 hours."}\n\nGatehouse Home Cleaning\n`,
        });
      }
    }
    res.status(200).json(paymentInFlight ? { ...view(), payment_in_flight: true } : view());
  } catch (error: unknown) {
    console.error(JSON.stringify({
      requestId, step: "unexpected",
      error: error instanceof Error ? error.message : String(error),
    }));
    res.status(500).json({ requestId, ok: false, error: "server_error" });
  }
}
