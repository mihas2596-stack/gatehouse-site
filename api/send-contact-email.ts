import { arrivalChoices, arrivalLabel, type ArrivalRequest } from "../src/lib/arrivalPreference.js";
import { unsafeEntryNote } from "./_entry_gate.js";
import { agreedExtraKeys, selectedExtras, extraDescription } from "../src/config/deepAreas.js";
import { lookupPromo, validPromoAmount } from "./_promo.js";
import { addAgreedRooms, readInvitation, promoMatches, quotePreview } from "./_invitation.js";
import { bookingPriority, visitPriorities } from "./_visit_priority.js";
import { RECLEAN_TERMS_VERSIONS } from "../src/config/reclean.js";
import { pendingVisitDeadline, PENDING_VISIT_EMAIL } from "../src/lib/pending-visit.js";
import { gatehouseSiteOrigin, isAllowedOrigin } from "./_origin.js";
import { normalizePhone } from "./_sms.js";
import { QUOTE_SMS, QUOTE_SMS_TEXT, QUO_QUOTE_SMS, QUO_QUOTE_SMS_TEXT } from "../src/lib/smsDisclosure.js";
import { z } from "zod";
import { buildWorkRooms } from "./_work_scope.js";
import { dbConfigured, dbSelect, dbSelectStrict, dbInsert, dbDelete, logEvent, logEventStrict } from "./_db.js";
import { ownerNotificationEmail, ownerPanelUrl, ownerRequestEmailBody } from "./_owner_email.js";
import { emailDate, emailArrivalWindow, emailDocument, paymentEmailCopy, paymentReviewCopy } from "./_email_copy.js";
import { createHmac, timingSafeEqual, randomUUID, createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

type BookingPayload = {
  bid: string;
  email: string;
  name: string;
  ts: number;
  first?: string;
  recurring?: string;
  service?: string;
  date?: string;
};

const TOKEN_TTL_SECONDS = 60 * 24 * 3600;

// ---- Server-side price tables (inlined — api/ cannot import from src/
// due to the Vercel bundler limitation). Must match src/config/calculator.ts.
// Used to verify the browser-sent price instead of trusting it blindly.
type TierKey = "S" | "M" | "L";
const SERVER_PRICES: Record<string, Record<TierKey, number>> = {
  standardOnetime: { S: 149, M: 219, L: 279 },
  deep: { S: 249, M: 329, L: 399 },
  moveinout: { S: 279, M: 369, L: 449 },
  recurring: { S: 129, M: 189, L: 239 },
};
function serverTierFor(bedrooms: number, fullBaths: number): TierKey | null {
  if (!Number.isFinite(bedrooms) || !Number.isFinite(fullBaths)) return null;
  if (bedrooms > 5 || fullBaths > 5) return null;
  if (bedrooms >= 4 || fullBaths >= 4) return "L";
  if (bedrooms === 3 || fullBaths === 3) return "M";
  return "S";
}
// Returns the exact first-visit and recurring totals for the given inputs.
// Mirrors priceBreakdown() in src/config/calculator.ts — the two MUST stay
// in sync (see src/test/calculator.test.ts). The browser-sent price is
// verified against this, never trusted.
type ServerAddonSel = {
  insideOven?: boolean;
  insideFridge?: boolean;
  insideCabinets?: boolean;
  interiorWindows?: number;
  pets?: boolean;
};
const SERVER_ADDON_PRICES: Record<string, number> = {
  insideOven: 35,
  insideFridge: 35,
  insideCabinets: 45,
  interiorWindow: 8,
  pets: 15,
};
const SERVER_ADDONS_INCLUDED: Record<string, string[]> = {
  standard: [],
  deep: ["insideOven", "insideFridge", "insideCabinets"],
  moveinout: ["insideOven", "insideFridge", "insideCabinets"],
};
function serverAddonsTotal(a: ServerAddonSel, serviceKey: string): number {
  const included = SERVER_ADDONS_INCLUDED[serviceKey] ?? [];
  const charge = (key: string, on?: boolean) =>
    on && !included.includes(key) ? SERVER_ADDON_PRICES[key] ?? 0 : 0;
  const windows = Math.min(40, Math.max(0, a.interiorWindows ?? 0));
  return (
    charge("insideOven", a.insideOven) +
    charge("insideFridge", a.insideFridge) +
    charge("insideCabinets", a.insideCabinets) +
    charge("pets", a.pets) +
    windows * (SERVER_ADDON_PRICES["interiorWindow"] ?? 0)
  );
}
// The Founding Clients program was closed to new bookings by the owner on
// 2026-10-23. A `founding` flag sent by a stale open tab is accepted by the
// schema and IGNORED — new bookings always price from the regular tables.
// Existing bookings keep their pinned prices; nothing here touches them.
//
// Owner price-test mode: a booking submitted with a valid signed test
// token (see verifyTestPriceToken) prices at TEST_PRICE_SCALE so the owner
// can run a real-card payment check at 1/10 of the regular price. The
// token is bound to the owner's email and expires; regular bookings are
// never affected.
export const TEST_PRICE_SCALE = 0.01;
// Owner order 2026-10-24: GLOBAL 48-hour test-price window (mirrors
// GLOBAL_TEST_CUT_UNTIL_MS in src/config/calculator.ts). While active,
// every booking prices at TEST_PRICE_SCALE — no token needed. Auto-expires.
// Extended by owner order 2026-10-26 by 24h: now ends 2026-10-27T10:33:00Z.
// Extended again by owner order 2026-10-26 by 48h: now ends 2026-10-29T10:33:00Z.
// Extended again by owner order 2026-10-28 by 72h: now ends 2026-11-01T10:33:00Z.
// Extended again by owner order 2026-10-31: now ends 2026-11-03T10:33:00Z
// (owner payment testing 2026-11-01–02; values unchanged, only the window).
// Extended again 2026-11-03, then by owner order 2026-11-06 for another
// week: ends 2026-11-13T20:59:59Z (23:59 Minsk). Extended again by owner
// order 2026-11-12 by 5 days: ends 2026-11-18T20:59:59Z (23:59 Minsk).
// Extended again by owner order 2026-11-15 to Friday: ends
// 2026-11-20T20:59:59Z (23:59 Minsk).
// Extended again by owner order 2026-11-20 by 5 days: ends
// 2026-11-25T20:59:59Z (23:59 Minsk).
// Existing quotes stay pinned.
const GLOBAL_TEST_CUT_UNTIL_MS = Date.parse("2026-11-25T20:59:59Z");
const globalTestCutActive = (nowMs: number = Date.now()): boolean =>
  nowMs < GLOBAL_TEST_CUT_UNTIL_MS;
const moneyRound = (n: number): number => Math.round(n * 100) / 100;

export function verifyTestPriceToken(
  token: string,
  email: string,
  adminToken: string | undefined,
  nowSec: number,
): boolean {
  if (!token || !adminToken) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "tp1") return false;
  const exp = parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(exp) || exp < nowSec || exp > nowSec + 48 * 3600) return false;
  let tokenEmail = "";
  try {
    tokenEmail = Buffer.from(parts[2] ?? "", "base64url").toString("utf8");
  } catch {
    return false;
  }
  if (!tokenEmail || tokenEmail !== (email ?? "").trim().toLowerCase()) return false;
  const key = createHash("sha256").update(`gatehouse-test-price:${adminToken}`).digest();
  const expected = createHmac("sha256", key).update(`tp1.${parts[1]}.${parts[2]}`).digest("base64url");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(parts[3] ?? "", "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function serverBreakdown(opts: {
  bedroomsRaw: string | undefined;
  bathroomsRaw: string | undefined;
  // Exact full-bath count from the form. bathroomsRaw mixes full + half
  // baths into one decimal ("2 full + 2 half" = "3"), which the legacy
  // parse below misreads as 3 full baths — tiering a larger home than
  // the customer saw (M1). When fullBathsRaw is present it wins.
  fullBathsRaw?: string | undefined;
  serviceKey: string | undefined;
  frequency: string | undefined;
  cleanedRecently: boolean | undefined;
  addons: ServerAddonSel;
  testScale?: boolean;
}): { first_total: number; recurring_total: number; first_service: "deep" | "standard" } | null {
  const bedrooms = parseInt(opts.bedroomsRaw ?? "", 10);
  const exactFull = parseInt(opts.fullBathsRaw ?? "", 10);
  const fullBaths = Number.isFinite(exactFull) && (opts.fullBathsRaw ?? "").trim() !== ""
    ? exactFull
    : parseInt((opts.bathroomsRaw ?? "").split(".")[0], 10);
  const tier = serverTierFor(bedrooms, fullBaths);
  if (!tier) return null;
  const serviceKey = opts.serviceKey ?? "standard";
  let result: { first_total: number; recurring_total: number; first_service: "deep" | "standard" };
  // Deep / move-in-out are one-time services.
  if (serviceKey === "deep" || serviceKey === "moveinout") {
    const base = SERVER_PRICES[serviceKey][tier];
    const total = base + serverAddonsTotal(opts.addons, serviceKey);
    result = { first_total: total, recurring_total: total, first_service: "deep" };
  } else {
    const deepFirst = !(opts.cleanedRecently ?? true);
    const first_service: "deep" | "standard" = deepFirst ? "deep" : "standard";
    const recurringBase = SERVER_PRICES.recurring[tier];
    const recurring_total = recurringBase + serverAddonsTotal(opts.addons, "standard");
    // One-time visits price from the one-time table; recurring plans price
    // the first visit at the recurring rate (or deep when needed).
    const standardBase =
      opts.frequency === "onetime" ? SERVER_PRICES.standardOnetime[tier] : SERVER_PRICES.recurring[tier];
    const base = deepFirst ? SERVER_PRICES.deep[tier] : standardBase;
    result = {
      first_total: base + serverAddonsTotal(opts.addons, first_service),
      recurring_total,
      first_service,
    };
  }
  if (opts.testScale) {
    // Owner order 2026-10-23: during the test window no visit prices
    // above $1.50 (mirrors TEST_PRICE_CAP in src/config/calculator.ts).
    result = {
      ...result,
      first_total: Math.min(1.5, moneyRound(result.first_total * TEST_PRICE_SCALE)),
      recurring_total: Math.min(1.5, moneyRound(result.recurring_total * TEST_PRICE_SCALE)),
    };
  }
  return result;
}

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

// Idempotency: a retried submission carries the same request_id, so derive
// the booking id from it deterministically. A retry after a lost response
// then reproduces the SAME booking (same bid, Resend dedupes the emails by
// request_id too) instead of creating a duplicate booking.
export function bidFromRequestId(requestId: string): string {
  const h = createHash("sha256").update(`gatehouse-bid:${requestId}`).digest("hex");
  const variant = (parseInt(h.slice(16, 17), 16) & 0x3) | 0x8;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant.toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Natural-key dedup (L2): a resubmission from a NEW TAB or browser carries
// a fresh request_id, so the bid-based dedup above cannot see it — the same
// booking would be created twice. The natural key (email + date + service
// + address + window + amount) catches it: an identical booking created
// within the window is the same request, not a second visit. A cancelled
// visit never matches (re-booking after a cancellation is a new booking),
// and an intentional second visit sends force_new_booking to bypass this
// check explicitly. The window is short on purpose: a genuine second visit
// for the same home/date/service is almost always booked later, and after
// the window it creates a new booking normally.
export const NATURAL_DEDUP_WINDOW_MS = 60 * 60 * 1000;

export type VisitDedupRow = {
  checklist?: { arrival_request?: ArrivalRequest; email_only?: boolean; contact_receipt?: string; promo_receipt?: string } | null;
  id: string;
  booking_id: string;
  client_name: string | null;
  client_email: string | null;
  visit_date: string | null;
  service: string | null;
  address: string | null;
  window: string | null;
  amount_cents: number | null;
  status: string | null;
  created_at: string | null;
};

export type NaturalBookingKey = {
  email: string;
  date: string;
  service: string;
  address: string;
  window: string;
  amountCents: number | null;
};

export function isNaturalDuplicate(
  key: NaturalBookingKey,
  row: VisitDedupRow,
  nowMs: number = Date.now(),
): boolean {
  if ((row.status ?? "") === "cancelled") return false;
  if ((row.client_email ?? "").trim().toLowerCase() !== key.email) return false;
  if ((row.visit_date ?? "") !== key.date) return false;
  if ((row.service ?? "") !== key.service) return false;
  if ((row.address ?? "").trim().toLowerCase() !== key.address) return false;
  if ((row.window ?? "").trim() !== key.window) return false;
  if ((row.amount_cents ?? null) !== key.amountCents) return false;
  const created = row.created_at ? Date.parse(row.created_at) : NaN;
  if (!Number.isFinite(created)) return false;
  const age = nowMs - created;
  return age >= 0 && age < NATURAL_DEDUP_WINDOW_MS;
}

// Two prices can describe the same visit if one submission used a public
// promo and the other omitted it. Compare the original server quote in both
// directions, including when a competing insert wins the post-write race.
async function findDuplicateVisit(
  key: NaturalBookingKey, rows: VisitDedupRow[], promoOriginal: number | undefined,
  privateInvitation: boolean, nowMs = Date.now(),
) {
  for (const row of rows) {
    if (isNaturalDuplicate(key, row, nowMs)) return row;
    if (privateInvitation || (row.checklist?.email_only && !row.checklist.promo_receipt) || key.amountCents == null || row.amount_cents == null) continue;
    if (promoOriginal !== undefined) {
      if (!row.checklist?.promo_receipt && isNaturalDuplicate({ ...key, amountCents: promoOriginal }, row, nowMs)) return row;
      continue;
    }
    if (!row.checklist?.promo_receipt || row.amount_cents >= key.amountCents ||
        !isNaturalDuplicate({ ...key, amountCents: row.amount_cents }, row, nowMs)) continue;

    const price = await dbSelectStrict<{ detail: { quoted_cents: number } }>(
      "gh_events", `visit_id=eq.${encodeURIComponent(row.id)}&event=eq.visit_created&select=detail&limit=1`,
    );
    if (!price.ok) throw new Error("Could not verify the original visit price");
    // The winning promo insert may not have journaled its price yet. Keep
    // that request instead of accepting a second, more expensive one.
    const original = price.rows[0]?.detail?.quoted_cents;
    if (!Number.isSafeInteger(original) || original === key.amountCents) return row;
  }
}

function signBooking(
  secret: string,
  payload: Omit<BookingPayload, "bid" | "ts"> & { bid?: string; ts?: number },
): { token: string; bid: string } {
  const full: BookingPayload = {
    ...payload,
    bid: payload.bid ?? randomUUID(),
    ts: payload.ts ?? Math.floor(Date.now() / 1000),
  };
  return { token: encryptBookingPayload(secret, full), bid: full.bid };
}


// Booking-link signing key, separate from STRIPE_SECRET_KEY so that a Stripe
// key rotation does not invalidate outstanding booking links. Set
// BOOKING_LINK_SECRET in Vercel; until then it falls back to the Stripe key
// and old links keep working.
const bookingLinkSecret = (stripeKey: string): string =>
  process.env["BOOKING_LINK_SECRET"] || stripeKey;

// Verify with the dedicated key first, then the legacy Stripe key, so links
// issued before the dedicated key was set keep working through rotation.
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

// Bind recovery to the phone and choice that won the visit INSERT. The
// checklist carries only an opaque, visit-specific MAC, never contact data.
function contactReceipt(secret: string, booking: string, phone: string, granted: boolean, quo: boolean) {
  const version = quo ? QUO_QUOTE_SMS.version : QUOTE_SMS.version;
  const mac = createHmac("sha256", secret).update(JSON.stringify([
    "booking-contact", booking, phone, version, granted,
  ])).digest("hex");
  return quo ? "quo." + mac : mac;
}

// A request can land on two server instances. Reserve its contact write
// using the existing (source, event_id) key, separate from Stripe and Resend.
// Only the reservation goes here. All personal data stays in the visit journal.
async function saveContactOnce(visitId: string, bookingId: string, phone: string, choice: boolean | undefined, quo: boolean) {
  const match = `visit_id=eq.${encodeURIComponent(visitId)}&event=eq.client_contact&limit=1`;
  const existing = await dbSelectStrict("gh_events", match);
  if (!existing.ok || existing.rows.length) return existing.ok;
  const contact = {
    visit_id: visitId, booking_id: bookingId, actor: "client", event: "client_contact",
    detail: {
      phone,
      ...(choice !== undefined ? {
        sms_consent: {
          granted: choice, source: "/quote", mode: quo ? "quo" : "collect_only",
          version: quo ? QUO_QUOTE_SMS.version : QUOTE_SMS.version,
          text: quo ? QUO_QUOTE_SMS_TEXT : QUOTE_SMS_TEXT,
        },
      } : {}),
    },
  };
  if (choice === undefined) return !!await dbInsert("gh_events", contact);

  const key = { source: "quote_contact", event_id: visitId, event_type: randomUUID() };
  const filter = `source=eq.quote_contact&event_id=eq.${encodeURIComponent(visitId)}`;
  if (!await dbInsert("gh_webhook_events", key)) {
    // A prior worker may have completed between our read and claim, or
    // crashed. Reclaim only an abandoned reservation, never an active one.
    const check = await dbSelectStrict("gh_events", match);
    if (!check.ok || check.rows.length) return check.ok;
    const cutoff = encodeURIComponent(new Date(Date.now() - 120_000).toISOString());
    if (!await dbDelete("gh_webhook_events", `${filter}&received_at=lt.${cutoff}`)
      || !await dbInsert("gh_webhook_events", key)) return false;
  }
  let saved = false;
  try {
    // A retry may arrive after a failed acknowledgement. Preserve the first choice.
    const current = await dbSelectStrict("gh_events", match);
    if (!current.ok) return false;
    saved = current.rows.length > 0 || !!await dbInsert("gh_events", contact);
    return saved;
  } finally {
    if (!saved) await dbDelete("gh_webhook_events", `${filter}&event_type=eq.${key.event_type}`);
  }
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


// Inlined from ../src/config/service-area (self-contained: the working
// create-checkout-session function has no cross-directory imports, and the
// bundler chokes on them here).
const SERVICE_ZIPS = new Set([
  "30024", "30518", "30519", "30097", "30096", "30099",
  "30004", "30005", "30009", "30022", "30075", "30076", "30077",
]);

function earliestServiceDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const date = new Date(Date.UTC(get("year"), get("month") - 1, get("day") + 1));
  return date.toISOString().slice(0, 10);
}

function validServiceDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Vercel serverless function — replaces the Lovable Cloud edge function
// "send-contact-email". Sends via Resend's public API directly; no Lovable
// connector gateway, no Supabase.
//
// Env required: RESEND_API_KEY

const RESEND_API = "https://api.resend.com/emails";
const FROM_OWNER = "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>";
const FROM_AUTO = "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>";
const REPLY_TO_AUTO = "hello@gatehousehomecleaning.com";

const ALLOWED_ORIGINS = [
  "https://gatehousehomecleaning.com",
  "https://www.gatehousehomecleaning.com",
  "http://localhost:8080",
];

// Minimal structural types so the function compiles without @vercel/node.
type Req = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

const ContactSchema = z.object({
  // Zod 4: z.guid() keeps the v3 request_id contract — a UUID string
  // (crypto.randomUUID() on the client). z.string().uuid() in v4
  // rejects non-canonical forms the old contract accepted, which
  // broke idempotency for retried submissions (P1-3).
  request_id: z.guid().optional(),
  invite: z.string().min(1).max(1600).optional(),
  promo_code: z.string().max(32).optional(),
  website: z.string().max(300).optional(),
  name: z.string().trim().min(1).max(255),
  phone: z.string().max(50).optional().or(z.literal("")),
  email: z.string().trim().max(255).optional().or(z.literal("")),
  service: z.string().max(255).optional().or(z.literal("")),
  date: z.string().max(50).optional().or(z.literal("")),
  arrival_preference: z.enum(arrivalChoices).optional(),
  time: z.string().max(50).optional().or(z.literal("")),
  message: z.string().max(5000).optional().or(z.literal("")),
  entry_instructions: z.string().max(1000).optional().or(z.literal("")),
  notes: z.string().max(2000).optional().or(z.literal("")),
  consent_record: z.string().max(2000).optional().or(z.literal("")),
  founding: z.boolean().optional(),
  test_token: z.string().max(300).optional(),
  test_price_window: z.boolean().optional(),
  agreed_extras: z.array(z.enum(agreedExtraKeys)).min(1).max(agreedExtraKeys.length).optional(),
  email_entry: z.literal(true).optional(),
  extra_zones: z.string().max(200).optional(),
  scope_review: z.boolean().optional(),
  scope_reasons: z.string().max(300).optional(),
  bedrooms: z.string().max(20).optional().or(z.literal("")),
  bathrooms: z.string().max(20).optional().or(z.literal("")),
  full_baths: z.string().max(20).optional().or(z.literal("")),
  half_baths: z.string().max(20).optional().or(z.literal("")),
  zip: z.string().max(20).optional().or(z.literal("")),
  address: z.string().max(400).optional().or(z.literal("")),
  city: z.string().max(100).optional().or(z.literal("")),
  state: z.string().max(50).optional().or(z.literal("")),
  apt: z.string().max(50).optional().or(z.literal("")),
  entry_method: z.enum(["home", "other_person", "arrange_before", "decide_later"]).optional(),
  entry_detail: z.enum(["door_code", "lockbox", "other"]).optional(),
  entry_notes: z.string().max(500).optional().or(z.literal("")),
  price: z.string().max(20).optional().or(z.literal("")),
  // Exact quote inputs — the server recomputes the price from these and
  // never trusts the browser-sent price for the signed booking token.
  frequency: z.enum(["every2weeks", "onetime"]).optional(),
  service_key: z.enum(["standard", "deep", "moveinout"]).optional(),
  visit_priority: z.enum(visitPriorities).optional(),
  cleaned_recently: z.boolean().optional(),
  addons: z.object({
    insideOven: z.boolean().optional(),
    insideFridge: z.boolean().optional(),
    insideCabinets: z.boolean().optional(),
    interiorWindows: z.number().int().min(0).max(40).optional(),
    pets: z.boolean().optional(),
  }).optional(),
  attribution: z.object({
    utm_source: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
    utm_medium: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
    utm_campaign: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
    utm_content: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
  }).optional(),
  source: z.enum(["quote", "contact"]).default("contact"),
  terms_consent: z.boolean().optional(),
  terms_version: z.enum(RECLEAN_TERMS_VERSIONS).optional(),
  reviewed_price_cents: z.number().int().nonnegative().optional(),
  photo_consent: z.boolean().optional(),
  sms_consent: z.boolean().optional(),
  sms_version: z.string().max(30).optional(),
  // Explicit second-visit request: bypasses natural-key dedup only. Only an intentional second visit
  // sends this — never set by default, never implied by a retry.
  force_new_booking: z.boolean().optional(),
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Booking-specific checks (quote form). Plain-English, field-keyed messages.
const bookingErrors = (d: z.infer<typeof ContactSchema>): Record<string, string> => {
  const errors: Record<string, string> = {};
  if (!d.email || !EMAIL_RE.test(d.email.trim())) errors.email = "Enter a valid email, like name@example.com.";
  let digits = (d.phone || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (d.phone?.trim() && digits.length !== 10) errors.phone = "Enter a 10-digit US phone number.";
  if (!SERVICE_ZIPS.has((d.zip || "").trim())) errors.zip = "Enter a ZIP in our North Atlanta service area.";
  // We serve Georgia only: a non-GA state next to a GA ZIP is inconsistent data.
  if (d.state && d.state.trim() && d.state.trim().toUpperCase() !== "GA")
    errors.state = "We currently serve Georgia only — please enter GA.";
  if (!d.address || d.address.trim().length < 5) errors.address = "Enter your street address.";
  if (!d.date || !validServiceDate(d.date) || d.date < earliestServiceDate()) errors.date = "Choose tomorrow or a later date (Atlanta time).";
  if (d.terms_consent !== true) errors.terms_consent = "Please agree to the Terms of Service and Privacy Policy.";
  if (d.photo_consent !== true) errors.photo_consent = "Please agree to the photo report.";
  return errors;
};

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const firstNameOf = (raw: unknown): string => {
  if (!raw) return "there";
  const s = String(raw).trim();
  if (s.length < 2) return "there";
  if (s.includes("@")) return "there";
  const first = s.split(/\s+/)[0];
  if (first.length < 2) return "there";
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
};

const corsHeaders = (origin: string | string[] | undefined): Record<string, string> => {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
  const o = Array.isArray(origin) ? origin[0] : origin;
  if (o && ALLOWED_ORIGINS.includes(o)) {
    headers["Access-Control-Allow-Origin"] = o;
  }
  return headers;
};

// Existing reply target for custom quotes only.
export function confirmDeadlineLabel(from = new Date()): string {
  const tz = "America/New_York";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
  }).formatToParts(from);
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
  const y = get("year"), m = get("month"), d = get("day");
  for (let i = 1; i <= 7; i++) {
    const probe = new Date(Date.UTC(y, m - 1, d + i, 12));
    const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(probe);
    if (wd === "Sat" || wd === "Sun") continue;
    const label = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, weekday: "long", month: "long", day: "numeric",
    }).format(probe);
    return `${label} at 6:00 PM ET`;
  }
  return "the end of the next business day";
}

// Prominent HTML email button (table-based for mail-client compatibility).
export function emailButton(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0;"><tr><td style="background:#8B5E3C;border-radius:8px;"><a href="${href}" style="display:inline-block;padding:13px 26px;color:#ffffff;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;text-decoration:none;">${label}</a></td></tr></table>`;
}

// Canonical payment explanation (Terms 5.2 model): viewing photos is never
// required for automatic charging; any reported issue permanently blocks it.
export function paymentExplainer(amount: string): string {
  return paymentEmailCopy(amount);
}

async function sendEmail(apiKey: string, payload: Record<string, unknown>, idempotencyKey?: string) {
  const response = await fetch(RESEND_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  let data: { name?: string; message?: string } = {};
  try {
    data = await response.json();
  } catch {
    /* ignore */
  }
  return { ok: response.ok, status: response.status, data };
}

export default async function handler(req: Req, res: Res) {
  const origin = req.headers["origin"];
  if (origin && !isAllowedOrigin(origin, ALLOWED_ORIGINS)) {
    res.status(403).json({ ok: false, error: "origin_not_allowed" });
    return;
  }
  const headers = corsHeaders(origin);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }

  // M3: this endpoint sends email to arbitrary addresses — it was the
  // only public POST without a rate limit, and requests with NO Origin
  // header (any script) sailed through the gate above. Browser form
  // posts always carry an Origin; require it, and cap the send rate.
  if (!origin) {
    res.status(403).json({ ok: false, error: "origin_required" });
    return;
  }
  if (!rateLimit(clientIp(req.headers), 30)) {
    res.status(429).json({ ok: false, error: "rate_limited" });
    return;
  }

  const requestId = Math.random().toString(36).slice(2);
  const json = (status: number, body: Record<string, unknown>) =>
    res.status(status).json({ requestId, ...body });
  const log = (step: string, info?: unknown) =>
    console.log(JSON.stringify({ requestId, step, info }));
  const logErr = (step: string, err: unknown) =>
    console.error(
      JSON.stringify({ requestId, step, error: err instanceof Error ? err.message : String(err) }),
    );

  try {
    const RESEND_API_KEY = process.env["RESEND_API_KEY"];
    if (!RESEND_API_KEY) {
      logErr("config", "RESEND_API_KEY is not configured");
      return json(500, { ok: false, error: "server_error" });
    }

    // Step: parse (Vercel pre-parses JSON bodies when content-type is application/json)
    const body: unknown = req.body ?? null;
    if (!body || typeof body !== "object") {
      logErr("parse", "empty or non-object body");
      return json(400, { ok: false, errors: { form: "The request could not be read. Please try again." } });
    }
    const promoError = (status: number, message: string) =>
      json(status, { ok: false, errors: { promo_code: message } });
    const invalidCode = () => promoError(400, "Check the code or ask Gatehouse for a new one. Codes expire after 72 hours.");
    const promoOffline = () => promoError(503, "We couldn’t check the code. Try again in a moment.");
    const alreadyUsed = () => promoError(409, "This code has already been used. Check your request email or ask Gatehouse for help.");
    const noDiscount = () => promoError(400, "Your current price is already as low or lower. Remove the code to keep this price.");
    if ("action" in body && body.action === "preview_promo") {
      res.setHeader("Cache-Control", "private, no-store");
      const preview = body as Record<string, unknown>;
      if (globalTestCutActive() || !validPromoAmount(preview.price_cents)) return invalidCode();
      const promo = await lookupPromo(preview.promo_code);
      if (promo === "unavailable") return promoOffline();
      if (!promo) return invalidCode();
      const taken = await dbSelectStrict("gh_visits",
        `booking_id=eq.${bidFromRequestId(promo.key)}&visit_no=eq.1&select=id&limit=1`);
      if (!taken.ok) return promoOffline();
      if (taken.rows.length) return alreadyUsed();
      if (promo.amount_cents >= preview.price_cents) return noDiscount();
      return json(200, { ok: true, amount_cents: promo.amount_cents, expires_at: promo.expires_at });
    }
    if ("action" in body && body.action === "preview_invite") {
      const preview = body as Record<string, unknown>;
      const offer = readInvitation(preview.invite);
      const safe = offer && quotePreview(offer, preview.promo_code);
      res.setHeader("Cache-Control", "private, no-store");
      return safe ? json(200, {ok:true, quote:safe}) : json(400, {ok:false,error:"invalid_invitation"});
    }
    log("parse", "ok");

    // Step: validate
    const parsed = ContactSchema.safeParse(body);
    if (!parsed.success) {
      const errors: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.error.flatten().fieldErrors)) {
        errors[k] = (v && v[0]) || "This field is not valid.";
      }
      log("validate", { fields: Object.keys(errors) });
      return json(400, { ok: false, errors });
    }
    const d = parsed.data;
    if (d.entry_notes && unsafeEntryNote(d.entry_notes))
      return json(400, { ok: false, errors: { entry_notes: "Add codes only in Home entry after your visit is confirmed." } });
    const invite = readInvitation(d.invite);
    const standalonePromo = !d.invite && d.promo_code !== undefined;
    if (standalonePromo && (d.source !== "quote" || !d.request_id || !d.terms_version || !d.service_key ||
        !d.frequency || d.test_token || d.force_new_booking || !dbConfigured())) return invalidCode();
    const agreed = selectedExtras(d.agreed_extras);
    // The existing email_only checklist flag routes access through the owner.
    // Text consent stays separate and never gives the crew a contact number.
    const emailEntry = !!invite || !!d.email_entry;
    if (d.agreed_extras || d.email_entry) {
      if (!standalonePromo || d.service_key !== "deep" || d.frequency !== "onetime" ||
          d.extra_zones?.trim() || agreed.length !== (d.agreed_extras?.length ?? 0) ||
          (agreed.includes("all_windows") && d.addons?.interiorWindows)) {
        return promoError(400, "Review your agreed extras and apply your one-time deep cleaning code.");
      }
      if (d.email_entry && d.phone?.trim() && !d.sms_consent) {
        return json(400, { ok: false, errors: { phone: "Remove the mobile number to keep updates by email." } });
      }
    }
    if (d.invite) {
      if (!invite || d.source !== "quote" || !promoMatches(invite, d.promo_code) || d.test_token ||
          d.force_new_booking || d.phone?.trim() || d.sms_consent || d.sms_version || d.extra_zones?.trim() ||
          d.service_key !== "deep" || d.frequency !== "onetime" || d.zip !== invite.zip ||
          d.bedrooms !== String(invite.bedrooms) || d.full_baths !== String(invite.full_baths) ||
          d.half_baths !== String(invite.half_baths) || (d.addons?.interiorWindows ?? 0) !== invite.windows ||
          !!d.addons?.pets !== invite.pets || d.reviewed_price_cents !== (invite.promo_amount_cents ?? invite.amount_cents) ||
          !d.terms_version || !dbConfigured()) {
        return json(400,{ok:false,errors:{invite:"Check the invitation and promo code or ask Gatehouse for a new quote."}});
      }
      if (invite.email !== d.email?.trim().toLowerCase()) return json(400, {ok:false,errors:{email:"Use the email address that received this quote."}});
      d.service = "Deep cleaning";
      d.request_id = invite.id;
      d.price = String(d.reviewed_price_cents / 100);
      d.extra_zones = [invite.basement && "Finished basement", invite.laundry && "Laundry room", invite.garage && "Garage"].filter(Boolean).join(", ");
    }
    const agreedWork = agreed.map(extraDescription).join("; ");
    const ownerScope = [agreedWork || d.extra_zones, d.email_entry && "Confirm entry by email. No phone calls."].filter(Boolean).join(" · ");
    const activeQuoForm = parsed.data.sms_version === QUO_QUOTE_SMS.version &&
      (process.env.QUO_SMS_MODE === "live" ||
        (process.env.QUO_SMS_MODE === "pilot" && process.env.VERCEL_ENV !== "production"));
    if (d.email_entry && d.sms_consent && !activeQuoForm) {
      return json(400, { ok: false, errors: { sms_consent: "Refresh to check text availability or continue by email." } });
    }
    const knownSmsForm = activeQuoForm || parsed.data.sms_version === QUOTE_SMS.version;
    {
      const errors: Record<string, string> =
        parsed.data.source === "quote"
          ? bookingErrors(parsed.data)
          : {
              ...(!parsed.data.email || !EMAIL_RE.test(parsed.data.email) ? { email: "Enter a valid email, like name@example.com." } : {}),
              ...(!parsed.data.message?.trim() ? { message: "Enter your question." } : {}),
            };
      if (parsed.data.sms_consent) {
        if (parsed.data.source !== "quote" || !knownSmsForm) {
          errors.sms_consent = "Please refresh to review the current text options or uncheck the box to continue without texts.";
        } else if (!normalizePhone(parsed.data.phone)) {
          errors.sms_consent = "Enter a valid US mobile number or uncheck the text option.";
        }
      }
      if (Object.keys(errors).length) {
        log("validate", { fields: Object.keys(errors) });
        return json(400, { ok: false, errors });
      }
    }
    if (parsed.data.website) return json(400, { ok: false, error: "invalid_request" });
    log("validate", "ok");

    const {
      name,
      phone,
      email,
      service,
      date,
      time: legacyTime,
      message,
      entry_instructions: _entry_instructions_ignored,
      notes,
      extra_zones,
      scope_review,
      scope_reasons,
      bedrooms,
      bathrooms,
      zip,
      address,
      city,
      state,
      apt,
      entry_method,
      entry_detail,
      entry_notes,
      price,
    } = parsed.data;

    const isQuote = parsed.data.source === "quote";
    let arrival = isQuote && date && parsed.data.arrival_preference
      ? { date, choice: parsed.data.arrival_preference } : undefined;
    const time = arrival ? undefined : legacyTime;
    const requestFrequency = parsed.data.service_key === "deep" || parsed.data.service_key === "moveinout"
      ? "onetime" : parsed.data.frequency ?? "every2weeks";
    const siteOrigin = gatehouseSiteOrigin();

    // Server-issued booking identity (quote bookings only). The HMAC-signed
    // token binds this booking to the card-saving step (/save-card?bt=...)
    // without a database. Signed with STRIPE_SECRET_KEY (inlined below, stateless).
    let createdByThisCall = false;
    let bookingToken: string | null = null;
    let bookingId: string | null = null;
    let visitRowId: string | null = null;
    let visitUrl: string | null = null;
    // Server-verified first-visit price (recomputed, never the browser value).
    let serverFirst: string | undefined;
    let promoOriginal: number | undefined;
    // LB-04: true when the home is larger than the price table — a
    // custom quote, not a priced booking. Declared here (outer scope)
    // because the response below reads it outside the isQuote block.
    let needsCustomQuote = false;
    let testScale = false;
    // Owner order 2026-10-24: a GLOBAL 48-hour test-price window. While
    // active, every booking prices at TEST_PRICE_SCALE with no token
    // needed; the window auto-expires 2026-11-25 20:59:59 UTC. Token sessions
    // (testScale) work the same way on top of it.
    const cutScale = globalTestCutActive();
    let serverRecurring: string | undefined;
    if (isQuote) {
      if ((process.env.VERCEL_ENV === "production" || parsed.data.sms_consent) && !dbConfigured()) {
        return json(503, { ok: false, error: "booking_save_failed" });
      }
      const signingSecret = process.env["STRIPE_SECRET_KEY"];
      if (!signingSecret) {
        logErr("config", "STRIPE_SECRET_KEY is not configured (needed for booking token)");
        return json(500, { ok: false, error: "server_error" });
      }
      // Server-side price verification: recompute the EXACT breakdown from
      // the quote inputs (bedrooms, bathrooms, service, frequency,
      // cleaning history, add-ons). The browser-sent price is never trusted
      // for the signed token: any mismatch is replaced and logged (tamper
      // attempt or stale calculator).
      // Owner price-test token: when present it MUST verify — an invalid
      // or expired token rejects the submission instead of silently
      // repricing the booking at regular prices.
      const testToken = (parsed.data.test_token ?? "").trim();
      if (testToken) {
        testScale = verifyTestPriceToken(
          testToken,
          email ?? "",
          process.env["ADMIN_TOKEN"],
          Math.floor(Date.now() / 1000),
        );
        if (!testScale) {
          return json(400, {
            ok: false,
            errors: {
              test_token:
                "This test-price link is invalid or has expired. Regular prices apply — please reload the quote page.",
            },
          });
        }
      }
      const server = serverBreakdown({
        bedroomsRaw: bedrooms,
        bathroomsRaw: bathrooms,
        fullBathsRaw: parsed.data.full_baths,
        serviceKey: parsed.data.service_key,
        frequency: parsed.data.frequency,
        cleanedRecently: parsed.data.cleaned_recently,
        testScale: testScale || cutScale,
        addons: {
          insideOven: parsed.data.addons?.insideOven,
          insideFridge: parsed.data.addons?.insideFridge,
          insideCabinets: parsed.data.addons?.insideCabinets,
          interiorWindows: parsed.data.addons?.interiorWindows,
          pets: parsed.data.addons?.pets,
        },
      });
      // LB-04: a null server breakdown has two causes and they split
      // here. A count that is present but not a plain number ("abc",
      // "-2", "3.5" bedrooms) is a bad request (400) — the old code
      // fell through with the browser's price in the token and a null
      // amount on the row. An EMPTY count is not an error: stale and
      // old clients omit counts and the rooms fall back to defaults
      // (pinned by the "falls back without counts" test below).
      // Finite counters with no tier are a home larger than the price
      // table: a custom quote, never the browser's price — the token
      // carries no price and the response says so explicitly.
      const badInt = (raw: string | undefined): boolean => {
        const v = (raw ?? "").trim();
        return v !== "" && !/^\d+$/.test(v);
      };
      const badDecimal = (raw: string | undefined): boolean => {
        const v = (raw ?? "").trim();
        return v !== "" && !/^\d+(\.\d+)?$/.test(v);
      };
      if (badInt(bedrooms) || badDecimal(bathrooms) || badInt(parsed.data.full_baths) || badInt(parsed.data.half_baths)) {
        return json(400, {
          ok: false,
          errors: {
            bedrooms: "Enter the number of bedrooms and bathrooms.",
            bathrooms: "Enter the number of bedrooms and bathrooms.",
          },
        });
      }
      if (invite) {
        if (!server || cutScale || testScale) return json(409,{ok:false,error:"invalid_invitation"});
        server.first_total = server.recurring_total = (invite.promo_amount_cents ?? invite.amount_cents) / 100;
      }
      // A code locks the first visit only. Recalculate the regular total here
      // even if the client already previewed a code. Never fall back to full price.
      let promoBid: string | undefined;
      let promoReceipt: string | undefined;
      if (standalonePromo) {
        if (!server || cutScale || testScale || (d.service_key !== "standard" && d.frequency !== "onetime")) return invalidCode();
        const promo = await lookupPromo(d.promo_code);
        if (promo === "unavailable") return promoOffline();
        if (!promo) return invalidCode();
        promoOriginal = Math.round(server.first_total * 100);
        if (promo.amount_cents >= promoOriginal) return noDiscount();
        if (d.reviewed_price_cents !== promo.amount_cents || Number(d.price) !== promo.amount_cents / 100) {
          return promoError(409, "Apply your code again and review your total before saving a card.");
        }
        server.first_total = promo.amount_cents / 100;
        if (requestFrequency === "onetime") server.recurring_total = server.first_total;
        // The existing unique (booking_id, visit_no) constraint arbitrates
        // concurrent redemptions. Only a retry of the winning request may resume.
        promoBid = bidFromRequestId(promo.key);
        promoReceipt = createHash("sha256").update(JSON.stringify([
          d.request_id, d.email?.trim().toLowerCase(), d.phone?.replace(/\D/g, ""), d.name, d.address,
          d.date, d.time, d.zip, d.service_key, requestFrequency, d.bedrooms, d.full_baths, d.bathrooms,
          d.half_baths, d.cleaned_recently, d.addons, promoOriginal, server.recurring_total,
          ...(agreed.length ? [agreed] : []), ...(d.email_entry ? [true] : []),
        ])).digest("hex");
      }
      needsCustomQuote = !server;
      if (!emailEntry && !needsCustomQuote && !parsed.data.phone?.trim()) {
        return json(400, { ok: false, errors: { phone: "Enter a 10-digit US phone number." } });
      }
      if (needsCustomQuote && parsed.data.sms_consent) {
        return json(400, { ok: false, errors: { sms_consent: "Custom quotes are sent by email. Please refresh and try again." } });
      }
      const reviewed = parsed.data.reviewed_price_cents;
      const priceChanged = reviewed !== undefined && (!server || Math.round(server.first_total * 100) !== reviewed);
      const priceConflict = () => json(409, { ok: false, errors: { price: "Your price has changed. Refresh this page and review your total before sending your request." } });
      if (priceChanged && !dbConfigured()) return priceConflict();
      let tokenPrice = standalonePromo ? String(server?.first_total) : (price ?? "").trim() || undefined;
      let tokenRecurring: string | undefined;
      if (server) {
        const browserPriceNum = tokenPrice ? parseFloat(tokenPrice.replace(/[^0-9.]/g, "")) : NaN;
        const displayedTestWindow = parsed.data.test_price_window;
        const staleTestPrice = !cutScale && browserPriceNum === Math.min(1.5, moneyRound(server.first_total * TEST_PRICE_SCALE));
        if (!testScale && browserPriceNum !== server.first_total && (
          (displayedTestWindow !== undefined && displayedTestWindow !== cutScale) || staleTestPrice
        )) {
          return json(409, { ok: false, errors: { price: "Prices have changed. Review the updated total before sending your request." } });
        }
        if (!Number.isFinite(browserPriceNum) || browserPriceNum !== server.first_total) {
          logErr(
            "price_mismatch",
            `browser $${Number.isFinite(browserPriceNum) ? browserPriceNum : "?"} != server $${server.first_total}; replaced`
          );
          tokenPrice = String(server.first_total);
        }
        if (parsed.data.frequency !== "onetime") tokenRecurring = String(server.recurring_total);
        serverFirst = String(server.first_total);
        serverRecurring = tokenRecurring;
      } else if (needsCustomQuote) {
        // LB-04: no price in the token for a custom-quote home — the
        // browser's number is a tier-S guess for a home off the table.
        tokenPrice = undefined;
        tokenRecurring = undefined;
      }
      const forceNewBooking = parsed.data.force_new_booking === true;
      const signed = signBooking(bookingLinkSecret(signingSecret), {
        email: (email ?? "").trim(),
        name: (name ?? "").trim(),
        first: tokenPrice,
        recurring: tokenRecurring,
        service: (service ?? "").trim() || undefined,
        date: (date ?? "").trim() || undefined,
        // A second visit is independent, but retries of that same intent share an ID.
        bid: promoBid ?? (invite ? bidFromRequestId("invite:" + invite.id) : parsed.data.request_id
          ? bidFromRequestId(forceNewBooking ? `second:${parsed.data.request_id}` : parsed.data.request_id)
          : undefined),
      });
      bookingToken = signed.token;
      bookingId = signed.bid;
      // Visit record (database): one row per visit, created with the
      // booking so the cleaner/owner pipeline has its anchor from the
      // start. Fail closed if the visit or its contact cannot be saved.
      if (dbConfigured()) {
        try {
          const actualService = parsed.data.service_key === "moveinout" ? "Move-in / Move-out cleaning" : server?.first_service === "deep" ? "Deep cleaning" : (service ?? "Standard cleaning");
          // Matching booking details is sufficient to suppress a duplicate,
          // but only the original confirmation email grants access to the visit.
          const duplicateBody = async (duplicateRow: VisitDedupRow) => {
            let savedEmailSent: boolean | undefined;
            try {
              const prior = await dbSelect<{ detail?: unknown }>(
                "gh_events",
                `visit_id=eq.${encodeURIComponent(duplicateRow.id)}&event=eq.customer_confirmation&order=created_at.desc&limit=1`,
              );
              const detail = prior[0]?.detail as { sent?: unknown } | null | undefined;
              if (typeof detail?.sent === "boolean") savedEmailSent = detail.sent;
            } catch {
              // A failed read must not fail the duplicate answer — the
              // booking itself is the answer; the email flag stays unknown.
            }
            log("booking_duplicate", { bid: duplicateRow.booking_id });
            return {
              ok: true,
              success: true,
              ...(savedEmailSent !== undefined ? { customerEmailSent: savedEmailSent } : {}),
              duplicate: true,
            };
          };
          // LB-42: an empty full_baths is "missing", not zero — `??`
          // does not fire on "". And a decimal `bathrooms` ("3" = 2
          // full + 2 half) falls back as full + half/2, not as 3 full
          // baths. Same rule as serverBreakdown's fullBathsRaw win.
          const fullBathsRaw = (parsed.data.full_baths ?? "").trim();
          const fullBathsForRooms = fullBathsRaw !== ""
            ? fullBathsRaw
            : String(Math.max(0, Math.floor(parseFloat(bathrooms ?? "") - (parseFloat(parsed.data.half_baths ?? "") || 0) / 2)));
          const rooms = buildWorkRooms({ bedrooms, fullBaths: fullBathsForRooms, halfBaths: parsed.data.half_baths, extraZones: invite ? undefined : extra_zones, deep: server?.first_service === "deep", addons: parsed.data.addons });
          if (invite) addAgreedRooms(rooms, invite);
          else if (agreed.length) addAgreedRooms(rooms, {
            basement: agreed.includes("basement"), laundry: agreed.includes("laundry"),
            garage: agreed.includes("garage"), windows: d.addons?.interiorWindows ?? 0,
            ...(agreed.includes("all_windows") ? { all_windows: true as const } : {}),
          }, agreed.includes("details"));
          // M6/N-upsert: insert-only, never merge. A retried or
          // concurrent submission reproduces the same booking id by
          // design — it must never regress a visit that has already
          // advanced, and must never change its pinned amount.
          // The old read-then-merge-upsert lost the race: two
          // concurrent submissions both read "no row" and the second
          // merge overwrote the first row's amount/status. Now the
          // unique constraint decides: the insert winner owns the
          // row, the loser re-reads it unchanged (409 → select).
          const existingRows = await dbSelect<VisitDedupRow>(
            "gh_visits",
            `booking_id=eq.${encodeURIComponent(bookingId ?? "")}&visit_no=eq.1&limit=1`,
          );
          let visitRow = existingRows[0] ?? null;
          const naturalKey: NaturalBookingKey = {
            email: (email ?? "").trim().toLowerCase(),
            date: (date ?? "").trim(),
            service: actualService,
            address: (address ?? "").trim().toLowerCase(),
            window: (time ?? "").trim(),
            amountCents: serverFirst ? Math.round(parseFloat(serverFirst) * 100) : null,
          };
          const contactPhone = (phone ?? "").replace(/\D/g, "");
          const offeredChoice = !needsCustomQuote && knownSmsForm
            ? parsed.data.sms_consent : undefined;
          const receiptSecret = bookingLinkSecret(signingSecret);
          const receipt = offeredChoice === undefined ? undefined
            : contactReceipt(receiptSecret, bookingId, contactPhone, offeredChoice, activeQuoForm);
          if (!visitRow) {
            if (priceChanged) return priceConflict();
            // Natural-key dedup (L2): the bid above is new (fresh
            // request_id — a new tab or browser), but the booking itself
            // may already exist. An identical booking created within the
            // window is the same request, not a second visit: return it
            // instead of inserting a duplicate row. Skipped for an
            // explicit second visit (force_new_booking).
            if (!forceNewBooking) {
              // The same-date scan is capped at 200 rows: on a busy
              // day more than 50 same-date bookings would push the
              // true duplicate out of the old limit=50 window and let
              // a resubmission through.
              const dupCheck = await dbSelectStrict<VisitDedupRow>(
                "gh_visits",
                `visit_date=eq.${encodeURIComponent((date ?? "").trim())}&order=created_at.desc&limit=200`,
              );
              if (!dupCheck.ok) {
                logErr("dedup_read", "could not check for an existing identical booking");
                return json(503, { ok: false, error: "booking_save_failed" });
              }
              const duplicateRow = await findDuplicateVisit(naturalKey, dupCheck.rows, promoOriginal, !!invite);
              if (duplicateRow && duplicateRow.booking_id) {
                return json(200, await duplicateBody(duplicateRow));
              }
            }
            const inserted = await dbInsert<VisitDedupRow>("gh_visits", {
              booking_id: bookingId,
              // Never populate sms_opt_in_phone here. Its legacy database
              // trigger enrolls the number and creates outbound Twilio jobs.
              visit_no: 1,
              client_name: (name ?? "").trim() || null,
              client_email: (email ?? "").trim() || null,
              service: actualService,
              visit_date: /^\d{4}-\d{2}-\d{2}$/.test((date ?? "").trim()) ? (date as string).trim() : null,
              window: (time ?? "").trim() || null,
              address: (address ?? "").trim() || null,
              entry_method: entry_method ?? null,
              entry_detail: entry_method === "arrange_before" ? entry_detail ?? null : null,
              entry_notes: (entry_notes ?? "").trim() || null,
              // Entry instructions are NOT collected at booking (spec A §4):
              // a value sent by an old cached page is dropped here, never
              // stored in the row, Stripe metadata, or email.
              access_notes: null,
              amount_cents: serverFirst ? Math.round(parseFloat(serverFirst) * 100) : null,
              checklist: { rooms, ...(arrival ? { arrival_request: arrival } : {}), free_cancellation: true, ...(emailEntry ? {email_only:true} : {}),
                ...(promoReceipt ? { promo_receipt: promoReceipt } : {}), ...bookingPriority(parsed.data.visit_priority, rooms), ...(receipt ? { contact_receipt: receipt } : {}) },
              status: "requested",
              is_test: testScale || (process.env.VERCEL_ENV === "preview" &&
                process.env.QUO_SMS_MODE === "pilot" && /^(sk|rk)_test_/.test(signingSecret)),
            });
            if (inserted) {
              visitRow = inserted;
              createdByThisCall = true;
            } else {
              // Lost the insert race (or the row appeared between the
              // select and the insert): re-read the winner unchanged.
              const reread = await dbSelect<VisitDedupRow>(
                "gh_visits",
                `booking_id=eq.${encodeURIComponent(bookingId ?? "")}&visit_no=eq.1&limit=1`,
              );
              visitRow = reread[0] ?? null;
            }
          }
          if (promoReceipt && visitRow && (visitRow.checklist?.promo_receipt !== promoReceipt ||
              visitRow.amount_cents !== naturalKey.amountCents || visitRow.status === "cancelled" ||
              visitRow.client_email?.trim().toLowerCase() !== naturalKey.email)) return alreadyUsed();
          // Reconcile an unprocessed row again on retry. A failed cleanup must
          // never turn the second row into an accepted visit on the next call.
          if (!forceNewBooking && visitRow?.created_at && (createdByThisCall || visitRow.status === "requested")) {
            const recheck = await dbSelectStrict<VisitDedupRow>(
              "gh_visits",
              `visit_date=eq.${encodeURIComponent(visitRow.visit_date ?? date ?? "")}&order=created_at.desc&limit=200`,
            );
            if (!recheck.ok) return json(503, { ok: false, error: "booking_save_failed" });
            const mineCreatedAt = visitRow.created_at;
            const savedKey: NaturalBookingKey = {
              email: (visitRow.client_email ?? "").trim().toLowerCase(),
              date: visitRow.visit_date ?? "", service: visitRow.service ?? "",
              address: (visitRow.address ?? "").trim().toLowerCase(),
              window: visitRow.window ?? "", amountCents: visitRow.amount_cents,
            };
            const candidates = recheck.rows.filter((row) =>
              row.booking_id !== bookingId && ((row.created_at ?? "") < mineCreatedAt
                || (row.created_at === mineCreatedAt && row.booking_id < (bookingId ?? ""))));
            const earlier = await findDuplicateVisit(savedKey, candidates, promoOriginal, !!invite, Date.parse(mineCreatedAt));
            if (earlier) {
              // A previously accepted booking must never be removed on a retry.
              const history = createdByThisCall ? null : await dbSelectStrict<{ id: string }>(
                "gh_events", `visit_id=eq.${encodeURIComponent(visitRow.id)}&limit=1`,
              );
              if (history && !history.ok) return json(503, { ok: false, error: "booking_save_failed" });
              if (!history?.rows.length) {
                const removed = await dbDelete("gh_visits", `id=eq.${encodeURIComponent(visitRow.id)}&status=eq.requested`);
                if (!removed) return json(503, { ok: false, error: "booking_save_failed" });
                const remaining = await dbSelectStrict<{ id: string }>("gh_visits", `id=eq.${encodeURIComponent(visitRow.id)}&limit=1`);
                if (!remaining.ok || remaining.rows.length) return json(503, { ok: false, error: "booking_save_failed" });
                log("booking_duplicate_race", { kept: earlier.booking_id, dropped: bookingId ?? "" });
                return json(200, await duplicateBody(earlier));
              }
            }
          }
          if (!visitRow) return json(503, { ok: false, error: "booking_save_failed" });
          if (visitRow) {
            if (invite && (!visitRow.checklist?.email_only || visitRow.visit_date !== naturalKey.date ||
                (visitRow.window ?? "") !== naturalKey.window || visitRow.amount_cents !== naturalKey.amountCents || visitRow.address?.trim().toLowerCase() !== naturalKey.address ||
                visitRow.client_email?.trim().toLowerCase() !== naturalKey.email || visitRow.status === "cancelled"))
              return json(409,{ok:false,errors:{invite:"This quote was already used. Open your original visit email."}});
            // A retry must describe the winning request, even across deployments.
            if (!createdByThisCall) arrival = visitRow.checklist?.arrival_request;
            visitRowId = visitRow.id;
            // Keep contact with this visit. Older versions only put the phone
            // in the owner email, so neither private portal could read it.
            if (contactPhone) {
              const original = createdByThisCall ? receipt : visitRow.checklist?.contact_receipt;
              // The winning insert pins the disclosure across deployments and retries.
              const originalQuo = typeof original === "string" && original.startsWith("quo.");
              let choice: boolean | undefined;
              if (original) {
                if (contactReceipt(receiptSecret, bookingId, contactPhone, true, originalQuo) === original) choice = true;
                else if (contactReceipt(receiptSecret, bookingId, contactPhone, false, originalQuo) === original) choice = false;
                else return json(409, { ok: false, errors: { phone: "This request already uses a different phone number. Check your original request before trying again." } });
              }
              if (!await saveContactOnce(visitRow.id, bookingId, contactPhone, choice, originalQuo)) {
                return json(503, { ok: false, error: "contact_save_failed" });
              }
            }
            let needsCreatedEvent = createdByThisCall;
            if (!createdByThisCall && parsed.data.terms_version) {
              // Retry a partially saved request without changing the terms of an existing booking.
              const prior = await dbSelectStrict<{ id: number }>("gh_events",
                `visit_id=eq.${encodeURIComponent(visitRow.id)}&event=eq.visit_created&limit=1`);
              if (!prior.ok) return json(503, { ok: false, error: "booking_save_failed" });
              needsCreatedEvent = prior.rows.length === 0;
            }
            if (needsCreatedEvent) {
              // Single pricing record for the booking (§5/§7): the server
              // breakdown's first_service is what every surface must show
              // ("First visit: Deep clean" vs plain Standard), not the
              // form's service label alone.
              const recorded = await logEventStrict(visitRow.id, bookingId, "system", "visit_created", {
                service: service ?? null,
                frequency: requestFrequency,
                first_service: server ? server.first_service : null,
                ...(parsed.data.terms_version ? { terms_version: parsed.data.terms_version } : {}),
                ...(invite ? { email_only:true, quoted_cents:invite.amount_cents, discount_cents:invite.amount_cents - (invite.promo_amount_cents ?? invite.amount_cents) } : {}),
                ...(d.email_entry ? { email_only: true } : {}),
                ...(agreed.length ? { agreed_extras: agreed } : {}),
                ...(promoOriginal ? { quoted_cents: promoOriginal, discount_cents: promoOriginal - (visitRow.amount_cents ?? 0) } : {}),
                first_total: server ? server.first_total : null,
                recurring_total: server ? server.recurring_total : null,
              });
              if (!recorded && parsed.data.terms_version) return json(503, { ok: false, error: "booking_save_failed" });
            }
            // Customer comments live in the journal, separate from access
            // instructions — the old build stuffed the whole composed
            // request message (summary + consent record) into access_notes.
            // Guarded like client_contact: a retry after a lost response
            // must not journal the same note twice.
            const noteText = (notes ?? "").trim();
            if (noteText) {
              const existingNotes = await dbSelect("gh_events", `visit_id=eq.${visitRow.id}&event=eq.client_note&limit=1`);
              if (existingNotes.length === 0) {
                await logEvent(visitRow.id, bookingId, "client", "client_note", { text: noteText.slice(0, 1000) });
              }
            }
            // Scope review is an internal flag with reasons; it is persisted
            // here so owner and customer surfaces read the same state.
            // Same retry guard as client_note.
            if (scope_review) {
              const existingScope = await dbSelect("gh_events", `visit_id=eq.${visitRow.id}&event=eq.scope_review&limit=1`);
              if (existingScope.length === 0) {
                await logEvent(visitRow.id, bookingId, "system", "scope_review", {
                  reasons: (scope_reasons ?? "").slice(0, 300),
                });
              }
            }
          }
        } catch (err) {
          logErr("visit_row", err instanceof Error ? err.message : String(err));
          return json(503, { ok: false, error: "booking_save_failed" });
        }
      }
      visitUrl = `${siteOrigin}/visit?bt=${encodeURIComponent(bookingToken)}`;
      log("booking", { bid: bookingId });
    }

    const entryMethodLabel = (method: string, detail?: string): string => {
      const base = ({
        home: "I'll be home to let the cleaner in",
        other_person: "Someone else will let the cleaner in",
        arrange_before: "I'll arrange entry before the visit",
        decide_later: "I'll decide later — please contact me",
      } as Record<string, string>)[method] ?? method;
      if (method === "arrange_before" && detail) {
        const d = ({ door_code: "Door code / smart lock", lockbox: "Lockbox", other: "Other arrangement" } as Record<string, string>)[detail];
        return d ? `${base} (${d})` : base;
      }
      return base;
    };
    const row = (label: string, value: string) =>
      `<tr><td style="padding: 8px 0; font-weight: bold; color: #555;">${label}:</td><td style="padding: 8px 0;">${value}</td></tr>`;

    // C20: no one-click owner login in routine request emails — a
    // forwarded/leaked inbox message used to carry a 24h panel token.
    // The owner enters the panel with the "Send login link" button in
    // /owner itself (POST /api/owner-auth { action: "send" }).
    const ownerUrl = ownerPanelUrl(visitRowId);
    const htmlContent = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="background:${testScale ? "#FFF4E5" : "#F4F4F4"};border-left:6px solid ${testScale ? "#D4855A" : "#999"};padding:14px 18px;margin-bottom:18px;border-radius:6px;font-size:16px;font-weight:bold;color:${testScale ? "#8B4513" : "#444"};">
          ${isQuote ? (testScale ? "TEST BOOKING — owner price test at reduced test prices" : "CLEANING REQUEST — Verify estimate before confirming") : "GENERAL INQUIRY"}
        </div>
        <h2 style="color: #8B5E3C; border-bottom: 2px solid #D4A853; padding-bottom: 10px;">
          ${isQuote ? "New Cleaning Request" : "New General Inquiry"} from ${escapeHtml(name)}
        </h2>
        <table style="width: 100%; border-collapse: collapse; margin-top: 16px;">
          <tr><td style="padding: 8px 0; font-weight: bold; color: #555;">Name:</td><td style="padding: 8px 0;">${escapeHtml(name)}</td></tr>
          ${phone ? row("Phone", escapeHtml(phone)) : ""}
          ${email ? row("Email", escapeHtml(email)) : ""}
          ${service ? row("Service Type", escapeHtml(service)) : ""}
          ${zip ? row("ZIP", escapeHtml(zip)) : ""}
          ${address ? row("Street address", escapeHtml(address)) : ""}
          ${city ? row("City", escapeHtml(city)) : ""}
          ${entry_method ? row("Entry", escapeHtml(entryMethodLabel(entry_method, entry_detail))) : ""}
          ${bedrooms ? row("Bedrooms", escapeHtml(bedrooms)) : ""}
          ${bathrooms ? row("Bathrooms", escapeHtml(bathrooms)) : ""}
          ${parsed.data.half_baths ? row("Half bathrooms", escapeHtml(parsed.data.half_baths)) : ""}
          ${serverFirst ? row("Server-verified estimate", `$${escapeHtml(serverFirst)}`) : price ? row("Client-side estimate — verify", `$${escapeHtml(price)}`) : ""}
          ${serverFirst && price && parseFloat(String(price).replace(/[^0-9.]/g, "")) !== parseFloat(serverFirst) ? row("Browser showed (replaced)", `$${escapeHtml(price)} — the browser tab priced differently; the server price above is the one that counts`) : ""}
          ${date ? row("Preferred Date", escapeHtml(date)) : ""}
          ${time ? row("Preferred Time", escapeHtml(time)) : ""}
          ${message ? row("Notes from client", escapeHtml(message).replace(/\n/g, "<br>")) : ""}
${isQuote ? row("Test price mode (reduced)", testScale || cutScale ? "YES" : "NO") : ""}
${isQuote && ownerScope ? row("Extra areas to clean", escapeHtml(ownerScope)) : ""}
${isQuote && scope_review ? row("Scope review", `YES — ${escapeHtml(scope_reasons || "check scope")}. Agree the scope (and any price change) with the client BEFORE confirming the visit.`) : ""}
          ${Object.entries(parsed.data.attribution || {}).map(([key, value]) => value ? row(key, escapeHtml(value)) : "").join("")}
        </table>
        ${visitRowId ? emailButton(ownerUrl, "Open request") : ""}
        <p style="margin-top: 24px; font-size: 12px; color: #999;">Sent from Gatehouse Home Cleaning website contact form${bookingId ? ` · Booking ID: ${bookingId}` : ""}</p>
      </div>
    `;

    // Owner notification: EVERY new request gets one — including online
    // quote bookings. The old gate skipped quotes with a visit row on
    // the assumption that the "card ready" email would follow, but a
    // quote whose client never saves a card then notified the owner
    // never: the request sat in /owner as "Needs attention" while the
    // client waited for a confirmation nobody processed (extension bug
    // #4, "Test Client" 2026-11-20). The card-ready email
    // (notifyOwnerCardReady) still follows separately once a card is on
    // file — it is a different message ("ready to schedule"), not a
    // duplicate of this one.
    //
    // Idempotency by booking: a retry after a lost response must not
    // send a second owner email. The journal decides — Resend's
    // Idempotency-Key (owner/<request_id>) only dedupes identical
    // request_ids; a new tab gets a fresh one.
    //
    // Failure: a booking with a saved visit row survives a failed
    // notification — the failure is journaled (owner_notification_failed,
    // visible in /owner Activity with a resend action) and the submission
    // still succeeds. Failing the whole submission would tell the client
    // their request failed when it did not. Without a visit row (general
    // inquiry) the email IS the record, so a failed send still fails the
    // submission.
    const quoteNotice = isQuote ? ownerRequestEmailBody({
      visitId: visitRowId, name, email, phone, service, date: arrival?.date ?? date, preference: arrival && arrivalLabel(arrival.choice), window: time,
      address: [address, city && !address?.toLowerCase().includes(city.toLowerCase()) ? city : null,
        zip && !address?.includes(zip) ? zip : null].filter(Boolean).join(", "),
      amountCents: serverFirst && Number.isFinite(Number(serverFirst)) ? Math.round(Number(serverFirst) * 100) : null,
      bookingId, isTest: testScale, reducedPrice: testScale || cutScale, scopeReview: scope_review, scopeReasons: scope_reasons,
      needsCustomQuote, extraZones: ownerScope || undefined, attribution: parsed.data.attribution,
    }) : null;
    let ownerEmailSent = false;
    {
      let alreadyNotified = false;
      if (visitRowId) {
        const prior = await dbSelect<{ id: string }>(
          "gh_events",
          `visit_id=eq.${encodeURIComponent(visitRowId)}&event=eq.owner_notification&limit=1`,
        );
        alreadyNotified = prior.length > 0;
      }
      if (alreadyNotified) {
        ownerEmailSent = true;
        log("owner_notification", "already_sent");
      } else {
        try {
          const sent = await sendEmail(RESEND_API_KEY, {
            from: FROM_OWNER,
            to: [ownerNotificationEmail()],
            reply_to: email || undefined,
            subject: quoteNotice?.subject ?? `New general inquiry — ${name}${zip ? `, ${zip}` : ""}`,
            html: quoteNotice?.html ?? htmlContent,
            text: quoteNotice?.text ?? htmlContent.replace(/<\/tr>/g, "\n").replace(/<\/td>/g, " ").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'),
          }, parsed.data.request_id ? `owner/${parsed.data.force_new_booking ? "second/" : ""}${parsed.data.request_id}` : undefined);
          if (!sent.ok) {
            logErr("owner_notification", `provider ${sent.status}: ${sent.data?.name ?? ""} ${sent.data?.message ?? ""}`);
            if (visitRowId) {
              await logEvent(visitRowId, bookingId, "system", "owner_notification_failed", {
                status: sent.status,
                error: sent.data?.message ?? sent.data?.name ?? "provider_error",
              });
            } else {
              return json(500, { ok: false, error: "server_error" });
            }
          } else {
            ownerEmailSent = true;
            log("owner_notification", "sent");
            if (visitRowId) {
              await logEvent(visitRowId, bookingId, "system", "owner_notification", {
                email_id: (sent.data as unknown as { id?: string })?.id ?? null,
              });
            }
          }
        } catch (err) {
          logErr("owner_notification", err);
          if (visitRowId) {
            await logEvent(visitRowId, bookingId, "system", "owner_notification_failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          } else {
            return json(500, { ok: false, error: "server_error" });
          }
        }
      }
    }

    // Step: client autoresponse (errors surface intentionally)
    const emailValid = !!email && EMAIL_RE.test(email);
    let customerEmailSent = false;
    let customerDeliveryKnown = true;
    // A lost booking response can be retried after the provider's dedup
    // window. Keep a delivered confirmation successful and do not send
    // it again. Failed sends remain eligible for recovery. An unreadable
    // journal is not proof that a send failed: keep the visit, skip mail.
    if (emailValid && visitRowId) {
      const confirmations = await dbSelectStrict<{ detail?: { sent?: unknown } }>(
        "gh_events",
        `visit_id=eq.${encodeURIComponent(visitRowId)}&event=eq.customer_confirmation&order=created_at.desc&limit=100`,
      );
      customerDeliveryKnown = confirmations.ok;
      customerEmailSent = confirmations.rows.some((event) => event.detail?.sent === true);
    }
    if (emailValid && customerDeliveryKnown && !customerEmailSent) {
      try {
        const firstName = firstNameOf(name);

        // Only old calculator pages submit a cleaning-history flag.
        const cleanedRecently = parsed.data.cleaned_recently !== false;

        // Home details and service label for the customer.
        const firstVisitDeep = (parsed.data.service_key === "standard" || service === "Standard") && !cleanedRecently;
        const serviceLabel = firstVisitDeep ? "First visit: Deep clean" : (service || "Standard");
        const deepPara = firstVisitDeep
          ? `\nBecause the home hasn't been professionally cleaned in the last 3 months, the first visit is a deep clean. Regular visits after that cost less.\n`
          : "";
        const fmtUsd = (v: string): string => {
          const n = parseFloat(v);
          return Number.isFinite(n) ? `$${n.toFixed(2)}` : `$${v}`;
        };
        const priceDisplay = serverFirst ? fmtUsd(serverFirst) : price ? fmtUsd(price) : "—";
        const testNote = testScale ? "\nTest booking with reduced prices.\n" : "";
        // Equal first and recurring prices collapse into one line — "$189 for
        // the first visit, then $189 per visit" reads like a typo.
        const sameVisitPrice = !!serverRecurring && !!serverFirst && serverFirst === serverRecurring && !firstVisitDeep;
        const recurringDisplay = serverRecurring && !sameVisitPrice ? `, then ${fmtUsd(serverRecurring)} per visit` : "";

        // Does this customer already have a card on file with Stripe? A
        // returning customer must not be told to "save your card to
        // continue" — their request email is the card-saved confirmation
        // for THIS booking instead.
        let cardOnFile = false;
        if (isQuote && !needsCustomQuote) {
          try {
            const sk = process.env["STRIPE_SECRET_KEY"];
            if (sk) {
              const q = new URLSearchParams({ query: `metadata['gh_booking_id']:'${bookingId}'`, limit: "1" });
              const sr = await fetch(`https://api.stripe.com/v1/customers/search?${q}`, {
                headers: { Authorization: `Bearer ${sk}` },
                signal: AbortSignal.timeout(10000),
              });
              if (sr.ok) {
                const sd = (await sr.json()) as { data?: { id: string; email?: string; metadata?: Record<string, string> }[] };
                // C13: the search can return a near-matching email —
                // only use the record whose email matches exactly.
                // (Display hint only: which save-card email variant to send.)
                const cid = sd.data?.find((c) => c.metadata?.gh_booking_id === bookingId && typeof c.email === "string"
                  && c.email.trim().toLowerCase() === (email ?? "").trim().toLowerCase())?.id;
                if (cid) {
                  const pr = await fetch(`https://api.stripe.com/v1/customers/${cid}/payment_methods?type=card&limit=1`, {
                    headers: { Authorization: `Bearer ${sk}` },
                    signal: AbortSignal.timeout(10000),
                  });
                  if (pr.ok) {
                    const pd = (await pr.json()) as { data?: unknown[] };
                    cardOnFile = (pd.data?.length ?? 0) > 0;
                  }
                }
              }
            }
          } catch { /* lookup is best-effort; the save-card email variant stays the default */ }
        }
        const received = new Date();
        const deadline = needsCustomQuote ? confirmDeadlineLabel(received) : pendingVisitDeadline(date, received, received);
        const scopeNote = scope_review && !needsCustomQuote
          ? "We may ask about the work first. Your price won’t change without your approval."
          : "";
        const hasPrice = !needsCustomQuote && Boolean(serverFirst || price);
        const requestLines = [
          date && `Requested date: ${emailDate(date)}`,
          arrival && `Arrival preference: ${arrivalLabel(arrival.choice)} (not confirmed)`,
          !arrival && time && `Arrival preference: ${emailArrivalWindow(time)}`,
          `Service: ${serviceLabel} · Frequency: ${requestFrequency === "onetime" ? "One-time" : "Every other week"}`,
          promoOriginal && `Promo applied. Original first visit: ${fmtUsd(String(promoOriginal / 100))}. Your first visit: ${priceDisplay}.`,
          invite?.promo_amount_cents && `Original quote: ${fmtUsd(String(invite.amount_cents / 100))}. Promo discount: ${fmtUsd(String((invite.amount_cents - invite.promo_amount_cents) / 100))}.`,
          agreedWork && `Agreed extras: ${agreedWork}.`,
          agreedWork && d.addons?.pets && "Extra pet-hair cleanup included.",
          agreedWork && d.addons?.interiorWindows && `Interior windows: ${d.addons.interiorWindows}.`,
          emailEntry ? `Total for this one-time cleaning: ${priceDisplay}. We’ll arrange entry by email.` :
          hasPrice && `Quoted price: ${priceDisplay}${sameVisitPrice ? " per visit" : " for the first visit"}${recurringDisplay}.`,
          !needsCustomQuote && !hasPrice && "We’ll confirm your price before booking.",
        ].filter(Boolean).join("\n");
        const action = !needsCustomQuote && visitUrl ? { url: visitUrl, label: cardOnFile ? "Choose a card" : "Save a card" } : undefined;
        const heading = needsCustomQuote ? "Custom quote requested" : "Cleaning request received";
        const nextStep = needsCustomQuote
          ? `We’ll email you about pricing by ${deadline}, before you choose a card. No action needed now.`
          : action ? "Your visit is not confirmed yet. $0 due today."
          : "Your visit is not confirmed yet. Reply to this email for help with your card.";
        const paragraphs = [
          nextStep,
          requestLines,
          !needsCustomQuote && (deadline ? `If your card is ready, we’ll email you an update by ${deadline}.` : PENDING_VISIT_EMAIL),
          scopeNote,
          testNote.trim(),
          deepPara.trim(),
          !needsCustomQuote && paymentReviewCopy,
        ].filter((line): line is string => Boolean(line));
        const textBody = !isQuote
          ? `Hi ${firstName},\n\nThanks for your question. We’ll reply within one business day. This is a general inquiry, not a booking request.\n\nGatehouse Home Cleaning`
          : `Hi ${firstName},\n\n${heading}\n\n${nextStep}\n\n${action ? `${action.label}: ${action.url}\n\n` : ""}${paragraphs.slice(1).join("\n\n")}\n\nGatehouse Home Cleaning`;
        const htmlBody = isQuote ? emailDocument({ firstName, heading, paragraphs, action, actionAfter: 1 }) : undefined;

        const auto = await sendEmail(RESEND_API_KEY, {
          from: FROM_AUTO,
          to: [email],
          reply_to: REPLY_TO_AUTO,
          subject: !isQuote ? "Got your question — we’ll reply within one business day" : needsCustomQuote ? "Your custom cleaning quote request" : cardOnFile ? "Request received — confirm your card" : "Request received — save your card to continue",
          text: textBody,
          ...(htmlBody ? { html: htmlBody } : {}),
        }, parsed.data.request_id ? `customer/${parsed.data.force_new_booking ? "second/" : ""}${parsed.data.request_id}` : undefined);
        // §3: the request email no longer claims "Card saved" — the
        // card_saved_email event is journaled only by the explicit
        // confirm_card action or a verified Checkout save.
        if (auto.ok) {
          customerEmailSent = true;
          log("customer_confirmation", "sent");
        } else {
          logErr("customer_confirmation", `provider ${auto.status}: ${auto.data.name ?? ""} ${auto.data.message ?? ""}`);
        }
        // P1-4: journal the delivery outcome so a later natural-key
        // duplicate returns the SAVED result instead of assuming the
        // first send succeeded. Best-effort — a journal failure must
        // never fail the submission (the response already carries the
        // outcome of this attempt).
        if (visitRowId) {
          await logEvent(visitRowId, bookingId, "system", "customer_confirmation", { sent: auto.ok });
        }
      } catch (err) {
        logErr("customer_confirmation", err);
      }
    } else {
      log("customer_confirmation", !emailValid ? "skipped_no_email" : customerEmailSent ? "already_sent" : "delivery_history_unavailable");
    }

    // N23: the response carries the server-verified totals, so the
    // client never learns a replaced price only from the email or the
    // save-card step. The browser price is still never trusted for the
    // signed token — only the values are now visible to the caller.
    return json(200, {
      ok: true,
      success: true,
      customerEmailSent,
      ownerEmailSent,
      ...(arrival ? { arrival_preference: arrival.choice } : {}),
      ...(isQuote ? { created: createdByThisCall } : {}),
      ...(isQuote && (testScale || cutScale || /^(sk|rk)_test_/.test(process.env["STRIPE_SECRET_KEY"] ?? ""))
        ? { test_traffic: true } : {}),
      ...(serverFirst ? { server_first: serverFirst } : {}),
      ...(serverRecurring ? { server_recurring: serverRecurring } : {}),
      ...(needsCustomQuote ? { needs_custom_quote: true } : {}),
      ...(bookingId ? { booking_id: bookingId } : {}),
      ...(bookingToken ? { bt: bookingToken } : {}),
    });
  } catch (error: unknown) {
    logErr("unexpected", error);
    return json(500, { ok: false, error: "server_error" });
  }
}
