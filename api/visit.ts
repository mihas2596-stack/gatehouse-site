import { accessState, grantAccess, readEntry, unsafeEntryNote, writeEntry } from "./_entry_gate.js";
import { readPriority } from "./_visit_priority.js";
import { freeCancellation } from "../src/config/cancellation.js";
import { teamApprovalOnly, type Checklist, cleaningStarted, reportSubmitted } from "./_room_report.js";
import { parseArrivalWindow, arrivalWindowDetail } from "../src/lib/arrivalWindow.js";
import { pendingVisitDeadline } from "../src/lib/pending-visit.js";
import { loadBookingFrequency } from "./_booking_frequency.js";
import { clientVisitLink, authorizeSmsVisitScope, bookingReadToken, type SmsVisitScope } from "./_booking_links.js";
import { emailDocument } from "./_email_copy.js";
// /api/visit — the client's "Manage your visit" page backend.
//
// Authenticated by the same signed booking token (bt) as /api/report.
// GET returns everything the page needs: lifecycle state in plain terms,
// prices, the assigned cleaner, alternative dates when the requested
// date was declined, and the exact cancellation fee the server would
// apply now. Pending requests cancel free. Confirmed visits use the
// 48-hour rule in the Terms. POST actions:
//   accept_alt_date {date}  — pick one of the operator's alternatives
//   propose_date {date}     — suggest a different date (back to pending)
//   cancel {scope}          — scope "once" | "stop": cancel this visit,
//                             or this visit and all future recurring ones.
//                             The fee is recomputed on the server at
//                             cancel time; the client confirmed it on
//                             the page after seeing the same number.
//   update_access {notes?, no_photo_zones?} — entry instructions and
//                             rooms not to photograph.
// Nothing here charges the client: a recorded late-cancel fee is
// collected later by the operator (booking-action charge_fee).

import { createHmac, timingSafeEqual, createDecipheriv, createHash, randomUUID } from "crypto";
import { dbConfigured, dbSelect, dbSelectStrict, dbUpdate, dbUpdateCount, dbUpdateReturning, loadCancellationJournal, logEvent, logEventStrict, scheduleSnapshotMatch } from "./_db.js";
import { ownerNotificationEmail, ownerPanelUrl } from "./_owner_email.js";
import { issueStateFrom, everWaivedDecision, timerBlockReason } from "./_payment_basis.js";
import { pickCustomerByEmail, pickCard, confirmedPaymentMethodId, resolveCustomerByRowId } from "./_stripe_customer.js";
import { listCustomerCards } from "./card-status.js";
import { activeVisitConfirmation, atlantaArrivalMs, isVisitDateDeclined, visitDateStartNYMs } from "./_visit_date.js";
import {
  ENTRY_METHODS, clientEntryView, deleteAccess, isAccessExpired, saveAccess, saveAccessNote,
  type ClientEntryView, type EntryMethod,
} from "./_visit_access.js";

// Booking-scoped truth: the Stripe customer is shared by every booking of
// one email, so its metadata may describe a different booking. gh_visits
// (pinned at submission) and gh_events (per-booking journal) win for any
// booking the customer is not currently bound to.
type BookingRow = {
  id: string; booking_id: string; status: string | null; created_at?: string; updated_at?: string;
  client_name?: string | null; client_email?: string | null;
  amount_cents: number | null; cleaner_name: string | null;
  report_sent_at: string | null; report_bounced: boolean | null;
  access_notes: string | null; no_photo_zones: string | null;
  // The work scope stored at booking time (send-contact-email):
  // the same room list the cleaner checklist and the owner report
  // read. The client page (/visit) shows it too.
  entry_epoch?: string | null;
  lockup_on?: string | null;
  checklist?: { visit_priority?: unknown; locked_on?: string; rooms?: Array<{ name?: string }> } | string | null;
  report_status?: string | null;
  issue_open?: boolean | null; issue_ever?: boolean | null;
  // Waive durability (fix round 2): the `charge_waived` column
  // (migration 20261112_charge_waived). Absent (not yet migrated) =
  // undefined at runtime, which reads as "not waived".
  charge_waived?: boolean | null;
  visit_date?: string | null; window?: string | null;
  entry_method?: string | null; entry_detail?: string | null; entry_notes?: string | null;
  cleaner_id?: string | null;
  cleaner_profile?: unknown;
  job_response?: { answer?: string; access?: string } | null;
  stripe_customer_id?: string | null;
};

// Both JSONB and older serialized values occur on stored visits. Never
// return the raw profile or checklist to the customer.
function storedObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Room names from the visit's stored work scope — the same list the
 * cleaner checklist and the owner report show. A visit booked before
 * the checklist was stored has none, so the client page hides the
 * section instead of showing an empty list. */
export function rowRoomNames(row: BookingRow | null): string[] {
  const rooms = storedObject(row?.checklist).rooms;
  if (!Array.isArray(rooms)) return [];
  return rooms
    .map((r) => (r && typeof r === "object" ? (r as { name?: unknown }).name : null))
    .filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

/** Cleaner work phone from the per-visit profile (v2): the row is the
 * truth, because shared Stripe metadata is overwritten by other
 * bookings. Only the assigned cleaner's work contact is ever shown to
 * the client — never any other contact data. */
export function rowCleanerPhone(row: BookingRow | null): string {
  const phone = storedObject(row?.cleaner_profile).phone;
  return typeof phone === "string" ? phone : "";
}

function rowCleanerPhoto(row: BookingRow | null): string {
  const photo = storedObject(row?.cleaner_profile).photo;
  return typeof photo === "string" ? photo : "";
}
type BookingEvent = { visit_id?: string | null; event: string; detail: Record<string, unknown> | null; created_at: string };
// H7: strict journal loader — a failed read is a 502, never an
// empty journal (an empty journal would look like "no confirmation",
// "no issue", "no report").
async function bookingEventsStrict(bookingId: string, visitId: string): Promise<{ ok: boolean; events: BookingEvent[] }> {
  if (!dbConfigured()) return { ok: true, events: [] };
  const r = await dbSelectStrict<BookingEvent>(
    "gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=created_at.desc&limit=60`,
  );
  if (!r.ok) return { ok: false, events: [] };
  const scheduleEvent = (event: BookingEvent) =>
    event.event === "visit_created" || event.event === "visit_confirmed" || event.event === "date_proposed" || event.event === "visit_cancelled";
  const events = r.rows.filter((event) =>
    !scheduleEvent(event) || event.visit_id === undefined || event.visit_id === visitId);
  if (r.rows.length < 60) return { ok: true, events };

  // Activity can push an agreement outside the recent journal. Restore
  // this visit's scheduling decisions before determining its current fee.
  const history = await loadCancellationJournal(visitId);
  if (!history.ok) return { ok: false, events: [] };
  const agreementOrCancellation = (event: BookingEvent) => event.event === "visit_created" || event.event === "visit_confirmed" || event.event === "visit_cancelled"
    || (event.event === "date_proposed" && typeof event.detail?.["alt_dates"] === "string");
  const combined = [
    ...history.rows.filter(agreementOrCancellation),
    ...events.filter((event) => !agreementOrCancellation(event)),
  ];
  combined.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { ok: true, events: combined };
}
const latestEvent = (events: BookingEvent[], name: string): BookingEvent | null =>
  events.find((e) => e.event === name) ?? null;
const evStr = (ev: BookingEvent | null, key: string): string =>
  ev && typeof ev.detail?.[key] === "string" ? (ev.detail[key] as string) : "";
// H5: a scheduled re-clean, from the row (authority) or the journal
// (fallback until migration 20261112_reclean_fields). A re-clean
// report submitted/sent AFTER the arrangement means the re-clean is
// already reported — entry stays closed. A newer decision that
// supersedes the re-clean (waived / payment requested) cancels it.
// Without a journal anchor the row's "scheduled" stands on its own.
function recleanState(
  row: BookingRow | null,
  events: BookingEvent[],
): { scheduled: boolean; date: string | null; cleanerId: string | null; arrangedAt: string | null } {
  const none = { scheduled: false, date: null, cleanerId: null, arrangedAt: null };
  const rowWide = row as unknown as { reclean_status?: string | null; reclean_date?: string | null; reclean_cleaner_id?: string | null } | null;
  const decision = latestEvent(events, "issue_decision");
  const resolved = latestEvent(events, "issue_resolved");
  const latestDecision = decision?.detail?.["decision"];
  if (latestDecision === "waived" || latestDecision === "payment_requested") return none;
  // DA-01: the re-clean date lives on the issue_decision event
  // (issue_arrange_reclean logs reclean_date there); the
  // issue_resolved event carries it only for the legacy resolve
  // path. When both exist, the NEWER agreement wins (see
  // journalRecleanDate in api/cleaner.ts); a dateless newer
  // agreement means no date is agreed.
  const validDate = (d: unknown): string =>
    typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
  const decisionDate = latestDecision === "reclean" ? validDate(decision?.detail?.["reclean_date"]) : "";
  const resolvedDate = validDate(resolved?.detail?.["reclean_date"]);
  const journalDate =
    decision && resolved
      ? resolved.created_at > decision.created_at
        ? resolvedDate || null
        : decisionDate || null
      : decisionDate || resolvedDate || null;
  const arrangedAt =
    latestDecision === "reclean" ? decision!.created_at
    : journalDate ? resolved!.created_at
    : null;
  const scheduled = rowWide?.reclean_status === "scheduled" || arrangedAt !== null;
  if (!scheduled) return none;
  if (arrangedAt) {
    const reportedAfter = events.some(
      (e) => (e.event === "report_submitted" || e.event === "report_sent") && e.created_at > arrangedAt,
    );
    if (reportedAfter) return { ...none, arrangedAt };
  }
  return {
    scheduled: true,
    date: rowWide?.reclean_date ?? journalDate ?? null,
    cleanerId: rowWide?.reclean_cleaner_id ?? (row as unknown as { cleaner_id?: string | null } | null)?.cleaner_id ?? null,
    arrangedAt,
  };
}
// H7: strict loader that tells "no row" apart from "the DB could not
// be read". The GET view must fail closed on a read error, never show
// a wrong empty state (card_needed for a visit that exists).
async function latestBookingRowStrict(bookingId: string): Promise<{ ok: boolean; row: BookingRow | null }> {
  if (!dbConfigured()) return { ok: true, row: null };
  const r = await dbSelectStrict<BookingRow>(
    "gh_visits",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
  );
  if (!r.ok) return { ok: false, row: null };
  return { ok: true, row: r.rows[0] ?? null };
}
function issueOpenFrom(events: BookingEvent[]): boolean {
  const opened = latestEvent(events, "issue_opened");
  if (!opened) return false;
  const resolved = latestEvent(events, "issue_resolved");
  return !resolved || resolved.created_at < opened.created_at;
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
// Rebuild the metadata view of THIS booking from its DB row + journal.
// G1: the payment-method slot carries the REAL Stripe payment-method ID,
// never the display flag "1": hydrate writes this view back into the
// shared customer record, so "1" used to clobber the real card ID for
// every other booking of the same email.
function buildEffectiveMeta(row: BookingRow, events: BookingEvent[], paymentMethodId: string, tokenRecurring?: string, sharedState?: string): Record<string, string> {
  const confirmEv = activeVisitConfirmation(events);
  const proposedEv = latestEvent(events, "date_proposed");
  const cancelledEv = latestEvent(events, "visit_cancelled");
  // An operator approval is not client consent (G3): it must not surface
  // as an approved report here either.
  const approvedEv = events.find((e) => e.event === "report_approved" && e.detail?.["via"] !== "operator_approve") ?? null;
  const issueOpen = issueOpenFrom(events);
  // A decline lives only in the journal (date_proposed carrying
  // alt_dates, no row flag): without this mapping the row override
  // would hide the offered dates and the client could never accept
  // one. A later confirmation wins over an older decline.
  const declined = isVisitDateDeclined(proposedEv, confirmEv);
  // M5: surface a failed charge after reload, like api/report.ts.
  const failedEv = events.find((event) => event.event === "payment_failed" || event.event === "payment_requires_action") ?? null;
  const succeededEv = latestEvent(events, "payment_succeeded");
  const paymentFailed = Boolean(
    failedEv && (!succeededEv || succeededEv.created_at < failedEv.created_at),
  );
  // H1 (visit remainder): an unknown charge outcome must survive a
  // reload like a failed charge does (M5 pattern, mirrored from
  // api/report.ts buildEffectiveMeta) — never resurface as
  // "approved". Any of the unknown-outcome journal events counts; a
  // later success or a later confirmed failure supersedes it.
  const unknownEv = events.reduce<BookingEvent | null>((best, e) => {
    if (e.event !== "payment_unknown" && e.event !== "payment_unconfirmed" && e.event !== "payment_create_unknown") return best;
    return !best || e.created_at > best.created_at ? e : best;
  }, null);
  const paymentUnknown = Boolean(
    unknownEv &&
    (!succeededEv || succeededEv.created_at < unknownEv.created_at) &&
    (!failedEv || failedEv.created_at < unknownEv.created_at),
  );
  // V2: a client proposal is a date_proposed WITHOUT alt_dates, newer
  // than the latest confirmation. It is pending, not a new agreement:
  // the old confirmed date stays until the owner confirms the new one.
  const proposedPending = Boolean(proposedEv
    && typeof proposedEv.detail?.["alt_dates"] !== "string"
    && (!confirmEv || confirmEv.created_at < proposedEv.created_at));
  // V1: card_failed is written only by the Stripe webhook into shared
  // metadata and has no journal event, so the row override used to
  // swallow it (the client saw "card needed" instead of "card couldn't
  // be saved"). Restore it ONLY when nothing stronger applies: any
  // report, confirmation, or saved card beats it, and reconcileCard
  // already flips it to card_ready once a card exists.
  const baseState = row.status === "cancelled" ? "cancelled"
    : row.status === "paid" ? "paid"
    : row.status === "refunded" ? "refunded"
    : cancelledEv ? "cancelled"
    : issueOpen ? "issue_open"
    : paymentFailed ? "payment_failed"
    : paymentUnknown ? "payment_unknown"
    : approvedEv ? "approved"
    : declined ? "date_declined"
    : row.report_sent_at ? ""
    : paymentMethodId ? "card_ready" : "";
  return {
    gh_state: baseState === "" && sharedState === "card_failed" ? "card_failed" : baseState,
    gh_report_sent_at: row.report_sent_at ?? "",
    gh_first_price_cents: row.amount_cents != null ? String(row.amount_cents) : "",
    gh_recurring_price_cents: tokenRecurring && Number.isFinite(parseFloat(tokenRecurring))
      ? String(Math.round(parseFloat(tokenRecurring) * 100)) : "",
    ...confirmedSchedule(confirmEv, row),
    gh_cleaner_name: row.cleaner_name ?? "",
    // The row's own profile photo: metadata alone is shared across the
    // customer's bookings and used to be wiped to "" on every hydrate.
    gh_cleaner_photo: rowCleanerPhoto(row),
    // V1: offered dates exist only while the decline is live — after
    // the client accepts one, a reload must not resurrect stale offers.
    gh_alt_dates: declined ? evStr(proposedEv, "alt_dates") : "",
    gh_proposed_date: evStr(proposedEv, "date"),
    gh_proposed_pending: proposedPending ? "1" : "",
    gh_cancel_scope: evStr(cancelledEv, "scope"),
    // N-entry: old plaintext row.access_notes are NEVER copied into
    // Stripe metadata (or emails, journals, logs) anymore. The
    // gh_visit_access table is the only entry channel; legacy rows
    // are handled by the prepared migration, not by re-publishing
    // their contents into a shared customer record.
    gh_no_photo_zones: row.no_photo_zones ?? "",
    gh_payment_method: paymentMethodId,
    gh_issue_open: issueOpen ? "1" : "",
    // A waived visit is its own client state (no "Card we'll charge"):
    // the latest issue decision lives in the journal, and the waive
    // mirror writes gh_state "approved" into shared metadata, so the
    // flag has to come from the journal, not from gh_state.
    // Ever-waived (fix round 2), not latest-decision, plus the
    // durable row flag: a waive followed by a new complaint and a
    // request for payment must still read as waived.
    gh_charge_waived: everWaivedDecision(events) || row.charge_waived === true ? "1" : "",
  };
}
// Write this booking's DB/journal state into the shared customer's
// metadata before an action runs against it, so no field of another
// booking leaks into this booking's writes.
async function hydrateCustomerMeta(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  row: BookingRow,
  events: BookingEvent[],
): Promise<void> {
  const eff = buildEffectiveMeta(row, events, customer.metadata["gh_payment_method"] ?? "", undefined, customer.metadata["gh_state"] ?? "");
  if (!eff["gh_state"] && customer.metadata["gh_state"]) {
    // G3: a stale operator "approved" must not survive hydration — with
    // no client approval, the truth for a sent report is "report_sent".
    const approvedEv = events.find((e) => e.event === "report_approved" && e.detail?.["via"] !== "operator_approve");
    eff["gh_state"] = customer.metadata["gh_state"] === "approved" && !approvedEv && row.report_sent_at
      ? "report_sent"
      : customer.metadata["gh_state"];
  }
  const params: Record<string, string> = { "metadata[gh_booking_id]": row.booking_id };
  for (const [k, v] of Object.entries(eff)) params[`metadata[${k}]`] = v;
  params["metadata[gh_report_amount_cents]"] = row.amount_cents != null ? String(row.amount_cents) : "";
  params["metadata[gh_report_bounced]"] = row.report_bounced ? "1" : "";
  await stripePost(secretKey, `/customers/${customer.id}`, params);
  for (const [k, v] of Object.entries(eff)) customer.metadata[k] = v;
  customer.metadata["gh_booking_id"] = row.booking_id;
  customer.metadata["gh_report_amount_cents"] = params["metadata[gh_report_amount_cents]"];
  customer.metadata["gh_report_bounced"] = params["metadata[gh_report_bounced]"];
}

const STRIPE_API = "https://api.stripe.com/v1";
const LATE_CANCEL_FEE_CENTS = 2500; // Terms: $25 inside 48 hours

const _rlHits = new Map<string, number[]>();
function rateLimit(ip: string, maxPerMinute: number): boolean {
  const now = Date.now();
  const arr = (_rlHits.get(ip) ?? []).filter((t) => now - t < 60000);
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

type Req = {
  url?: string;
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

const ALLOWED_ORIGINS = [
  "https://gatehousehomecleaning.com",
  "https://www.gatehousehomecleaning.com",
  "http://localhost:8080",
];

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
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${STRIPE_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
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
  type RawCust = { id: string; email?: string; name?: string; metadata?: Record<string, string> };
  const shape = (c: RawCust) => ({
    id: c.id,
    email: typeof c.email === "string" ? c.email : "",
    name: typeof c.name === "string" ? c.name : "",
    metadata: c.metadata ?? {},
  });
  const query = `metadata['gh_booking_id']:'${bookingId.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query, limit: "1" })}`);
  if (res.ok) {
    const list = (res.data["data"] as RawCust[] | undefined) ?? [];
    return list.length > 0 ? shape(list[0]) : null;
  }
  const listRes = await stripeGet(secretKey, `/customers?${new URLSearchParams({ limit: "100" })}`);
  if (!listRes.ok) return null;
  const list = (listRes.data["data"] as RawCust[] | undefined) ?? [];
  const found = list.find((c) => c.metadata?.["gh_booking_id"] === bookingId);
  return found ? shape(found) : null;
}

export type VisitState =
  | "card_needed" | "card_failed" | "awaiting_confirmation" | "confirmed"
  | "date_declined" | "report_sent" | "issue_open" | "approved" | "paid"
  | "payment_issue" | "payment_unknown" | "cancelled" | "date_passed" | "waived" | "refunded";

// B6: a visit whose date is already past is its own state. Without it a
// stale requested/confirmed booking kept asking the client to save a card
// for a visit that already happened, and the confirm-by deadline read as
// a live promise. Only pre-visit states map here — cancelled, paid,
// reported, disputed and approved bookings never become date_passed.
function todayInNewYork(nowMs: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(nowMs));
}

export function deriveVisitState(meta: Record<string, string>, requestedDate = "", nowMs = Date.now()): VisitState {
  const state = meta["gh_state"] ?? "";
  if (state === "cancelled") return "cancelled";
  if (state === "paid") return "paid";
  // Fix round 2: a refunded visit is its own state — it must never
  // fall through to "report_sent" (which would show "Card we'll
  // charge" for a visit whose payment was returned).
  if (state === "refunded") return "refunded";
  // A waived visit is closed without a charge — it must never surface
  // as "approved" (the waive mirror writes gh_state "approved") or as
  // "report_sent" (which would show "Card we'll charge"). Checked
  // before the issue/approved branches: the waive clears issue_open
  // and the journal is the authority.
  if (meta["gh_charge_waived"] === "1") return "waived";
  if (state === "payment_failed") return "payment_issue";
  if (state === "date_declined") return "date_declined";
  if (meta["gh_issue_open"] === "1" || state === "issue_open") return "issue_open";
  // H1: an unknown charge outcome is its own state — it must never
  // surface as "approved": no outcome has been confirmed yet.
  if (state === "payment_unknown") return "payment_unknown";
  if (state === "approved" || state === "payment_pending") return "approved";
  if (meta["gh_report_sent_at"]) return "report_sent";
  // B6: the agreed/requested date is in the past — the visit never
  // happened, so the page must say so instead of asking for a card.
  const effectiveDate = meta["gh_confirmed_date"] || requestedDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) && effectiveDate < todayInNewYork(nowMs)) return "date_passed";
  if (meta["gh_confirmed_date"]) return "confirmed";
  if (state === "card_ready") return "awaiting_confirmation";
  if (state === "card_failed") return "card_failed";
  return "card_needed";
}

export function visitMomentMs(meta: Record<string, string>, requestedDate: string, windowOverride = ""): number {
  const date = meta["gh_confirmed_date"] || requestedDate;
  const times = parseArrivalWindow(windowOverride || meta["gh_confirmed_window"]);
  if (!times) return NaN;
  const [hour, minute] = times.start.split(":").map(Number);
  return atlantaArrivalMs(date, hour * 60 + minute);
}

function cancellationAssessment(meta: Record<string, string>, requestedDate: string, nowMs: number, windowOverride = "") {
  const state = deriveVisitState(meta, requestedDate, nowMs);
  const confirmed = Boolean(meta["gh_confirmed_date"] || meta["gh_booking_confirmed"] === "1");
  if (!confirmed || ["cancelled", "paid", "date_declined"].includes(state)) return { feeCents: 0, review: false };
  const visitMs = visitMomentMs(meta, requestedDate, windowOverride);
  if (!Number.isFinite(visitMs)) return { feeCents: 0, review: true };
  const late = state !== "date_passed" && visitMs - nowMs < 48 * 3600 * 1000;
  return { feeCents: late ? LATE_CANCEL_FEE_CENTS : 0, review: false };
}

export function cancelFeeCents(meta: Record<string, string>, requestedDate: string, nowMs: number, windowOverride = ""): number {
  return cancellationAssessment(meta, requestedDate, nowMs, windowOverride).feeCents;
}

type ScheduleRow = { status?: unknown; visit_date?: unknown; window?: unknown };
type Confirmation = { detail: Record<string, unknown> | null };

function confirmedSchedule(confirmation: Confirmation | null, row: ScheduleRow) {
  const date = confirmation?.detail?.["date"];
  const window = confirmation?.detail?.["window"];
  const rowDate = typeof row.visit_date === "string" ? row.visit_date : "";
  const rowWindow = typeof row.window === "string" ? row.window : "";
  return {
    gh_booking_confirmed: confirmation ? "1" : "",
    gh_confirmed_date: confirmation ? (typeof date === "string" && date ? date : rowDate) : "",
    gh_confirmed_window: confirmation ? (typeof window === "string" && window ? window : (!date || date === rowDate ? rowWindow : "")) : "",
  };
}

export function cancellationForVisit(confirmation: Confirmation | null, row: ScheduleRow, nowMs: number, free = false) {
  if (free) return { confirmed: Boolean(confirmation), feeCents: 0, review: false };
  const schedule = confirmedSchedule(confirmation, row);
  const meta = { ...schedule, gh_state: typeof row.status === "string" ? row.status : "" };
  return { confirmed: Boolean(confirmation), ...cancellationAssessment(meta, "", nowMs) };
}

function money(cents: number | null): string | null {
  if (cents === null || !Number.isFinite(cents) || cents <= 0) return null;
  return `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;
}

const q = (v: string | string[] | undefined): string =>
  Array.isArray(v) ? v[0] ?? "" : v ?? "";

// Reconcile the saved-card state with Stripe itself: the webhook normally
// maintains gh_payment_method, but a missing webhook secret or a dropped
// event must not hide a card that Stripe actually holds. Backfills the
// metadata cache when a card is found.
// G4 L10: a GET/read path must not mutate card state. Reconciling
// still READS Stripe's list (so the page shows the true card), but the
// metadata backfill (gh_payment_method / gh_state=card_ready) happens
// only when allowWrite is set — i.e. behind an explicit POST action.
// The reconciled card id is returned either way, so the caller can
// display it from memory without persisting anything on a read.
async function reconcileCard(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  confirmedPmId?: string | null,
  opts?: { allowWrite?: boolean },
): Promise<string> {
  const allowWrite = opts?.allowWrite === true;
  const existing = customer.metadata["gh_payment_method"] ?? "";
  if (existing) return existing;
  // LB-06/DA-20: the single page of 10 cards used to silently drop
  // the booking's own card past 10 cards on file. Reuse the paginated
  // listCustomerCards instead; a Stripe read failure is still a soft
  // no-card, never a throw up the stack.
  let list: Array<{ id: string }>;
  try {
    list = await listCustomerCards(secretKey, customer.id);
  } catch {
    return "";
  }
  // C13: the booking's card_confirmed event wins; else a lone card.
  // Several cards with no booking signal is ambiguous — no backfill
  // of an arbitrary card (chargeVisit still prefers card_confirmed
  // at charge time, and the choice UI asks the client).
  const picked = pickCard(list, { confirmedPmId, cachedPmId: null });
  if (picked.status !== "ok") return "";
  const pm = picked.pm;
  if (!allowWrite) return pm;
  const patch: Record<string, string> = { "metadata[gh_payment_method]": pm };
  const state = customer.metadata["gh_state"] ?? "";
  if (!state || state === "awaiting_card" || state === "card_failed") {
    patch["metadata[gh_state]"] = "card_ready";
  }
  await stripePost(secretKey, `/customers/${customer.id}`, patch);
  customer.metadata["gh_payment_method"] = pm;
  if (patch["metadata[gh_state]"]) customer.metadata["gh_state"] = "card_ready";
  return pm;
}

export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.query?.quo_link === "1") {
    if (req.method !== "POST") return res.status(405).json({ ok: false });
    if (!rateLimit(clientIp(req.headers), 60)) return res.status(429).json({ ok: false });
    try {
      const { redeemQuoLink } = await import("./_quo_link.js");
      const token = (req.body as { token?: unknown } | null)?.token;
      const result = await redeemQuoLink(token);
      return res.status(result.status).json(result.bt ? { bt: result.bt } : { ok: false });
    } catch { return res.status(503).json({ ok: false }); }
  }
  if (req.query?.sms === "1") {
    const { default: smsHandler } = await import("./_sms_handler.js");
    return smsHandler(req, res);
  }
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
    console.error(JSON.stringify({ requestId, step, error: err instanceof Error ? err.message : String(err) }));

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
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (req.method === "GET") {
      bt = bookingReadToken(req.headers.authorization, q((req.query ?? {})["bt"]));
    } else {
      bt = typeof body["bt"] === "string" ? body["bt"] : "";
      action = typeof body["action"] === "string" ? body["action"] : "";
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
    // P0-4: a preview token is read-only — every visit change (accept /
    // propose date, cancel, entry updates) is refused here, before any
    // write (including the card reconcile below). GET stays open: the
    // preview page reads this same payload.
    if (req.method === "POST" && payload.preview === true) {
      res.status(403).json({ requestId, ok: false, error: "preview_read_only" });
      return;
    }
    const boundCustomer = await findCustomerByBooking(STRIPE_SECRET_KEY, payload.bid);
    // H7: a DB read error must be a 502, never a wrong empty state
    // (card_needed for a visit that exists, an empty journal that
    // looks like "no confirmation / no issue / no report").
    const rowRes = await latestBookingRowStrict(payload.bid);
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
      const evRes = await bookingEventsStrict(payload.bid, row.id);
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
    if (customer && row) { customer.name = row.client_name || payload.name || customer.name; customer.email = row.client_email || payload.email || customer.email; }
    const bound = Boolean(boundCustomer);
    // G4 L10: reconcile on a GET is a read — it must not write
    // card_ready into Stripe metadata. Only a POST action may persist
    // the backfill. The returned id is still used for display (below),
    // from memory, without persisting anything on a read.
    let reconciledPm = "";
    if (customer) {
      try {
        reconciledPm = await reconcileCard(STRIPE_SECRET_KEY, customer, confirmedPaymentMethodId(events), { allowWrite: req.method === "POST" && action !== "cancel" });
      } catch {
        /* cached metadata still applies */
      }
    }
    if (!customer && !row) {
      res.status(200).json({
        requestId, ok: true, state: "card_needed" as VisitState,
        booking: { service: payload.service ?? "", date: payload.date ?? "", first: payload.first ?? "" },
      });
      return;
    }
    if (!customer) {
      // Booking exists in the DB but no Stripe customer at all: the card
      // was never saved. The view below renders from the DB row alone.
      customer = { id: "", metadata: {}, email: payload.email, name: payload.name };
    }
    // Before any WRITE action on an unbound booking, sync the shared
    // customer's metadata to this booking's own state.
    if (req.method === "POST" && action !== "cancel" && row && !bound && customer.id) {
      try {
        await hydrateCustomerMeta(STRIPE_SECRET_KEY, customer, row, events);
      } catch {
        /* actions below re-check state before writing */
      }
    }
    // With a DB row, the booking-scoped view ALWAYS comes from the row +
    // journal — even when this customer is currently bound to the booking,
    // because a legacy binding can carry another booking's stale fields.
    // POST actions used to read state from the shared customer metadata
    // instead, so one booking's stale "cancelled" blocked another
    // booking's cancel (409 already_cancelled). Same override for both
    // methods now: the row + journal are the per-booking truth.
    const meta = row
      ? { ...customer.metadata, ...buildEffectiveMeta(row, events, reconciledPm || customer.metadata["gh_payment_method"] || "", payload.recurring, customer.metadata["gh_state"] ?? "") }
      : customer.metadata;
    // B6: the token often carries no date (owner-minted links) — fall
    // back to the visit row so /visit shows the date instead of blank rows.
    const requestedDate = payload.date || row?.visit_date || "";
    const currentCancellation = () => freeCancellation(row?.checklist, events, row?.id) ? { feeCents: 0, review: false } : cancellationAssessment(meta, row ? "" : requestedDate, Date.now());

    // §3: the saved card's brand/last4 + whether THIS booking confirmed it.
    // A card on file without a card_confirmed event is a choice waiting
    // for the client — never an assumed confirmation.
    let cardBrand = "";
    let cardLast4 = "";
    const selectedCardEvent = latestEvent(events, "card_confirmed");
    const cardConfirmed = Boolean(selectedCardEvent);
    if (customer.id && meta["gh_payment_method"]) {
      try {
        // LB-06/DA-20: the full (paginated) card list, so the
        // booking's own card is found past 10 cards on file. C13:
        // brand/last4 must describe THIS booking's card, not whatever
        // card Stripe lists first — the old single-card fallback
        // (show the only other card when the booking's card was
        // detached) is gone with the complete list: no match now
        // shows no details instead of another card's.
        const pmList = await listCustomerCards(STRIPE_SECRET_KEY, customer.id);
        const pm = pmList.find((c) => c.id === meta["gh_payment_method"]);
        cardBrand = String(pm?.card?.brand ?? "");
        cardLast4 = String(pm?.card?.last4 ?? "");
      } catch { /* best-effort — the choice UI falls back to no details */ }
    }

    if (typeof selectedCardEvent?.detail?.["brand"] === "string") cardBrand = selectedCardEvent.detail["brand"] as string;
    if (typeof selectedCardEvent?.detail?.["last4"] === "string") cardLast4 = selectedCardEvent.detail["last4"] as string;

    // Entry arrangement (spec A §5-6): only once the visit is confirmed
    // AND a cleaner is assigned, and only while the visit is not done.
    // The secret itself never enters this view — only has_secret.
    const entryConfirmed = Boolean(activeVisitConfirmation(events));
    // H5: entry reopens for a scheduled re-clean — the original access
    // row was deleted when the report was sent, so the cleaner has no
    // lock code for the re-clean until the client re-saves it (or the
    // owner sets it).
    const reclean = recleanState(row, events);
    // N10: entry closes when the cleaner finishes (report
    // submitted/sent), not only when the owner publishes it. Before
    // that change, a finished-but-unpublished report still accepted
    // new secrets.
    const entryAvailable = Boolean(
      row && entryConfirmed && (meta["gh_cleaner_name"] ?? "").trim() !== ""
        && row.status !== "cancelled" && (
          (!row.report_sent_at && row.report_status !== "submitted" && row.report_status !== "sent")
          || reclean.scheduled
        ),
    );
    const entryDate = reclean.scheduled ? reclean.date : (row?.visit_date || meta["gh_confirmed_date"]);
    const currentSchedule = reclean.scheduled || (
      (!meta["gh_confirmed_date"] || meta["gh_confirmed_date"] === row?.visit_date) &&
      (!meta["gh_confirmed_window"] || JSON.stringify(parseArrivalWindow(meta["gh_confirmed_window"])) ===
        JSON.stringify(parseArrivalWindow(row?.window))));
    let arrangement = row && entryAvailable ? await readEntry(row.id) : null;
    const entryForClient = (): ClientEntryView => clientEntryView(
      arrangement && !isAccessExpired(arrangement) ? arrangement : null, entryAvailable);
    let entryView = entryForClient();
    const refreshEntry = async () => {
      if (row && entryAvailable) arrangement = await readEntry(row.id);
      entryView = entryForClient();
    };
    const atomicEntry = !!row && "entry_epoch" in row;
    const checklist = storedObject(row?.checklist);
    const emailOnly = checklist.email_only === true;
    const timerReason = timerBlockReason({ ...issueStateFrom(events, row?.issue_open ?? null, row?.issue_ever ?? null), bounced: row?.report_bounced ?? false }) ??
      (teamApprovalOnly(checklist as Checklist) ? "approval_required" : null);
    const profile = storedObject(row?.cleaner_profile);
    const partner = storedObject(profile.partner);
    const partnerId = typeof partner.id === "string" ? partner.id : "";
    const team = partnerId && typeof profile.lead_name === "string" && profile.lead_name.trim() &&
      typeof partner.name === "string" && partner.name.trim()
      ? { lead_name: profile.lead_name, name: profile.lead_name + " & " + partner.name } : null;
    // Keep general instructions in the booked scope. The lead's entry note
    // and secret are separate, even when this visit changes teams.
    const canWriteTeamNote = Boolean(team && entryAvailable && !reclean.scheduled && currentSchedule &&
      row?.status === "confirmed" && row.updated_at && row.report_status === "none" && !checklist.started_at &&
      Array.isArray(checklist.rooms) && checklist.rooms.length && arrangement !== undefined);
    const frequency = await loadBookingFrequency(payload.bid, { events, payload });
    const view = () => {
      const gate = accessState(row ?? {}, arrangement);
      const firstCents = parseInt(meta["gh_first_price_cents"] ?? "", 10);
      const recCents = parseInt(meta["gh_recurring_price_cents"] ?? "", 10);
      const { feeCents: fee } = reportSubmitted(row) ? { feeCents: 0 } : currentCancellation();
      return {
        requestId,
        ok: true,
        // P0-4: the client page renders read-only when this is true.
        preview: payload.preview === true,
        state: deriveVisitState(meta, requestedDate),
        booking: {
          // Service falls back to the visit row: owner-minted and report
          // links carry no service in their payload, so without this the
          // client page shows no service at all on those visits.
          service: payload.service || (row as unknown as { service?: string } | null)?.service || "",
          // §5: the server-recorded first-visit service ("deep" when the
          // client answered No to recent professional cleaning) — the
          // label every surface must show, not the form's "Standard".
          first_service: (latestEvent(events, "visit_created")?.detail?.["first_service"] as string | undefined) ?? "",
          frequency,
          requested_date: requestedDate,
          confirmed_date: meta["gh_confirmed_date"] ?? "",
          window: meta["gh_confirmed_window"] || row?.window || "",
          first: money(Number.isFinite(firstCents) ? firstCents : null) ?? payload.first ?? "",
          recurring: money(Number.isFinite(recCents) ? recCents : null),
        },
        ...(emailOnly ? { email_only: true, email_access_confirmed: entryAvailable && currentSchedule && gate.confirmed,
          email_access_can_confirm: entryAvailable && currentSchedule && !payload.preview && gate.canConfirm && !gate.confirmed } : {}),
        ...(entryAvailable ? { entry_ready: gate.ready, entry_revision: gate.revision,
          entry_changed_after_start: gate.changedAfterStart } : {}),
        cleaner: meta["gh_cleaner_name"]
          ? { name: meta["gh_cleaner_name"], ...team, photo: rowCleanerPhoto(row) || meta["gh_cleaner_photo"] || "",
              phone: emailOnly ? "" : rowCleanerPhone(row) }
          : null,
        // The rooms this visit covers — the same list the cleaner
        // checklist and the owner report show, so the client sees
        // what is included instead of a bare service name.
        rooms: rowRoomNames(row),
        visit_priority: row?.checklist && typeof row.checklist === "object" ? readPriority(row.checklist.visit_priority) : undefined,
        alt_dates: (meta["gh_alt_dates"] ?? "").split(",").filter(Boolean),
        // V2: a pending client proposal survives reloads — the old
        // agreed date stays the agreement until the owner confirms.
        proposed_date: meta["gh_proposed_date"] ?? "",
        proposed_pending: meta["gh_proposed_pending"] === "1",
        // V3/U02: the auto-charge timer's real eligibility, identical
        // on /visit and /report — a resolved dispute (issue_ever) or a
        // bounced report blocks the countdown too, never just an open
        // issue. The timer predicate here must match the charge gate.
        charge_timer_blocked: timerReason !== null,
        charge_timer_block_reason: timerReason,
        cancel_fee_cents: fee,
        cancel_fee: money(fee) ?? "$0",
        cancelled_scope: meta["gh_cancel_scope"] ?? "",
        cancelled_by_gatehouse: latestEvent(events, "visit_cancelled")?.detail?.["requested_by"] === "gatehouse",
        // Legacy access_notes are no longer a secret channel: entry
        // arrangements live in gh_visit_access (see entry below).
        access_notes: "",
        entry: entryView,
        entry_date: entryAvailable ? entryDate : null,
        lockup_requested: Boolean(entryAvailable && entryDate && row?.lockup_on === entryDate && entryView.method === "arrange"),
        locked_on: !reclean.scheduled && row?.checklist && typeof row.checklist === "object" &&
          (row.report_status === "submitted" || row.report_status === "sent") ? row.checklist.locked_on ?? null : null,
        entry_available: entryAvailable,
        ...(canWriteTeamNote && !payload.preview ? {
          team_note: typeof checklist.team_note === "string" ? checklist.team_note : "",
          team_note_version: checklist.team_note_version ?? "initial",
        } : {}),
        // Quote-time entry preference (non-secret): shown to the client
        // after confirmation and pre-fills the entry form. Secrets stay
        // in gh_visit_access (entry above); this never carries them.
        entry_choice: row && (entryAvailable || (!row.report_sent_at && row.report_status !== "submitted" && row.report_status !== "sent")) ? {
          method: row.entry_method ?? null,
          detail: row.entry_detail ?? null,
          notes: row.entry_notes ?? null,
        } : null,
        no_photo_zones: meta["gh_no_photo_zones"] ?? "",
        has_card: Boolean(meta["gh_payment_method"]),
        card_brand: cardBrand,
        card_last4: cardLast4,
        card_confirmed: cardConfirmed,
        // The cleaner has submitted the report and the owner has not
        // published it yet: the customer's review period has NOT started.
        // Gated on confirmation: a report submitted for a visit that was
        // never confirmed must NOT render as "cleaning complete" next to
        // "awaiting confirmation" — that contradiction was the reported
        // break. Unpublished reports stay invisible to the client either
        // way; this flag only drives the "preparing" note.
        cleaning_started: cleaningStarted(row) && row?.report_status === "draft",
        schedule_locked: cleaningStarted(row) || reportSubmitted(row) || !!row?.report_sent_at || row?.report_status === "sent",
        report_preparing: Boolean(reportSubmitted(row) && !row?.report_sent_at),
        // Internal scope-review flag, surfaced to the customer only as a
        // plain explanation (the agreed price never changes silently).
        scope_review_needed: Boolean(latestEvent(events, "scope_review")),
        confirm_by: !meta["gh_confirmed_date"] && deriveVisitState(meta, requestedDate) === "awaiting_confirmation"
          ? pendingVisitDeadline(requestedDate, latestEvent(events, "visit_created")?.created_at || row?.created_at)
          : undefined,
      };
    };

    if (req.method === "GET") {
      res.status(200).json(view());
      return;
    }
    if (cleaningStarted(row) && (row?.report_status === "draft" || row?.report_status === "returned") && ["cancel", "propose_date", "accept_alt_date"].includes(action)) {
      res.status(409).json({ requestId, ok: false, error: "cleaning_started" });
      return;
    }
    if (reportSubmitted(row) && ["cancel", "propose_date", "accept_alt_date", "update_access"].includes(action)) {
      res.status(409).json({ requestId, ok: false, error: "report_locked" });
      return;
    }
    if (!customer.id && !(row && action === "cancel")) {
      res.status(404).json({ requestId, ok: false, error: "booking_not_found" });
      return;
    }

    const state = deriveVisitState(meta, requestedDate);
    if (state === "cancelled") {
      res.status(409).json({ requestId, ok: false, error: "already_cancelled" });
      return;
    }
    let notificationFailed = false;
    const notify = async (subject: string, text: string, toClient: boolean) => {
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      if (!RESEND_API_KEY) { notificationFailed = true; return; }
      if (toClient && !customer.email) { notificationFailed = true; return; }
      const to = toClient ? [customer.email] : [ownerNotificationEmail()];
      try {
        const link = toClient
          ? clientVisitLink(STRIPE_SECRET_KEY, { bid: payload.bid, email: customer.email || payload.email, name: customer.name })
          : ownerPanelUrl(row?.id);
        const label = toClient ? "View my visit" : "Open owner panel";
        const content = text.replace(/\n+Gatehouse Home Cleaning\n?$/, "");
        const result = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
            to, reply_to: "hello@gatehousehomecleaning.com", subject,
            text: toClient ? `${content}\n\n${label}:\n${link}\n\nGatehouse Home Cleaning\n` : `${text}\n\nOpen visit: ${link}`,
            html: emailDocument({
              firstName: toClient ? (customer.name || "there").split(/\s+/)[0] : "Gatehouse",
              heading: subject.replace(/ — booking .+$/, ""),
              paragraphs: [content.replace(/^Hi [^,]+,\n\n/, "")],
              action: { url: link, label }, linkNote: toClient, supportNote: toClient,
            }),
          }),
          signal: AbortSignal.timeout(15000),
        });
        notificationFailed ||= !result.ok;
        await logEvent(row?.id ?? null, payload.bid, "system", result.ok ? "notification_email_sent" : "notification_email_failed", { kind: subject.slice(0, 100), audience: toClient ? "client" : "owner" });
      } catch {
        notificationFailed = true;
        await logEvent(row?.id ?? null, payload.bid, "system", "notification_email_failed", { audience: toClient ? "client" : "owner" });
      }
    };

    if (action === "accept_alt_date") {
      const date = typeof body["date"] === "string" ? body["date"] : "";
      const alts = (meta["gh_alt_dates"] ?? "").split(",").filter(Boolean);
      // RA16: the row is the agreement's durable record — it is
      // written FIRST, and a failed write is a 502 with nothing else
      // changed (no meta, no event, no notification, no success
      // response). The old order wrote meta + event first and
      // ignored a failed row write, so the client saw a confirmed
      // date the cleaner and owner views never received. The meta
      // write is checked too: a success response must never rest on
      // unpersisted metadata.
      //
      // Idempotent replay: a prior attempt may have written the row
      // + journal before the meta write failed. The decline is then
      // consumed (the confirm event is newer), so the state/alts gate
      // above would 409 a retry for a date that is already agreed.
      // When the row and the journal already confirm THIS date, skip
      // straight to healing the shared metadata instead of failing.
      const priorConfirm = activeVisitConfirmation(events);
      const alreadyConfirmed = Boolean(
        row && row.visit_date === date && priorConfirm?.detail?.["date"] === date,
      );
      // P8: a sent report pins the visit date — moving it afterwards
      // orphans the report (status confirmed, report_status sent) and
      // its 24h charge timer still points at the old date. The
      // idempotent replay (the row already has THIS date) is not a
      // move and still heals the shared metadata.
      if (!alreadyConfirmed && (row?.report_sent_at || meta["gh_report_sent_at"])) {
        res.status(409).json({ requestId, ok: false, error: "report_already_sent" });
        return;
      }
      if (!alreadyConfirmed && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(visitDateStartNYMs(date)))) {
        res.status(400).json({ requestId, ok: false, error: "bad_date" });
        return;
      }
      // An offered date can expire while an email or page stays open.
      // Replaying an existing agreement remains safe, but never create
      // a new confirmation for a date that has already passed.
      if (!alreadyConfirmed && date < todayInNewYork(Date.now())) {
        res.status(409).json({ requestId, ok: false, error: "date_in_past" });
        return;
      }
      if (!alreadyConfirmed) {
        if (state !== "date_declined" || !alts.includes(date)) {
          res.status(409).json({ requestId, ok: false, error: "date_not_offered" });
          return;
        }
      }
      if (row && !alreadyConfirmed) {
        const datePatch: Record<string, unknown> = { visit_date: date, status: "confirmed" };
        if (meta["gh_confirmed_window"]) datePatch.window = meta["gh_confirmed_window"];
        const changed = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), datePatch);
        if (changed !== 1) {
          res.status(502).json({ requestId, ok: false, error: "db_error" });
          return;
        }
        // N14: the row AND the journal are the agreement, together.
        // A failed journal write used to return 200 anyway, so after
        // a reload the client saw the old date while the cleaner saw
        // the new one. Now a journal failure rolls the row back to
        // the previous date/window (verified) and returns an error;
        // only a failed rollback — DB down twice — is "unknown".
        const journaled = await logEventStrict(row.id, payload.bid, "client", "visit_confirmed", { date, ...arrivalWindowDetail(meta["gh_confirmed_window"] || row.window || "") });
        if (!journaled) {
          const rolledBack = await dbUpdateCount("gh_visits", `id=eq.${row.id}&status=eq.confirmed&visit_date=eq.${encodeURIComponent(date)}`, {
            status: row.status,
            visit_date: row.visit_date ?? null,
            window: row.window ?? null,
          });
          logErr("accept_alt_date", rolledBack === 1
            ? "journal failed — date rolled back"
            : "journal failed AND rollback failed — date state unknown");
          res.status(502).json({
            requestId, ok: false,
            error: rolledBack === 1 ? "db_error" : "date_state_unknown",
          });
          return;
        }
      }
      // Retries are safe: on the row-failure path nothing was written,
      // so meta still offers the alternatives; on the meta-failure
      // path the replay branch above skips the consumed decline and
      // heals the shared metadata here.
      const sharedHadConfirmation = customer.metadata["gh_confirmed_date"] === date;
      const metaRes = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_state]": "card_ready",
        "metadata[gh_booking_confirmed]": "1",
        "metadata[gh_confirmed_date]": date,
        "metadata[gh_alt_dates]": "",
      });
      if (!metaRes.ok) {
        res.status(502).json({ requestId, ok: false, error: "stripe_error" });
        return;
      }
      Object.assign(meta, { gh_state: "card_ready", gh_booking_confirmed: "1", gh_confirmed_date: date, gh_alt_dates: "" });
      // Notify once per agreement: a replay that only heals shared
      // metadata must not re-notify the owner on every retry click.
      if (!sharedHadConfirmation) {
        await notify(`Date accepted — booking ${payload.bid}`, `The client accepted the alternative date ${date} for booking ${payload.bid}.`, false);
      }
      res.status(200).json({ ...view(), notification_email_sent: !notificationFailed });
      return;
    }

    if (action === "propose_date") {
      const date = typeof body["date"] === "string" ? body["date"].slice(0, 10) : "";
      // MB-14/DA-44: a bare YYYY-MM-DD regex accepts impossible dates
      // ("2026-13-40") and past dates — a dead proposal the owner
      // can only decline later (confirm refuses it). Validate the
      // calendar date and require a future date (America/New_York
      // "today", same clock the gates use).
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(visitDateStartNYMs(date))) {
        res.status(400).json({ requestId, ok: false, error: "bad_date" });
        return;
      }
      if (date <= todayInNewYork(Date.now())) {
        res.status(400).json({ requestId, ok: false, error: "date_in_past" });
        return;
      }
      // B6: a passed date must be reschedulable — that is the whole point
      // of the date_passed banner ("pick a new date").
      if (state !== "date_declined" && state !== "awaiting_confirmation" && state !== "confirmed" && state !== "date_passed") {
        res.status(409).json({ requestId, ok: false, error: "cannot_reschedule_now" });
        return;
      }
      if (meta["gh_proposed_pending"] === "1" && meta["gh_proposed_date"] === date) {
        res.status(200).json({ ...view(), already: true });
        return;
      }
      // V2: a proposal does NOT clear the agreed date. The confirmed
      // date stays the agreement until the owner confirms the new one;
      // the proposal travels separately (gh_proposed_date + the
      // date_proposed journal event) and is visible after reload.
      // MB-14: the Stripe write is checked — a failed metadata copy
      // used to return 200 with a proposed_date the server never
      // stored.
      const resetDeclined = state === "date_declined";
      const proposed = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        ...(resetDeclined ? {
          "metadata[gh_booking_confirmed]": "", "metadata[gh_confirmed_date]": "", "metadata[gh_confirmed_window]": "",
        } : {}),
        "metadata[gh_state]": "card_ready",
        "metadata[gh_proposed_date]": date,
      });
      if (!proposed.ok) {
        res.status(502).json({ requestId, ok: false, error: "stripe_error" });
        return;
      }
      Object.assign(meta, {
        ...(resetDeclined ? confirmedSchedule(null, {}) : {}),
        gh_state: "card_ready", gh_proposed_date: date, gh_proposed_pending: "1",
      });
      // The proposal is read from this journal after refresh. A Stripe
      // mirror alone is not a saved request for a booking with a DB row.
      if (row && !await logEventStrict(row.id, payload.bid, "client", "date_proposed", { date })) {
        res.status(503).json({ requestId, ok: false, error: "proposal_not_saved" });
        return;
      }
      await notify(`New date proposed — booking ${payload.bid}`, `The client proposed a new date: ${date} (booking ${payload.bid}). Confirm or decline it in the dashboard flow.`, false);
      res.status(200).json({ ...view(), proposed_date: date, notification_email_sent: !notificationFailed });
      return;
    }

    if (action === "cancel") {
      const scope = body["scope"] === "stop" ? "stop" : "once";
      // H1: an unknown charge outcome blocks cancel like a done visit
      // does — the payment may already have gone through, so the
      // client retries the payment first; once the outcome is known
      // (paid or failed) cancel behaves normally again.
      // MA-02/DA-14: the derived state returns issue_open BEFORE
      // report_sent (and waived even earlier, refunded earlier still),
      // so a report-sent visit with an open dispute, a waived visit
      // and a refunded visit all slipped past the old block-list.
      // Block on the DERIVED state, mirroring owner_cancel (which
      // refuses once the report is sent): a disputed visit ends in
      // re-clean / waive / payment, never in a $25-fee cancel, and a
      // refunded visit must keep its refund record.
      if (state === "paid" || state === "report_sent" || state === "approved" || state === "payment_unknown"
        || state === "issue_open" || state === "waived" || state === "refunded") {
        res.status(409).json({ requestId, ok: false, error: "visit_already_done" });
        return;
      }
      const { feeCents: fee, review } = currentCancellation();
      const expectedFee = body["expected_fee_cents"];
      if (expectedFee !== undefined && expectedFee !== 0 && expectedFee !== LATE_CANCEL_FEE_CENTS) {
        res.status(400).json({ requestId, ok: false, error: "invalid_expected_fee" });
        return;
      }
      if (typeof expectedFee === "number" && fee > expectedFee) {
        res.status(409).json({ requestId, ok: false, error: "cancellation_fee_changed", cancel_fee_cents: fee });
        return;
      }
      // LB-17/DA-46: the entry revocation result is surfaced to the
      // client — a failed deleteAccess used to be only a journal line
      // under a success response. The cleaner view gates cancelled
      // visits, so a stale secret is not usable, but the client and
      // the owner must see the warning instead of a clean success.
      let accessDeleted = true;
      if (row) {
        const previousStatus = row.status;
        const changed = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), { status: "cancelled" });
        if (changed !== 1) {
          // M11 twin (same race as owner_cancel): the conditional
          // update lost to a concurrent cancel — re-read the row and
          // return the CURRENT state instead of a confusing 503. An
          // already-cancelled visit is an idempotent cancel (200, the
          // fee the winner recorded, no duplicate journal/Stripe/email
          // side effects); only a row that is still cancellable on
          // re-read (a genuine DB failure) keeps the 503.
          const reread = await latestBookingRowStrict(payload.bid);
          if (!reread.ok) { res.status(503).json({ requestId, ok: false, error: "cancellation_not_saved" }); return; }
          const current = reread.row;
          if (!current) { res.status(404).json({ requestId, ok: false, error: "booking_not_found" }); return; }
          const currentStatus = current.status ?? "";
          if (currentStatus === "cancelled") {
            const journal = await bookingEventsStrict(payload.bid, row.id);
            const cancelledEv = journal.ok ? latestEvent(journal.events, "visit_cancelled") : null;
            const recordedFee = cancelledEv?.detail?.["fee_cents"];
            const settledFee = typeof recordedFee === "number" ? recordedFee : null;
            row.status = "cancelled";
            meta["gh_state"] = "cancelled";
            if (journal.ok) events = journal.events;
            meta["gh_cancel_fee_cents"] = settledFee === null ? "" : String(settledFee);
            res.status(200).json({ ...view(), fee_cents: settledFee, already_cancelled: true, notification_email_sent: false });
            return;
          }
          if (reportSubmitted(current) || cleaningStarted(current)) {
            res.status(409).json({ requestId, ok: false, error: "report_locked" });
            return;
          }
          if (currentStatus === "paid" || currentStatus === "refunded") {
            res.status(409).json({ requestId, ok: false, error: "visit_already_done" });
            return;
          }
          if (changed === 0 && (previousStatus !== current.status || row.updated_at !== current.updated_at)) {
            const journal = await bookingEventsStrict(payload.bid, current.id);
            if (!journal.ok) {
              res.status(503).json({ requestId, ok: false, error: "db_unreadable" });
              return;
            }
            const fresh = cancellationForVisit(activeVisitConfirmation(journal.events), current, Date.now(), freeCancellation(current.checklist, journal.events, current.id));
            if (typeof expectedFee === "number" && fresh.feeCents > expectedFee) {
              res.status(409).json({ requestId, ok: false, error: "cancellation_fee_changed", cancel_fee_cents: fresh.feeCents });
            } else {
              res.status(409).json({ requestId, ok: false, error: "visit_state_changed" });
            }
            return;
          }
          res.status(503).json({ requestId, ok: false, error: "cancellation_not_saved" });
          return;
        }
        const journaled = await logEventStrict(row.id, payload.bid, "client", "visit_cancelled", {
          scope, fee_cents: fee, ...(review ? { review_arrival_window: true } : {}), confirmed_at_cancellation: Boolean(activeVisitConfirmation(events)),
        });
        if (!journaled) {
          const rollback = await dbUpdateCount("gh_visits", `id=eq.${row.id}&status=eq.cancelled`, { status: previousStatus });
          res.status(503).json({ requestId, ok: false, error: rollback === 1 ? "cancellation_not_saved" : "cancellation_state_unknown" }); return;
        }
        row.status = "cancelled";
        accessDeleted = await deleteAccess(row.id);
        await logEvent(row.id, payload.bid, "client", accessDeleted ? "entry_revoked" : "entry_revoke_failed");
      }
      if (row && !bound && customer.id) {
        // Rebind a shared customer only after the cancellation succeeds.
        try {
          await hydrateCustomerMeta(STRIPE_SECRET_KEY, customer, row, events);
        } catch {
          // The durable cancellation is already recorded in the visit journal.
        }
      }
      const cancellationSync = customer.id ? await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_state]": "cancelled",
        "metadata[gh_cancel_scope]": scope,
        "metadata[gh_cancel_fee_cents]": String(fee),
        "metadata[gh_cancelled_at]": new Date().toISOString(),
      }) : null;
      if (!cancellationSync?.ok && !row) { res.status(503).json({ requestId, ok: false, error: "cancellation_not_saved" }); return; }
      Object.assign(meta, { gh_state: "cancelled", gh_cancel_scope: scope, gh_cancel_fee_cents: String(fee) });
      const scopeText = scope === "stop"
        ? "This visit is cancelled. Your request to stop repeat visits is recorded. Gatehouse will confirm changes to any other separately confirmed visits."
        : "This visit is cancelled. Any other confirmed visits are unchanged. Tell us if you also want to cancel them.";
      // S13/N24: the fee promise must match what charge_fee can
      // actually collect — with no card on file it returns 409
      // no_payment_method, so promising "your saved card" is false.
      // The fee is still recorded and due; the owner follows up.
      const hasCard = Boolean(meta["gh_payment_method"]);
      await notify(
        scope === "stop" ? "Visit cancelled — repeat-visit stop requested" : "Your visit is cancelled",
        `Hi ${(customer.name || "").trim().split(/\s+/)[0] || "there"},\n\n${scopeText}\n` +
          (fee > 0
            ? hasCard
              ? `A $25 fee applies for cancelling less than 48 hours ahead. It’s a manual charge, so we will apply it to your saved card ourselves.\n`
              : `The $25 fee applies for cancelling less than 48 hours ahead. Since there’s no card on file for this booking, it is recorded and due. We’ll contact you about payment.\n`
            : `Your cancellation is free.\n`) +
          (hasCard
            ? `Your saved card stays on file. Ask us anytime to remove it.\n\nGatehouse Home Cleaning\n`
            : `Gatehouse Home Cleaning\n`),
        true,
      );
      await notify(`Cancelled (${scope}) — booking ${payload.bid}`, `Booking ${payload.bid} cancelled by the client. Scope: ${scope}. Fee recorded: ${fee} cents.${review ? " Review the original confirmation. Its arrival time could not be verified, so no fee was recorded." : ""}`, false);
      res.status(200).json({ ...view(), fee_cents: fee, notification_email_sent: !notificationFailed, ...(accessDeleted ? {} : { entry_revoke_failed: true }) });
      return;
    }

    if (action === "save_team_note") {
      if (!canWriteTeamNote || !row?.updated_at || body.entry_revision !== accessState(row, arrangement).revision ||
          body.team_note_version !== (checklist.team_note_version ?? "initial")) {
        res.status(409).json({ requestId, ok: false, error: "team_note_changed" });
        return;
      }
      const note = body.team_note;
      if (typeof note !== "string" || note.length > 500) {
        res.status(400).json({ requestId, ok: false, error: "invalid_team_note" });
        return;
      }
      if (unsafeEntryNote(note, "", arrangement) ||
          /\b(?:passcode|password|keypad|lock\s?box|door\s?(?:code|pin)|code|pin|key|keys|combination)\b|(?:\d[\s.-]*){3}/i.test(note)) {
        res.status(400).json({ requestId, ok: false, error: "private_team_note" });
        return;
      }
      const next = { ...checklist, team_note: note.trim(), team_note_version: randomUUID() };
      const saved = await dbUpdateReturning<BookingRow>("gh_visits",
        scheduleSnapshotMatch(row) + "&report_status=eq.none", { checklist: next },
        new Date(Math.max(Date.now(), Date.parse(row.updated_at) + 1)).toISOString());
      if (saved?.length !== 1) {
        res.status(saved ? 409 : 502).json({ requestId, ok: false, error: saved ? "team_note_changed" : "db_error" });
        return;
      }
      Object.assign(row, saved[0]);
      Object.assign(checklist, next);
      res.status(200).json(view());
      return;
    }
    const entryAction = ["confirm_access","save_entry","delete_entry","set_entry_choice"].includes(action) ||
      (action === "update_access" && typeof body.notes === "string");
    if (entryAction && row && entryAvailable) {
      const gate = accessState(row, arrangement);
      if (arrangement === undefined) {
        res.status(502).json({ requestId, ok: false, error: "db_error" });
        return;
      }
      if ((atomicEntry || body.entry_revision !== undefined || action === "confirm_access") && body.entry_revision !== gate.revision) {
        res.status(409).json({ requestId, ok: false, error: "entry_changed" });
        return;
      }
      const note = action === "save_entry" ? body.note : action === "update_access" ? body.notes : "";
      if (typeof note === "string" && unsafeEntryNote(note, typeof body.secret === "string" ? body.secret : "", arrangement)) {
        res.status(400).json({ requestId, ok: false, error: "secret_in_note" });
        return;
      }
    }
    if (action === "confirm_access") {
      if (!entryAvailable || !currentSchedule || !emailOnly || !row || !accessState(row, arrangement).canConfirm) {
        res.status(409).json({ requestId, ok: false, error: "entry_not_ready" });
        return;
      }
      if (!await grantAccess(row, arrangement, "client")) {
        res.status(409).json({ requestId, ok: false, error: "entry_changed" });
        return;
      }
      res.status(200).json(view());
      return;
    }
    const commitEntry = async (changes: Parameters<typeof writeEntry>[1]) => {
      const error = await writeEntry(row!, changes);
      if (!error) return true;
      res.status(error === "entry_changed" ? 409 : 502).json({ requestId, ok: false, error });
      return false;
    };

    if (action === "update_access") {
      const notes = typeof body["notes"] === "string" ? body["notes"].slice(0, 500) : null;
      const zones = typeof body["no_photo_zones"] === "string" ? body["no_photo_zones"] : null;
      if (zones !== null && zones.length > 200) {
        res.status(400).json({ requestId, ok: false, error: "zones_too_long" });
        return;
      }
      const params: Record<string, string> = {};
      if (zones !== null) params["metadata[gh_no_photo_zones]"] = zones;
      if (Object.keys(params).length === 0 && notes === null) {
        res.status(400).json({ requestId, ok: false, error: "nothing_to_update" });
        return;
      }
      // M12: validate FIRST — against the row (entry_available, loaded
      // above) — before writing anything. The old order wrote the
      // no-photo zones into Stripe metadata and only then hit the
      // entry_not_available 409 for the notes, so a rejected request
      // still leaked the zones write; and the visit-row write below
      // was unchecked, so a failed row update still returned 200.
      if (notes !== null && (!row || !entryAvailable)) {
        res.status(409).json({ requestId, ok: false, error: "entry_not_available" });
        return;
      }
      if (Object.keys(params).length > 0) {
        const metaRes = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, params);
        if (!metaRes.ok) {
          res.status(502).json({ requestId, ok: false, error: "stripe_error" });
          return;
        }
        Object.assign(meta, { ...(zones !== null ? { gh_no_photo_zones: zones } : {}) });
      }
      // Legacy entry-notes path, re-routed: notes are a general note in
      // gh_visit_access, never Stripe metadata and never the visit row.
      // N10: after Finish/cancel/publication/expiry the old path must
      // not save notes either — entry is closed, full stop. Zones
      // (no-photo areas) are unaffected and still save above.
      // MB-15/DA-45: saveAccessNote returns a boolean — a failed note
      // save used to return 200 as if the note were saved.
      if (notes !== null && row) {
        if (atomicEntry) {
          if (!await commitEntry({ action: "note", note: notes })) return;
          row.entry_notes = null;
        } else {
          const noteSaved = await saveAccessNote(row.id, payload.bid, notes, {
            cleanerId: reclean.scheduled
              ? (reclean.cleanerId ?? (row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null)
              : ((row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null),
            visitDate: reclean.scheduled ? (reclean.date ?? row.visit_date) : row.visit_date,
          });
          if (!noteSaved) {
            res.status(502).json({ requestId, ok: false, error: "db_error" });
            return;
          }
        }
        await refreshEntry();
      }
      if (row && zones !== null) {
        const changed = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), { no_photo_zones: zones });
        if (changed !== 1) {
          res.status(502).json({ requestId, ok: false, error: "db_error" });
          return;
        }
        row.no_photo_zones = zones;
      }
      res.status(200).json(view());
      return;
    }

    if (action === "save_entry") {
      if (!entryAvailable || !row) {
        res.status(409).json({ requestId, ok: false, error: "entry_not_available" });
        return;
      }
      const method = typeof body["method"] === "string" ? body["method"] : "";
      if (!(ENTRY_METHODS as string[]).includes(method)) {
        res.status(400).json({ requestId, ok: false, error: "invalid_entry_method" });
        return;
      }
      const note = typeof body["note"] === "string" ? body["note"].slice(0, 500) : "";
      const secret = typeof body["secret"] === "string" ? body["secret"].slice(0, 1000) : "";
      // N11: the client states what happens to the secret — keep
      // (editing only the note), replace (a newly typed code), or
      // delete (explicit removal). An empty secret field with no
      // action keeps the saved code; it never wipes it.
      const rawAction = typeof body["secret_action"] === "string" ? body["secret_action"] : "";
      const secretAction = rawAction === "delete" ? "delete"
        : rawAction === "replace" ? "replace"
        : secret ? "replace" : "keep";
      if (method !== "arrange" && secret) {
        res.status(400).json({ requestId, ok: false, error: "secret_not_needed" });
        return;
      }
      // A code alone never authorizes a lock-up notice. A stale form
      // cannot transfer the request to a new visit date.
      const lockup = body["lockup_on"] ?? null;
      if (lockup !== null && (method !== "arrange" || !entryDate || lockup !== entryDate)) {
        res.status(409).json({ requestId, ok: false, error: "entry_date_changed" });
        return;
      }
      // H5: entry saved for a re-clean binds to the re-clean cleaner
      // and date, not the original visit — the code must open the door
      // for the re-clean, and must expire with it.
      if (atomicEntry) {
        if (!await commitEntry({ action: "save", method: method as EntryMethod, note, secret,
          secretAction: method === "arrange" ? secretAction : "delete", lockup: typeof lockup === "string" ? lockup : null })) return;
      } else {
        const saved = await saveAccess({
          visitId: row.id, bookingId: payload.bid, method: method as EntryMethod,
          note, secret: method === "arrange" ? secret : "",
          secretAction: method === "arrange" ? secretAction : "delete",
          cleanerId: reclean.scheduled
            ? (reclean.cleanerId ?? (row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null)
            : ((row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null),
          visitDate: reclean.scheduled ? (reclean.date ?? row.visit_date ?? null) : (row.visit_date ?? null),
        });
        if (!saved.ok) {
          res.status(502).json({ requestId, ok: false, error: saved.error ?? "db_error" });
          return;
        }
      }
      await logEvent(row.id, payload.bid, "client", "entry_saved");
      const choice = {
        entry_method: method === "home" ? "home" : method === "someone" ? "other_person" : "arrange_before",
        ...(method === "arrange" ? {} : { entry_detail: null }),
        entry_notes: atomicEntry ? null : note || null,
        lockup_on: lockup,
      };
      const changed = atomicEntry ? 1 : await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), choice);
      if (changed !== 1) {
        res.status(changed === 0 ? 409 : 502).json({ requestId, ok: false, error: "entry_sync_failed" });
        return;
      }
      Object.assign(row, choice);
      await refreshEntry();
      res.status(200).json({ ...view(), entry_saved: true });
      return;
    }

    if (action === "delete_entry") {
      if (!row) {
        res.status(404).json({ requestId, ok: false, error: "booking_not_found" });
        return;
      }
      // N09: a failed delete must NOT look like a successful
      // removal to the client.
      if (atomicEntry) {
        if (!entryAvailable) {
          res.status(409).json({ requestId, ok: false, error: "entry_not_available" });
          return;
        }
        if (!await commitEntry({ action: "delete" })) return;
      } else if (!await deleteAccess(row.id)) {
        res.status(502).json({ requestId, ok: false, error: "entry_delete_failed" });
        return;
      }
      await logEvent(row.id, payload.bid, "client", "entry_deleted");
      const reset = { entry_method: null, entry_detail: null, entry_notes: null, lockup_on: null };
      if (!atomicEntry && await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), reset) !== 1) {
        res.status(409).json({ requestId, ok: false, error: "entry_sync_failed" });
        return;
      }
      Object.assign(row, reset);
      arrangement = null;
      entryView = entryForClient();
      res.status(200).json({ ...view(), entry_saved: true });
      return;
    }

    if (action === "set_entry_choice") {
      if (!entryAvailable || !row) {
        res.status(409).json({ requestId, ok: false, error: "entry_not_available" });
        return;
      }
      // Narrow surface: only "decide later" goes through here. Meeting
      // and arrange choices use save_entry (which also syncs the row).
      if (body["method"] !== "decide_later") {
        res.status(400).json({ requestId, ok: false, error: "invalid_entry_choice" });
        return;
      }
      // A withdrawn arrangement must not leave a stale secret behind.
      if (atomicEntry) {
        if (!entryAvailable) {
          res.status(409).json({ requestId, ok: false, error: "entry_not_available" });
          return;
        }
        if (!await commitEntry({ action: "later" })) return;
      } else if (!await deleteAccess(row.id)) {
        res.status(502).json({ requestId, ok: false, error: "entry_delete_failed" });
        return;
      }
      const reset = { entry_method: "decide_later", entry_detail: null, entry_notes: null, lockup_on: null };
      if (!atomicEntry && await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), reset) !== 1) {
        res.status(409).json({ requestId, ok: false, error: "entry_sync_failed" });
        return;
      }
      Object.assign(row, reset);
      await logEvent(row.id, payload.bid, "client", "entry_choice_changed", { method: "decide_later" });
      arrangement = null;
      entryView = entryForClient();
      res.status(200).json({ ...view(), entry_saved: true });
      return;
    }

    res.status(400).json({ requestId, ok: false, error: "invalid_action" });
  } catch (error: unknown) {
    logErr("unexpected", error);
    res.status(500).json({ requestId, ok: false, error: "server_error" });
  }
}
