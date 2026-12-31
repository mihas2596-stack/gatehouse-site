import { deepAreas } from "../src/config/deepAreas.js";
import { arrivalLabel, type ArrivalRequest } from "../src/lib/arrivalPreference.js";
import { authorizeSmsVisitScope, type SmsVisitScope } from "./_booking_links.js";
import { pendingVisitDeadline, pendingVisitUpdate } from "../src/lib/pending-visit.js";
import { gatehouseSiteOrigin } from "./_origin.js";
import { createHmac, timingSafeEqual, randomUUID, createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import { dbConfigured, dbSelect, dbSelectStrict, dbInsert, logEvent, logEventStrict } from "./_db.js";
import { emailDate, emailDocument } from "./_email_copy.js";
import { notifyOwnerCardReady } from "./_owner_email.js";
import { loadBookingFrequency } from "./_booking_frequency.js";
import { priceWithFrequency } from "../src/lib/bookingFrequency.js";
import { pickCustomerByEmail, pickCard, confirmedPaymentMethodId, resolveCustomerByRowId, type StripeCustomerLite } from "./_stripe_customer.js";
import { isVisitDateDeclined } from "./_visit_date.js";
import { measureVerifiedCard } from "./_card_measurement.js";

// Booking-scoped truth. The Stripe customer is shared by every booking of
// one email, so its metadata can describe a DIFFERENT booking than the one
// being viewed. gh_visits (pinned at submission) and gh_events (the
// per-booking journal) are the source of truth for this booking's own
// price, confirmation and email history.
type BookingRow = {
  checklist?: { arrival_request?: ArrivalRequest; rooms?: Array<{ name: string; items?: { label: string }[] }> } | null;
  id: string; booking_id: string; status: string | null;
  amount_cents: number | null; service: string | null; visit_date: string | null;
  stripe_customer_id?: string | null;
  client_name?: string | null; client_email?: string | null; created_at?: string | null; report_sent_at?: string | null;
  issue_open?: boolean | null; issue_ever?: boolean | null;
  window?: string | null; is_test?: boolean | null;
};
// Only public checklist labels can become card-step copy. Do not return
// room notes, decisions, user-supplied room names or the checklist itself.
export function bookedWork(checklist: BookingRow["checklist"]): string {
  const rooms = checklist?.rooms;
  if (!Array.isArray(rooms)) return "";
  const names = new Set(rooms.map(r => r?.name));
  const labels = new Set(rooms.flatMap(r => Array.isArray(r?.items) ? r.items.map(i => i?.label) : []));
  const selected: string[] = [];
  for (const name of ["Bedroom", "Bathroom", "Half bathroom"]) {
    const count = rooms.filter(r => r?.name === name || r?.name?.startsWith?.(name + " ")).length;
    if (count) selected.push(count + " " + (name === "Bathroom" ? "full bathroom" : name.toLowerCase()) + (count === 1 ? "" : "s"));
    else if (names.has(name + "s")) selected.push(name + "s");
  }
  for (const name of ["Kitchen", "Living room"]) if (names.has(name)) selected.push(name);
  for (const { name } of Object.values(deepAreas)) if (names.has(name)) selected.push(name);
  for (const appliance of ["oven", "fridge", "cabinets"]) {
    if (labels.has("Inside " + appliance + " cleaned")) selected.push("Inside " + appliance);
  }
  if (labels.has("Baseboards and doors wiped")) selected.push("Detail work");
  if (labels.has("All safely reachable interior windows cleaned")) selected.push("All reachable interior windows");
  else for (const label of labels) {
    const count = /^Interior windows cleaned — (\d{1,2}) windows$/.exec(label)?.[1];
    if (count) selected.push(count + (count === "1" ? " interior window" : " interior windows"));
  }
  if (labels.has("Blinds and window sills cleaned")) selected.push("Blinds and sills");
  if (labels.has("Extra pet-hair work completed (pet waste is not included)")) selected.push("Extra pet hair removal");
  return selected.join(" · ");
}

type BookingEvent = { event: string; detail: Record<string, unknown> | null; created_at: string };
async function latestBookingRow(bookingId: string): Promise<BookingRow | null> {
  if (!dbConfigured()) return null;
  const result = await dbSelectStrict<BookingRow>(
    "gh_visits",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
  );
  if (!result.ok) throw new Error("status_unavailable");
  return result.rows[0] ?? null;
}
async function bookingEvents(bookingId: string): Promise<BookingEvent[]> {
  if (!dbConfigured()) return [];
  const result = await dbSelectStrict<BookingEvent>("gh_events", `booking_id=eq.${encodeURIComponent(bookingId)}&order=created_at.desc&limit=60`);
  if (!result.ok) throw new Error("status_unavailable");
  return result.rows;
}
const latestEvent = (events: BookingEvent[], name: string): BookingEvent | null =>
  events.filter((e) => e.event === name).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
async function findCustomerByEmail(
  secretKey: string,
  email: string,
  bookingId?: string | null,
): Promise<{ id: string; metadata: Record<string, string>; email?: string; name?: string } | null> {
  const query = `email:'${email.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query, limit: "10" })}`);
  if (!res.ok) throw new Error("stripe_unavailable");
  const list = (res.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [];
  // C13: never take list[0] unchecked — the pick requires an exact
  // email match and prefers the customer bound to this booking.
  const picked = pickCustomerByEmail(list, email, bookingId);
  return picked
    ? { id: picked.id, metadata: picked.metadata ?? {}, email: picked.email, name: picked.name }
    : null;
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

// Standalone card setup also receives a signed token. Only visit evidence
// may turn its receipt into a cleaning request or a private visit link.
function hasCleaningRequest(row: BookingRow | null, payload: BookingPayload | null, metadata?: Record<string, string>): boolean {
  if (row || payload?.service || payload?.date || payload?.first) return true;
  return Boolean(payload && metadata?.gh_booking_id === payload.bid &&
    (metadata.gh_booking_confirmed === "1" || metadata.gh_requested_date || Number(metadata.gh_first_price_cents) > 0));
}

const TOKEN_TTL_SECONDS = 60 * 24 * 3600;

const b64urlEncode = (s: string): string =>
  Buffer.from(s, "utf8").toString("base64url");
const b64urlDecode = (s: string): string =>
  Buffer.from(s, "base64url").toString("utf8");

// v2 booking-link tokens: the payload is AES-256-GCM encrypted, so a link
// carries nothing readable (no name, email or prices) into analytics, server
// logs or a forwarded message. v1 tokens were signed-but-readable JSON;
// verifiers still accept them so links already emailed keep working until
// they expire (60 days). New v2 links live 30 days.
const TOKEN_TTL_V2_SECONDS = 30 * 24 * 3600;

function tokenKey(secret: string): Buffer {
  return createHash("sha256").update(`gatehouse-booking-link:${secret}`).digest();
}

function encryptBookingPayload(secret: string, payload: BookingPayload): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(secret), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2.${Buffer.concat([iv, tag, ct]).toString("base64url")}`;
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
    // Legacy v1: HMAC-signed readable payload.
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

// Booking-link signing key, separate from STRIPE_SECRET_KEY so that a Stripe
// key rotation does not invalidate outstanding booking links. Set
// BOOKING_LINK_SECRET in Vercel; until then it falls back to the Stripe key
// and old links keep working.
const bookingLinkSecret = (stripeKey: string): string =>
  process.env["BOOKING_LINK_SECRET"] || stripeKey;

// Verify with the dedicated key first, then the legacy Stripe key, so links
// issued before the dedicated key was set keep working through rotation.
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

// GET /api/card-status?session_id=cs_...&bt=...
//
// Server-side verification that a card was actually saved via Stripe.
// The frontend must NEVER trust ?saved=1 alone.
//
// Verification steps:
//  1. If a booking token (bt) is given, verify its HMAC signature.
//  2. Retrieve the Checkout Session from Stripe.
//  3. Require: mode == "setup", status == "complete".
//  4. Retrieve the SetupIntent; require status == "succeeded".
//  5. If a booking token was given, require the session's
//     client_reference_id / metadata.gh_booking_id to match the token's
//     booking_id, and the session customer to own that booking.
//
// Returns { ok, verified, status: "saved"|"pending"|"failed"|"unknown",
//           booking: { first, recurring, service, date } | null }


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

const q = (v: string | string[] | undefined): string =>
  Array.isArray(v) ? v[0] ?? "" : v ?? "";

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
    body: new URLSearchParams(params).toString(),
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

// G3 (10-card limit): Stripe's list endpoint caps at 100 per page
// and used to be called with limit=10, so a client with more than 10
// cards could have their booking's own card silently dropped from the
// list (pickCard then guessed or reported no card). Page through the
// whole list instead. As a backstop, the booking's confirmed card is
// fetched directly by id when it is not on any page — it is never
// silently dropped.
type StripeCardRow = {
  id: string;
  allow_redisplay?: string | null;
  card?: { brand?: string; last4?: string; exp_month?: number; exp_year?: number };
};
// 16.11 (item 6): a displayable saved-card option for an explicit
// client choice. Only masked data leaves the server (brand, last4,
// expiry); the id is the selection value — the POST re-verifies
// ownership against the booking-bound Customer, so the choice is
// bound to the booking by the bt token that authenticates the call.
type SavedCardOption = { id: string; brand: string; last4: string; exp_month?: number; exp_year?: number };
export async function listCustomerCards(secretKey: string, customerId: string): Promise<StripeCardRow[]> {
  const all: StripeCardRow[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ type: "card", limit: "100" });
    if (startingAfter) params.set("starting_after", startingAfter);
    const res = await stripeGet(
      secretKey,
      `/customers/${encodeURIComponent(customerId)}/payment_methods?${params}`,
    );
    if (!res.ok) throw new Error("stripe_unavailable");
    const data = (res.data["data"] as StripeCardRow[] | undefined) ?? [];
    all.push(...data);
    if (!res.data["has_more"]) break;
    const last = data[data.length - 1];
    if (!last) break;
    startingAfter = last.id;
  }
  return all;
}

// Reconcile the saved-card state with Stripe itself. The webhook normally
// maintains gh_payment_method on the customer, but a missing webhook secret
// or a dropped event must not make the whole site believe there is no card:
// Stripe's own payment-method list is the source of truth. When a card is
// found there, the metadata cache is backfilled so every other reader
// (visit page, operator actions, auto-charge) sees the same truth.
//
// G4 L10: the backfill is a WRITE and belongs only behind an explicit
// action — pass allowWrite:true from POST confirm_card. A GET/read
// reconciles from memory only: it returns the card for display but
// never writes gh_payment_method / gh_state=card_ready to Stripe.
type CardDetails = { id: string; brand: string; last4: string };
type AmbiguousCard = { ambiguous: true };
function isAmbiguousCard(card: CardDetails | AmbiguousCard | null): card is AmbiguousCard {
  return !!card && "ambiguous" in card;
}
async function reconcileCard(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  confirmedPmId?: string | null,
  opts?: { allowWrite?: boolean },
): Promise<CardDetails | AmbiguousCard | null> {
  const allowWrite = opts?.allowWrite === true;
  const existing = customer.metadata["gh_payment_method"] ?? "";
  const list = await listCustomerCards(secretKey, customer.id);
  // C13: the booking's card_confirmed event wins; else the cached
  // card when still attached; else a lone card. Several cards with
  // no booking signal is ambiguous — the caller asks the client to
  // confirm instead of showing/charging a guessed card.
  const picked = pickCard(list, { confirmedPmId, cachedPmId: existing || null });
  let pm = picked.status === "ok" ? list.find((c) => c.id === picked.pm) : undefined;
  if (!pm && confirmedPmId) {
    // The booking's own card was not on any page (or the list capped
    // out): fetch it directly by id so it is never silently dropped.
    // ownedCard verifies it still belongs to this customer.
    const direct = await ownedCard(secretKey, customer.id, confirmedPmId);
    if (direct) pm = { id: direct.id, card: { brand: direct.brand, last4: direct.last4 } };
  }
  if (!pm) {
    if (picked.status === "ambiguous") return { ambiguous: true };
    return null;
  }
  const pmId = pm.id;
  if (!allowWrite) {
    return { id: pmId, brand: String(pm.card?.brand ?? ""), last4: String(pm.card?.last4 ?? "") };
  }
  if (existing !== pmId) {
    const patch: Record<string, string> = { "metadata[gh_payment_method]": pmId };
    const state = customer.metadata["gh_state"] ?? "";
    if (!state || state === "awaiting_card" || state === "card_failed") {
      patch["metadata[gh_state]"] = "card_ready";
    }
    await stripePost(secretKey, `/customers/${customer.id}`, patch);
    customer.metadata["gh_payment_method"] = pmId;
    if (patch["metadata[gh_state]"]) customer.metadata["gh_state"] = "card_ready";
  }
  return { id: pmId, brand: String(pm.card?.brand ?? ""), last4: String(pm.card?.last4 ?? "") };
}

async function ownedCard(
  secretKey: string,
  customerId: string,
  paymentMethod: string,
  options?: { requireRedisplay: boolean },
): Promise<CardDetails | null> {
  const result = await stripeGet(secretKey, `/payment_methods/${encodeURIComponent(paymentMethod)}`);
  if (result.status === 404) return null;
  if (!result.ok) throw new Error("stripe_unavailable");
  const pm = result.data;
  const owner = typeof pm["customer"] === "string" ? pm["customer"] : (pm["customer"] as { id?: string } | null)?.id;
  if (owner !== customerId) return null;
  if (options?.requireRedisplay && pm["allow_redisplay"] !== "always") return null;
  const card = pm["card"] as { brand?: string; last4?: string } | undefined;
  if (!card) return null;
  return { id: paymentMethod, brand: String(card.brand ?? ""), last4: String(card.last4 ?? "") };
}

export async function recordCheckoutCardForOwner(secretKey: string, bookingId: string, customerId: string, paymentMethod: string): Promise<void> {
  const row = await latestBookingRow(bookingId);
  if (!row || row.status !== "requested") return;
  if (row.stripe_customer_id && row.stripe_customer_id !== customerId) return;
  const stripeCustomer = await stripeGet(secretKey, `/customers/${encodeURIComponent(customerId)}`);
  if (!stripeCustomer.ok) throw new Error("stripe_unavailable");
  const email = row.client_email?.trim() ?? "";
  if (!row.stripe_customer_id && (!email || String(stripeCustomer.data["email"] ?? "").toLowerCase() !== email.toLowerCase())) return;
  const card = await ownedCard(secretKey, customerId, paymentMethod);
  if (!card) throw new Error("saved_card_unavailable");
  const events = await bookingEvents(bookingId);
  if (!latestEvent(events, "card_confirmed") && !await logEventStrict(row.id, bookingId, "system", "card_confirmed", {
    payment_method_id: card.id, brand: card.brand, last4: card.last4, via: "checkout_session",
  })) throw new Error("card_confirmation_failed");
  const clientEmail = email ? maybeSendCardSavedEmail(secretKey, {
    id: customerId, email, metadata: (stripeCustomer.data["metadata"] as Record<string, string> | undefined) ?? {},
  }, {
    bid: bookingId, email, name: row.client_name ?? "", ts: Math.floor(Date.now() / 1000),
  }, { visitId: row.id, amountCents: row.amount_cents }) : Promise.resolve();
  await Promise.all([notifyOwnerCardReady(row), clientEmail]);
}

function logOwnerEmailFailure(error: unknown) {
  console.error(JSON.stringify({ step: "owner_card_ready_email", error: error instanceof Error ? error.message : "unknown" }));
}

const fmtMoney = (dollars: string): string => {
  const n = parseFloat(dollars);
  if (!Number.isFinite(n)) return dollars ? `$${dollars}` : "";
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
};

// One-time "card saved" email. Guarded by gh_card_email_sent on the Stripe
// customer: a claim is written before sending and cleared on failure, so
// refreshes, repeat status checks and the webhook cannot duplicate it.
async function maybeSendCardSavedEmail(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string>; email?: string; name?: string },
  payload: BookingPayload | null,
  bookingCtx?: { visitId: string | null; amountCents: number | null },
): Promise<void> {
  const RESEND_API_KEY = process.env["RESEND_API_KEY"];
  if (!RESEND_API_KEY) return;
  // Per-booking guard FIRST: the metadata claim lives on the shared
  // customer, so a card email sent for booking A must not suppress the
  // email for booking B of the same client (and vice versa). The journal
  // decides; the metadata claim below only dedupes within one booking
  // when this customer is currently bound to it.
  if (payload?.bid && dbConfigured()) {
    const prior = await dbSelect<{ id: string }>(
      "gh_events",
      `booking_id=eq.${encodeURIComponent(payload.bid)}&event=eq.card_saved_email&limit=1`,
    );
    if (prior.length > 0) return;
    // M4: the journal used to be written only AFTER the send, so two
    // near-simultaneous status checks could both pass the guard and both
    // send. Claim first: insert a claim event, then verify this call owns
    // the earliest live claim before sending. A claim expires after 10
    // minutes, so a crashed sender never blocks the email forever.
    const claims = await dbSelect<{ id: string; created_at: string }>(
      "gh_events",
      `booking_id=eq.${encodeURIComponent(payload.bid)}&event=eq.card_saved_email_claimed&order=created_at.desc&limit=1`,
    );
    const lastClaim = claims[0];
    if (lastClaim && Date.now() - Date.parse(lastClaim.created_at) < 10 * 60 * 1000) return;
    const mine = await dbInsert<{ id: string; created_at: string }>("gh_events", {
      visit_id: bookingCtx?.visitId ?? null,
      booking_id: payload.bid,
      actor: "system",
      event: "card_saved_email_claimed",
      detail: { at: new Date().toISOString() },
    });
    if (mine) {
      const all = await dbSelect<{ id: string; created_at: string }>(
        "gh_events",
        `booking_id=eq.${encodeURIComponent(payload.bid)}&event=eq.card_saved_email_claimed&order=created_at.asc&limit=5`,
      );
      const earliestLive = all.find(
        (c) => Date.now() - Date.parse(c.created_at) < 10 * 60 * 1000,
      );
      if (earliestLive && earliestLive.id !== mine.id) return;
    }
  }
  // When the booking has a DB row, the journal above is the ONLY guard —
  // the metadata claim may have been inherited from another booking of
  // the same client through hydration. The claim below is the legacy
  // path for bookings without a DB record.
  const hasRow = Boolean(bookingCtx && (bookingCtx.visitId || bookingCtx.amountCents != null));
  if (!hasRow && customer.metadata["gh_card_email_sent"]) return;
  const to = (customer.email ?? payload?.email ?? "").trim();
  if (!to) return;
  const claim = String(Date.now());
  await stripePost(secretKey, `/customers/${customer.id}`, {
    "metadata[gh_card_email_sent]": claim,
  });
  customer.metadata["gh_card_email_sent"] = claim;
  const ownRow = payload?.bid ? await latestBookingRow(payload.bid) : null;
  const ownEvents = payload?.bid ? await bookingEvents(payload.bid) : [];
  const frequency = payload?.bid ? await loadBookingFrequency(payload.bid, { events: ownEvents, payload }) : null;
  const firstName = (ownRow?.client_name || payload?.name || customer.name || "").trim().split(/\s+/)[0] || "there";
  const firstCents = bookingCtx?.amountCents ?? parseInt(customer.metadata["gh_first_price_cents"] ?? "", 10);
  const price = Number.isFinite(firstCents) && firstCents > 0
    ? fmtMoney(String(firstCents / 100))
    : fmtMoney(payload?.first ?? "");
  const service = ownRow?.service || payload?.service || "Standard cleaning";
  const date = ownRow?.visit_date || payload?.date || "";
  const siteOrigin = gatehouseSiteOrigin();
  let visitUrl = `${siteOrigin}/visit`;
  if (payload?.bid) {
    const token = encryptBookingPayload(bookingLinkSecret(secretKey), payload);
    visitUrl = `${siteOrigin}/visit?bt=${token}`;
  }
  const created = latestEvent(ownEvents, "visit_created")?.created_at || ownRow?.created_at;
  const deadline = pendingVisitDeadline(date, created);
  const explainer = ownRow?.issue_ever || ownRow?.issue_open ? "Automatic payment stays off for this visit. You choose when to approve the report and pay." : "";
  const requestSummary = `Service: ${service}${price ? `\nFirst visit: ${priceWithFrequency(price, frequency)}` : ""}${date ? `\nRequested date: ${emailDate(date)}` : ""}`;
  const confirmed = ownRow?.status !== "cancelled" && ownEvents.some((e) => e.event === "visit_confirmed");
  const nextStep = ownRow?.report_sent_at ? "Open your visit to see your report and payment status." : confirmed ? "Your cleaning is confirmed." : `No action needed right now. Your visit isn’t confirmed yet. ${pendingVisitUpdate(deadline)}`;
  const hasVisit = hasCleaningRequest(ownRow, payload, customer.metadata);
  const paragraphs = hasVisit ? [nextStep, requestSummary, explainer] : ["You haven’t requested a cleaning yet. Get a price and choose a date when you’re ready."];
  const action = hasVisit ? { url: visitUrl, label: "View my visit" } : { url: `${siteOrigin}/quote`, label: "Get a cleaning price" };
  const text = `Hi ${firstName},\n\nYour card is saved. $0 was charged today.\n\n${paragraphs.filter(Boolean).join("\n\n")}\n\n${action.label}:\n${action.url}\n\nGatehouse Home Cleaning\n`;
  const html = emailDocument({
    firstName, heading: "Card saved — $0 charged today",
    paragraphs,
    action, linkNote: hasVisit,
  });
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
        to: [to],
        reply_to: "hello@gatehousehomecleaning.com",
        subject: hasVisit ? "Card saved — your request is received" : "Your card is saved — $0 charged",
        text,
        html,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { id?: string };
      if (payload?.bid) {
        await logEvent(bookingCtx?.visitId ?? null, payload.bid, "system", "card_saved_email", {
          email_id: data.id ?? null,
        });
      }
      await stripePost(secretKey, `/customers/${customer.id}`, {
        "metadata[gh_card_email_sent]": "1",
        ...(data.id ? { "metadata[gh_card_email_id]": data.id } : {}),
      });
      customer.metadata["gh_card_email_sent"] = "1";
    } else {
      await stripePost(secretKey, `/customers/${customer.id}`, { "metadata[gh_card_email_sent]": "" });
      customer.metadata["gh_card_email_sent"] = "";
    }
  } catch {
    await stripePost(secretKey, `/customers/${customer.id}`, { "metadata[gh_card_email_sent]": "" }).catch(() => undefined);
    customer.metadata["gh_card_email_sent"] = "";
  }
}

// Find the Stripe Customer carrying this booking_id in metadata.
async function findCustomerByBooking(
  secretKey: string,
  bookingId: string,
): Promise<{ id: string; metadata: Record<string, string>; email?: string; name?: string } | null> {
  const query = `metadata['gh_booking_id']:'${bookingId.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query, limit: "1" })}`);
  if (res.ok) {
    const list = (res.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [];
    if (list.length > 0) return { id: list[0].id, metadata: list[0].metadata ?? {}, email: list[0].email, name: list[0].name };
    return null;
  }
  const listRes = await stripeGet(secretKey, `/customers?${new URLSearchParams({ limit: "100" })}`);
  if (!listRes.ok) throw new Error("stripe_unavailable");
  const list = (listRes.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [];
  const found = list.find((c) => c.metadata?.["gh_booking_id"] === bookingId);
  return found ? { id: found.id, metadata: found.metadata ?? {}, email: found.email, name: found.name } : null;
}

async function bookingCardCustomer(key: string, bookingId: string, email: string, pinnedId?: string | null) {
  if (pinnedId) {
    const linked = await resolveCustomerByRowId(
      (id) => stripeGet(key, `/customers/${encodeURIComponent(id)}`), pinnedId, email,
    );
    if (!linked) throw new Error("customer_unavailable");
    return { ...linked, metadata: linked.metadata ?? {} };
  }
  return await findCustomerByBooking(key, bookingId) ?? await findCustomerByEmail(key, email, bookingId);
}

function isBookingCardCustomer(customer: StripeCustomerLite, bookingId: string, pinnedId?: string | null): boolean {
  return pinnedId === customer.id || customer.metadata?.["gh_booking_id"] === bookingId;
}

export default async function handler(req: Req, res: Res) {
  const origin = req.headers["origin"];
  const headers: Record<string, string> = { Vary: "Origin" };
  const o = Array.isArray(origin) ? origin[0] : origin;
  if (o && ALLOWED_ORIGINS.includes(o)) {
    headers["Access-Control-Allow-Origin"] = o;
  }
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);

  if (req.method === "POST") {
    // §3: the client explicitly confirms the saved card FOR THIS booking.
    // A matching email/card in Stripe is never enough on its own — this
    // call is the explicit confirmation, and it logs a per-booking event
    // so every surface can prove the choice instead of assuming it.
    try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const btPost = typeof body["bt"] === "string" ? (body["bt"] as string) : "";
    const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
    if (action !== "confirm_card" || !btPost) {
      res.status(400).json({ ok: false, error: "invalid_action" });
      return;
    }
    const STRIPE_SECRET_KEY = process.env["STRIPE_SECRET_KEY"];
    if (!STRIPE_SECRET_KEY) {
      res.status(500).json({ ok: false, error: "server_error" });
      return;
    }
    const verified = verifyBookingLink(STRIPE_SECRET_KEY, btPost);
    if (!verified.ok || !verified.payload) {
      res.status(403).json({ ok: false, error: "invalid_token" });
      return;
    }
    if (!(await authorizeSmsVisitScope(verified.payload, res))) return;
    // P0-4: a preview token must never confirm a card for the booking.
    if (verified.payload.preview === true) {
      res.status(403).json({ ok: false, error: "preview_read_only" });
      return;
    }
    const bid = verified.payload.bid;
    const rowResult = dbConfigured() ? await dbSelectStrict<BookingRow>("gh_visits", `booking_id=eq.${encodeURIComponent(bid)}&order=visit_no.desc&limit=1`) : { ok: true, rows: [] };
    if (!rowResult.ok) { res.status(503).json({ ok: false, error: "status_unavailable" }); return; }
    const row = rowResult.rows[0] ?? null;
    if (verified.payload.visit && row?.id !== verified.payload.visit) {
      res.status(403).json({ ok: false, error: "invalid_token" });
      return;
    }
    if (row?.status === "cancelled") { res.status(409).json({ ok: false, error: "visit_cancelled" }); return; }
    const events = row ? await bookingEvents(bid) : [];
    let cust;
    try {
      cust = await bookingCardCustomer(STRIPE_SECRET_KEY, bid, verified.payload.email, row?.stripe_customer_id);
    } catch {
      res.status(503).json({ ok: false, error: "status_unavailable" }); return;
    }
    if (!cust) { res.status(409).json({ ok: false, error: "no_card" }); return; }
    if (cust.email && cust.email.toLowerCase() !== verified.payload.email.toLowerCase()) {
      res.status(403).json({ ok: false, error: "identity_mismatch" }); return;
    }
    // 16.11 (item 6): an explicit client choice of a saved card.
    // The selection is bound to this booking by the bt token that
    // authenticated the call; re-verify ownership here — a card that
    // no longer belongs to this Customer (deleted, or another
    // customer's) is refused, never confirmed. reconcileCard below
    // then persists the choice through the same path as any confirmed
    // card, so the charge path uses the selected card unchanged.
    const selectedPmId = typeof body["payment_method_id"] === "string" ? (body["payment_method_id"] as string) : "";
    if (selectedPmId) {
      if (!selectedPmId.startsWith("pm_")) {
        res.status(400).json({ ok: false, error: "invalid_card" });
        return;
      }
      if (!isBookingCardCustomer(cust, bid, row?.stripe_customer_id)) {
        res.status(409).json({ ok: false, error: "card_unavailable" });
        return;
      }
      const owned = await ownedCard(STRIPE_SECRET_KEY, cust.id, selectedPmId, { requireRedisplay: true });
      if (!owned) {
        res.status(409).json({ ok: false, error: "card_unavailable" });
        return;
      }
    }
    const card = await reconcileCard(STRIPE_SECRET_KEY, cust, selectedPmId || confirmedPaymentMethodId(events), { allowWrite: true });
    if (isAmbiguousCard(card)) {
      res.status(409).json({ ok: false, error: "card_confirmation_required" });
      return;
    }
    if (!card) {
      res.status(409).json({ ok: false, error: "no_card" });
      return;
    }
    const already = latestEvent(events, "card_confirmed")?.detail?.["payment_method_id"] === card.id;
    if (!already) {
      const persisted = await logEventStrict(row?.id ?? null, bid, "client", "card_confirmed", {
        payment_method_id: card.id, brand: card.brand, last4: card.last4,
      });
      if (dbConfigured() && !persisted) { res.status(503).json({ ok: false, error: "card_confirmation_failed" }); return; }
    }
    await Promise.all([
      notifyOwnerCardReady(row).catch(logOwnerEmailFailure),
      maybeSendCardSavedEmail(STRIPE_SECRET_KEY, cust, verified.payload, {
        visitId: row?.id ?? null,
        amountCents: row?.amount_cents ?? null,
      }),
    ]);
    res.status(200).json({ ok: true, card_brand: card.brand, card_last4: card.last4 });
    return;
    } catch { res.status(503).json({ ok: false, error: "status_unavailable" }); return; }
  }
  if (req.method !== "GET") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }
  // Item 6: the card-choice response is never cached — a card deleted
  // after the list was read must not linger in a stale response.
  res.setHeader("Cache-Control", "no-store");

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

    const query = req.query ?? {};
    const sessionId = q(query["session_id"]);
    const bt = q(query["bt"]);

    // Verify the booking token FIRST (before the session branch), so that
    // /save-card?bt=<token> without a session_id still gets its booking
    // summary. The token alone never counts as payment verification.
    // Item 6: the booking may also carry the masked saved-card options
    // (booking.cards) for an explicit client choice.
    let booking: (Record<string, string> & { cards?: SavedCardOption[] }) | null = null;
    let bookingId: string | null = null;
    let tokenPayload: BookingPayload | null = null;
    if (bt) {
      const verified = verifyBookingLink(STRIPE_SECRET_KEY, bt);
      if (!verified.ok || !verified.payload) {
        logErr("booking_token", verified.reason);
        res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking: null });
        return;
      }
      const p = verified.payload;
      if (!(await authorizeSmsVisitScope(p, res))) return;
      tokenPayload = p;
      bookingId = p.bid;
      booking = {};
      if (p.first) booking.first = p.first;
      if (p.recurring) booking.recurring = p.recurring;
      if (p.service) booking.service = p.service;
      if (p.date) booking.date = p.date;
      // Revisit state: a client reopening their link must see the truth —
      // card already saved, and/or the owner has confirmed the date — not a
      // fresh "save your card" form. Booking-scoped facts come from
      // gh_visits/gh_events; the shared Stripe customer's metadata is only
      // trusted for THIS booking when it is currently bound to it.
      const revisitKey = process.env["STRIPE_SECRET_KEY"];
      if (revisitKey) {
        try {
          const row = await latestBookingRow(bookingId);
          if (p.visit && row?.id !== p.visit) {
            res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking: null });
            return;
          }
          const events = row ? await bookingEvents(bookingId) : [];
          const frequency = await loadBookingFrequency(bookingId, { events, payload: p });
          if (frequency) booking.frequency = frequency;
          const cancelled = row?.status === "cancelled" || events.some((e) => e.event === "visit_cancelled");
          booking.auto_charge_blocked = row?.issue_ever || row?.issue_open || events.some((e) => e.event === "issue_opened") ? "1" : "";
          if (row) {
            // LB-29 / DA-25: two decimals — String(149/100) is "1.49"
            // but String(150/100) is "1.5", and /save-card renders
            // `$${booking.first}` ("$1.5"). toFixed(2), not fmtMoney
            // (which adds its own "$").
            if (row.amount_cents != null && row.amount_cents > 0) booking.first = (row.amount_cents / 100).toFixed(2);
            if (row.service) booking.service = row.service;
            const work = bookedWork(row.checklist);
            if (work) booking.work = work;
            if (row.visit_date) booking.date = row.visit_date;
            const preference = row.checklist?.arrival_request;
            if (preference && preference.date === row.visit_date) booking.arrival_preference = arrivalLabel(preference.choice);
          }
          const confirmEv = latestEvent(events, "visit_confirmed");
          const cust = await bookingCardCustomer(revisitKey, bookingId, p.email, row?.stripe_customer_id);
          const boundCust = cust && isBookingCardCustomer(cust, bookingId, row?.stripe_customer_id) ? cust : null;
          booking.request_received = hasCleaningRequest(row, p, boundCust?.metadata) ? "1" : "0";
          const declined = row
            ? !row.report_sent_at && row.status !== "paid" && row.status !== "refunded"
              && isVisitDateDeclined(latestEvent(events, "date_proposed"), confirmEv)
            : boundCust?.metadata["gh_state"] === "date_declined";
          if (cancelled) booking.visit_state = "cancelled";
          else if (declined) booking.visit_state = "date_declined";
          else if (row?.status) booking.visit_state = row.status;
          if (cust) {
            if (cust.email && cust.email.toLowerCase() !== p.email.toLowerCase()) throw new Error("identity_mismatch");
            const selectedId = latestEvent(events, "card_confirmed")?.detail?.["payment_method_id"];
            const card = typeof selectedId === "string" && selectedId.startsWith("pm_")
              ? await ownedCard(revisitKey, cust.id, selectedId)
              // G4 L10: this is a GET/revisit read — reconcile from
              // memory only, never write card_ready to Stripe.
              : await reconcileCard(revisitKey, cust, undefined, { allowWrite: false });
            if (isAmbiguousCard(card)) {
              // Several cards, none confirmed for this booking: the
              // owner sees that a choice is waiting, not a guessed card.
              booking.has_card = "1";
              booking.card_state = "card_confirmation_required";
              // 16.11 (item 6): when the booking is bound to one Stripe
              // Customer, offer the masked list for an explicit choice.
              // No list without a confirmed binding — the UI then falls
              // back to "add a card".
              if (boundCust) {
                try {
                  const options = await listCustomerCards(revisitKey, boundCust.id);
                  const cards = options
                    .filter((c) => c.allow_redisplay === "always")
                    .map((c) => ({
                      id: c.id,
                      brand: String(c.card?.brand ?? ""),
                      last4: String(c.card?.last4 ?? ""),
                      ...(typeof c.card?.exp_month === "number" ? { exp_month: c.card.exp_month } : {}),
                      ...(typeof c.card?.exp_year === "number" ? { exp_year: c.card.exp_year } : {}),
                    }))
                    .filter((c) => c.brand !== "" && c.last4 !== "");
                  const visibleLabels = new Set(cards.map(({ brand, last4, exp_month, exp_year }) => {
                    const expiry = exp_month !== undefined && exp_year !== undefined ? `${exp_month}/${exp_year}` : "";
                    return `${brand.toLowerCase()} ${last4} ${expiry}`;
                  }));
                  // Matching labels send the customer through the existing Add a card flow.
                  if (visibleLabels.size === cards.length) booking.cards = cards;
                } catch { /* no list — the UI falls back to "add a card" */ }
              }
            } else if (card) {
              booking.has_card = "1";
              booking.card_state = "card_ready";
              if (card.brand) booking.card_brand = card.brand;
              if (card.last4) booking.card_last4 = card.last4;
              // §3: a card on file is NOT a confirmation for this booking.
              // Only a card_confirmed event (explicit choice, or a
              // verified Checkout save for this booking) counts.
              if (events.some((e) => e.event === "card_confirmed")) booking.card_confirmed = "1";
            }
          }
          const vcEv = latestEvent(events, "visit_created");
          if (vcEv?.detail && typeof vcEv.detail["first_service"] === "string" && vcEv.detail["first_service"]) {
            booking.first_service = vcEv.detail["first_service"] as string;
          }
          if (confirmEv && !cancelled && !declined) {
            booking.booking_confirmed = "1";
            const d = confirmEv.detail ?? {};
            if (typeof d["date"] === "string" && d["date"]) booking.confirmed_date = d["date"];
            if (typeof d["window"] === "string" && d["window"]) booking.confirmed_window = d["window"];
          } else if (!row && !cancelled && !declined && boundCust?.metadata["gh_state"] !== "cancelled" && boundCust?.metadata["gh_booking_confirmed"] === "1") {
            booking.booking_confirmed = "1";
            if (boundCust.metadata["gh_confirmed_date"]) booking.confirmed_date = boundCust.metadata["gh_confirmed_date"];
            if (boundCust.metadata["gh_confirmed_window"]) booking.confirmed_window = boundCust.metadata["gh_confirmed_window"];
          }
          if (!booking.booking_confirmed && !cancelled && !declined) {
            const deadline = pendingVisitDeadline(booking.date, vcEv?.created_at || row?.created_at);
            if (deadline) booking.confirm_by = deadline;
          }
          if (!booking.has_card) {
            // Payment #12: the live Stripe payment-method list is
            // authoritative. A card removed via delete_card leaves
            // stale gh_state=card_ready / gh_payment_method on the
            // shared customer, so an empty live list must report
            // no_card instead of echoing the cached metadata state.
            booking.card_state = "no_card";
          }
        } catch { res.status(503).json({ requestId, ok: false, verified: false, status: "unknown", booking: null }); return; }
      }
    }


    if (!sessionId || !/^cs_(test|live)_/.test(sessionId)) {
      // No (valid) session id — nothing to verify. This is the case the old
      // UI got wrong: ?saved=1 without a session must NOT show "Card saved".
      // The booking summary (from bt) is returned so /save-card can render it.
      res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking });
      return;
    }

    // 1. Retrieve the Checkout Session.
    const sess = await stripeGet(STRIPE_SECRET_KEY, `/checkout/sessions/${encodeURIComponent(sessionId)}`);
    if (!sess.ok) {
      logErr("session_retrieve", `stripe ${sess.status}`);
      res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking });
      return;
    }
    const s = sess.data;

    // 2. Booking binding: the session must belong to this booking.
    if (bookingId) {
      const meta = (s["metadata"] as Record<string, string> | undefined) ?? {};
      const ref = s["client_reference_id"];
      if (ref !== bookingId && meta["gh_booking_id"] !== bookingId) {
        logErr("booking_mismatch", "session does not belong to this booking");
        res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking });
        return;
      }
    }

    // 3. Session must be a completed setup session.
    if (s["mode"] !== "setup" || s["status"] !== "complete") {
      res.status(200).json({
        requestId, ok: true, verified: false,
        status: s["status"] === "open" ? "pending" : "failed",
        booking,
      });
      return;
    }

    // 4. The SetupIntent must have succeeded (card actually saved).
    const siRaw = s["setup_intent"];
    const siId = typeof siRaw === "string" ? siRaw : (siRaw as { id?: string } | undefined)?.id;
    if (!siId) {
      logErr("setup_intent", "missing");
      res.status(200).json({ requestId, ok: true, verified: false, status: "unknown", booking });
      return;
    }
    const si = await stripeGet(STRIPE_SECRET_KEY, `/setup_intents/${encodeURIComponent(siId)}`);
    if (!si.ok) {
      logErr("setup_intent_retrieve", `stripe ${si.status}`);
      res.status(503).json({ requestId, ok: false, verified: false, status: "unknown", booking });
      return;
    }
    const setupStatus = si.data["status"];
    if (setupStatus !== "succeeded") {
      const failed = setupStatus === "requires_payment_method" || setupStatus === "canceled";
      res.status(200).json({ requestId, ok: true, verified: false, status: failed ? "failed" : "pending", booking });
      return;
    }

    // A successful Stripe setup is not a successful booking choice until
    // its own journal is durable. Use the SetupIntent's exact card, not
    // the shared customer's most recently added card from another visit.
    try {
      const custId = typeof s["customer"] === "string" ? s["customer"] as string : "";
      const pmRaw = si.data["payment_method"];
      const pmId = typeof pmRaw === "string" ? pmRaw : (pmRaw as { id?: string } | null)?.id;
      if (!custId || !pmId) throw new Error("saved_card_unavailable");
      const card = await ownedCard(STRIPE_SECRET_KEY, custId, pmId);
      if (!card) throw new Error("saved_card_unavailable");
      if (bookingId) {
        const row = await latestBookingRow(bookingId);
        if (row?.status === "cancelled") {
          res.status(409).json({ requestId, ok: false, verified: false, status: "failed", error: "visit_cancelled", booking }); return;
        }
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${encodeURIComponent(custId)}`);
        if (!custRes.ok) throw new Error("stripe_unavailable");
        const cust = {
          id: custId,
          metadata: (custRes.data["metadata"] as Record<string, string> | undefined) ?? {},
          email: typeof custRes.data["email"] === "string" ? custRes.data["email"] as string : undefined,
          name: typeof custRes.data["name"] === "string" ? custRes.data["name"] as string : undefined,
        };
        const expectedEmail = row?.client_email || tokenPayload?.email;
        if (expectedEmail && cust.email?.toLowerCase() !== expectedEmail.toLowerCase()) throw new Error("identity_mismatch");
        const evs = await bookingEvents(bookingId);
        if (latestEvent(evs, "card_confirmed")?.detail?.["payment_method_id"] !== card.id) {
          const persisted = await logEventStrict(row?.id ?? null, bookingId, "client", "card_confirmed", {
            payment_method_id: card.id, brand: card.brand, last4: card.last4, via: "checkout_session",
          });
          if (dbConfigured() && !persisted) throw new Error("card_confirmation_failed");
        }
        if (booking) {
          // Re-evaluate from the verified Checkout customer and fresh row:
          // the return must preserve the same request/standalone distinction.
          booking.request_received = hasCleaningRequest(row, tokenPayload, cust.metadata) ? "1" : "0";
          booking.has_card = "1";
          booking.card_confirmed = "1";
          booking.card_brand = card.brand;
          booking.card_last4 = card.last4;
        }
        await Promise.all([
          notifyOwnerCardReady(row).catch(logOwnerEmailFailure),
          maybeSendCardSavedEmail(STRIPE_SECRET_KEY, cust, tokenPayload, {
            visitId: row?.id ?? null, amountCents: row?.amount_cents ?? null,
          }),
        ]);
        if (row?.booking_id === bookingId && row.is_test === false && !tokenPayload?.preview &&
            s["livemode"] === true && s["id"] === sessionId && sessionId.startsWith("cs_live_")) {
          await measureVerifiedCard(req.headers["x-gh-measurement"], bookingId);
        }
      }
    } catch (error) {
      logErr("card_confirmation", error);
      res.status(503).json({ requestId, ok: false, verified: false, status: "unknown", booking: null }); return;
    }
    // NOTE: card numbers / CVC never leave Stripe; we only see IDs.
    res.status(200).json({
      requestId,
      ok: true,
      verified: true,
      status: "saved",
      booking,
      customer: typeof s["customer"] === "string" ? s["customer"] : undefined,
    });
  } catch (error: unknown) {
    console.error(JSON.stringify({
      requestId, step: "unexpected",
      error: error instanceof Error ? error.message : String(error),
    }));
    res.status(500).json({ requestId, ok: false, error: "server_error" });
  }
}
