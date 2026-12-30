import { arrivalLabel } from "../src/lib/arrivalPreference.js";
import { unsafeEntryNote, writeEntry, readEntry } from "./_entry_gate.js";
import { loadQuoNotices } from "./_quo_owner.js";
import { RECLEAN_TERMS_VERSIONS } from "../src/config/reclean.js";
import { parseArrivalWindow, arrivalWindowDetail } from "../src/lib/arrivalWindow.js";
import { photoDownloadTtl, photoPublicationSentAt } from "./_photo_policy.js";
import { loadPhotoPublications } from "./_photo_retention.js";
import { canReplayDelivery, retryReportEmail, sendReportEmail } from "./_report_delivery.js";
import { sendPreparedClientEmail } from "./_email_delivery.js";
import { loadBookingFrequency } from "./_booking_frequency.js";
import { priceWithFrequency, type BookingFrequency } from "../src/lib/bookingFrequency.js";
import { allRoomsSkipped, teamReviewRooms, teamApprovalOnly, cleaningStarted, reportSubmitted, customerRooms, roomNeeds, roomPhotosBlocked, skipNeedsOwner, type Checklist } from "./_room_report.js";
// POST /api/booking-action
//
// Operator actions for a booking: approve | dispute | resolve | charge | status | confirm | send_report.
// "send_report" stores the photo-report URLs in customer metadata, starts
// the 24h Terms clock (gh_report_sent_at) and emails the client the
// /report portal link (client actions live in api/report.ts).
// "confirm" is the owner confirming the booking DATE with the client before
// the visit (orthogonal flag gh_booking_confirmed — it never touches the
// gh_state machine the charge path depends on) and emails the client.
// Auth: ADMIN_TOKEN env var (Bearer token). Kolya sets it in Vercel; it is
// never exposed to the browser.
//
// State lives in Stripe Customer metadata (no database):
//   gh_state: requested → awaiting_card → card_ready → approved
//             → payment_pending → paid | payment_failed
//             issue_open blocks any charge until resolved.
//   gh_booking_id, gh_payment_method, gh_issue_open, gh_report_version
//
// Safety rules (enforced server-side):
//  - charge requires state == approved AND gh_issue_open != "1"
//  - charge requires a saved payment method (gh_payment_method)
//  - every charge uses Idempotency-Key = charge_<bid>_v<report_version>
//    → double clicks, retries and webhook races cannot create a second payment
//  - amount comes from the request but is capped server-side sanity check
//  - 24h auto-charge is NOT implemented here (owner enables it explicitly)

import { reportReplyAddress } from "./_report_reply.js";
import { z } from "zod";
import { createHmac, timingSafeEqual, randomUUID, createCipheriv, createHash, randomBytes } from "crypto";
import {
  dbConfigured, dbRpc, dbSelect, dbSelectStrict, loadCancellationJournal, scheduleSnapshotMatch, dbInsert, dbDelete, dbDeleteCount, dbUpdate, dbUpdateCount, dbUpsert, logEvent, logEventStrict,
  newCleanerToken, hashToken, tokenHashEquals, storageSignDownload,
  storageSignUpload, storageObjectInfo, storageRemove, ALLOWED_PHOTO_TYPES, MAX_PHOTO_BYTES,
} from "./_db.js";
import { partnerRoomNames } from "../src/lib/teamRooms.js";
import { partnerLinkUrl } from "./_team.js";
import { isOwnerAuth } from "./_owner_auth.js";
import { gatehouseSiteOrigin, isAllowedOrigin } from "./_origin.js";
import { buildWorkRooms } from "./_work_scope.js";
import { loadClientPhone, normalizeClientPhone } from "./_client_contact.js";
import { emailDate, emailArrivalWindow, emailDocument, emailReviewDeadline, reportEmail, receiptEmail } from "./_email_copy.js";
import { ownerNotificationEmail, ownerRequestEmailBody } from "./_owner_email.js";
import { paymentBasis, issueStateFrom, clientApprovedEvent, latestIssueDecision } from "./_payment_basis.js";
import { activeVisitConfirmation, atlantaArrivalMs, confirmedDateOf, effectiveVisitDate, isFutureVisitDate, todayInNewYork, visitDateStartNYMs } from "./_visit_date.js";
import { reconcileIntent, confirmIntent, getIntent, searchIntents, verifyIntentForObligation, type FoundIntent } from "./_payment_intent.js";
import { chargeVisit } from "./_payment_obligation.js";
import { listCustomerCards } from "./card-status.js";
import { pickCustomerByEmail, pickCard, confirmedPaymentMethodId, resolveCustomerByRowId } from "./_stripe_customer.js";
import { deleteAccess, revokeAccessForCleanerChange, saveAccess, saveAccessNote } from "./_visit_access.js";
import {
  cleanerLinkExpiry, cleanerLinkSecretCandidates, cleanerLinkPrimarySecret,
  cleanerLinkUrl, mintCleanerLinkV2, newIssuanceId,
} from "./_cleaner_link.js";
// Reuse the client's cancellation policy when the owner records their request.
import { freeCancellation, CANCELLATION_POLICY_SUMMARY } from "../src/config/cancellation.js";
import { CLIENT_CALL } from "../src/config/entry.js";
import { cancellationForVisit } from "./visit.js";

type BookingPayload = {
  bid: string;
  email: string;
  name: string;
  ts: number;
  first?: string;
  recurring?: string;
  service?: string;
  date?: string;
  // P0-4: a preview token (minted by preview_link only). The client
  // routes refuse every visit change for preview tokens server-side,
  // so an owner preview can never approve, dispute, cancel or save a
  // card by accident. Live tokens never carry this flag.
  preview?: boolean;
};

const TOKEN_TTL_SECONDS = 60 * 24 * 3600;

const b64urlEncode = (s: string): string =>
  Buffer.from(s, "utf8").toString("base64url");
const b64urlDecode = (s: string): string =>
  Buffer.from(s, "base64url").toString("utf8");

// v2 booking-link minting (same scheme as send-contact-email /
// create-checkout-session): send_report emails the client a fresh /report
// link, so this file needs the encrypt side too.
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

const bookingLinkSecret = (stripeKey: string): string =>
  process.env["BOOKING_LINK_SECRET"] || stripeKey;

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
  body: unknown;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

const ActionSchema = z.object({
  action: z.enum(["stop_customer_texts", "review_sms_notice", "mark_same_cleaner_reviewed", "invite_next_visit", "owner_cancel", "set_test_booking", "resend_status_email", "set_client_phone", "approve", "dispute", "resolve", "charge", "status", "confirm", "assign_confirm", "approve_request", "resend_confirmation", "resend_owner_notification", "send_report", "decline_date", "set_cleaner", "set_access_notes", "set_access_secret", "charge_fee", "delete_card", "cleaner_link", "get_cleaner_link", "revoke_cleaner_link", "client_link", "return_report", "resolve_cleaner_concern", "preview_link", "owner_photo_sign", "owner_photo_register", "owner_photo_delete", "roster_add", "roster_update", "roster_import", "issue_request_payment", "issue_arrange_reclean", "issue_waive_charge", "issue_renotify", "delete_visit"]),
  // Roster actions carry no booking; the handler enforces booking_id
  // for every other action after the roster branch.
  booking_id: z.string().min(1).max(100).optional(),
  visit_id: z.string().uuid().optional(),
  sms_notice_key: z.string().min(1).max(100).optional(),
  cancellation_requested_by: z.enum(["gatehouse", "client"]).optional(),
  entry_unconfirmed: z.boolean().optional(),
  expected_fee_cents: z.number().int().nonnegative().optional(),
  // charge only:
  amount_cents: z.number().int().positive().max(200000).optional(), // sanity cap $2000
  report_version: z.number().int().positive().max(1000).optional(),
  reason: z.string().max(500).optional(),
  // confirm / decline_date:
  confirmed_date: z.string().max(20).optional(),
  confirmed_window: z.string().max(80).optional(),
  // confirm: explicit repair of a visit whose report was submitted
  // without confirmation (the "Needs review" case).
  repair: z.boolean().optional(),
  alt_dates: z.array(z.string().min(1).max(20)).max(3).optional(),
  // resolve: agreed re-clean date (YYYY-MM-DD)
  reclean_date: z.string().max(20).optional(),
  // issue_request_payment / issue_arrange_reclean / issue_waive_charge:
  // the owner's decision text, shown to the client as "Our response".
  resolution: z.string().max(1000).optional(),
  // return_report: owner's note back to the cleaner.
  note: z.string().max(1000).optional(),
  concern_id: z.string().max(80).optional(),
  correction_room: z.string().max(60).optional(),
  // set_cleaner: name as the client should see it; photo only with the
  // cleaner's permission — the operator supplies it, we store the URL.
  cleaner_name: z.string().max(80).optional(),
  // set_cleaner: optional per-visit contact for the assigned cleaner.
  // Stored on the visit row only (never mirrored to Stripe metadata).
  cleaner_phone: z.string().max(40).optional(),
  client_phone: z.string().max(50).optional(),
  // set_access_notes: owner's correction of the visit's entry instructions.
  access_notes: z.string().max(1000).optional(),
  // set_access_secret: the entry code the owner received from the
  // client (by phone/text) for a re-clean. Encrypted at rest, never
  // logged or mirrored to Stripe metadata.
  secret: z.string().max(1000).optional(),
  // send_report: explicit owner decision to resolve an open customer
  // issue together with the re-send (C3 — never silently).
  resolve_issue: z.boolean().optional(),
  reviewed_scope: z.boolean().optional(),
  // charge: owner confirms charging a report whose 20h reminder never
  // went out (C16 — the cron's reminder-before-charge guard, applied
  // to the manual charge too). False/absent without a reminder = 409.
  confirm_no_reminder: z.boolean().optional(),
  cleaner_photo: z.string().max(1000).optional(),
  // assign_confirm / set_cleaner / roster_update: stable roster ID.
  cleaner_id: z.string().max(50).optional(),
  // Empty removes a partner. Omitting it preserves the same lead's team.
  partner_id: z.string().trim().max(50).optional(),
  expected_cleaner_id: z.string().max(50).optional(),
  expected_partner_id: z.string().max(50).optional(),
  // roster_update: active flag; roster_import: pasted CSV text.
  active: z.boolean().optional(),
  is_test: z.boolean().optional(),
  csv: z.string().max(20000).optional(),
  // send_report only: photo URLs, optionally with room + note per photo.
  photos: z.array(z.union([
    z.string().min(1).max(1000),
    z.object({
      url: z.string().min(1).max(1000),
      room: z.string().max(40).optional(),
      note: z.string().max(120).optional(),
    }),
  ])).max(24).optional(),
});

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

// Find the Stripe Customer carrying this booking_id in metadata.
async function findCustomerByBooking(
  secretKey: string,
  bookingId: string,
): Promise<{ id: string; metadata: Record<string, string>; email?: string; name?: string } | null> {
  const q = `metadata['gh_booking_id']:'${bookingId.replace(/'/g, "")}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query: q, limit: "1" })}`);
  if (res.ok) {
    const list = (res.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [];
    if (list.length > 0) return { id: list[0].id, metadata: list[0].metadata ?? {}, email: list[0].email, name: list[0].name };
    return null;
  }
  // Fallback: list recent customers and filter client-side (restricted keys
  // may not allow /customers/search).
  const listRes = await stripeGet(secretKey, `/customers?${new URLSearchParams({ limit: "100" })}`);
  if (!listRes.ok) return null;
  const list = (listRes.data["data"] as Array<{ id: string; metadata?: Record<string, string>; email?: string; name?: string }> | undefined) ?? [];
  const found = list.find((c) => c.metadata?.["gh_booking_id"] === bookingId);
  return found ? { id: found.id, metadata: found.metadata ?? {}, email: found.email, name: found.name } : null;
}

// Receipt email — sent ONCE per paid visit (guarded by gh_receipt_email_id).
// A failed receipt send never touches the payment: it only leaves the
// marker unset, and the auto-charge cron retries the EMAIL later.
function emailButton(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0;"><tr><td style="background:#8B5E3C;border-radius:8px;"><a href="${href}" style="display:inline-block;padding:13px 26px;color:#ffffff;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;text-decoration:none;">${label}</a></td></tr></table>`;
}

const escHtml = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Short event email (§12): one thing happened, one action, one button.
// The HTML body never prints the raw token URL — the button carries it;
// the plain-text body keeps the full URL for text-only clients.
export async function sendShortClientEmail(opts: {
  secretKey: string;
  customer: { email?: string; name?: string };
  bookingId: string;
  subject: string;
  heading: string;
  lines: string[];
  buttonLabel: string;
  buttonAnchor?: string;
  buttonUrl?: string;
  paymentFailureVisitId?: string | null;
}): Promise<boolean> {
  const key = process.env["RESEND_API_KEY"];
  const email = (opts.customer.email ?? "").trim();
  if (!key || !email) return false;
  const firstName = (opts.customer.name ?? "").trim().split(/\s+/)[0] || "there";
  const visitToken = encryptBookingPayload(bookingLinkSecret(opts.secretKey), {
    bid: opts.bookingId,
    email,
    name: opts.customer.name ?? "",
    ts: Math.floor(Date.now() / 1000),
  });
  const link = opts.buttonUrl ?? `${gatehouseSiteOrigin()}/visit?bt=${visitToken}${opts.buttonAnchor ?? ""}`;
  const bodyText = opts.lines.join("\n\n");
  try {
    const body = JSON.stringify({
      from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
      to: [email], reply_to: "hello@gatehousehomecleaning.com", subject: opts.subject,
      text: `Hi ${firstName},\n\n${opts.heading}.\n\n${bodyText}\n\n${opts.buttonLabel}:\n${link}\n\n` +
        `Questions? Email hello@gatehousehomecleaning.com.\n\nGatehouse Home Cleaning\n`,
      html: emailDocument({ firstName, heading: opts.heading, paragraphs: opts.lines, action: { url: link, label: opts.buttonLabel }, linkNote: !opts.buttonUrl }),
    });
    if (opts.paymentFailureVisitId !== undefined) {
      const sent = await sendPreparedClientEmail({ secretKey: opts.secretKey, providerKey: key,
        bookingId: opts.bookingId, visitId: opts.paymentFailureVisitId, kind: "payment_failed", body });
      return sent.ok;
    }
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(15000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

// Payment-failed notice (§12/§13): short, with the retry path. Guarded by
// a journal event so a retry storm cannot spam the client.
export async function sendPaymentFailedEmailOnce(
  secretKey: string,
  customerId: string,
  bookingId: string,
  visitId: string | null,
): Promise<boolean> {
  const key = process.env["RESEND_API_KEY"];
  if (!key || !dbConfigured()) return false;
  const prior = await dbSelectStrict<{ id: string }>(
    "gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.payment_failed_email&limit=1`,
  );
  if (!prior.ok) return false;
  if (prior.rows.length > 0) return true;
  const custRes = await stripeGet(secretKey, `/customers/${customerId}`);
  const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
  const custEmail = contact.email;
  const custName = contact.name;
  if (!custEmail) return false;
  const ok = await sendShortClientEmail({
    secretKey,
    customer: { email: custEmail, name: custName },
    bookingId,
    subject: "Payment didn't go through — Gatehouse Home Cleaning",
    heading: "Payment didn't go through",
    lines: [
      "We couldn't charge your saved card for your cleaning. Nothing was charged.",
      "Open your visit page and try again, or save a different card there.",
    ],
    buttonLabel: "Your visit",
    buttonAnchor: "#report",
    paymentFailureVisitId: visitId,
  });
  if (ok) await logEvent(visitId, bookingId, "system", "payment_failed_email", {});
  return ok;
}

export async function sendReceiptEmailOnce(
  secretKey: string,
  customerId: string | null,
  meta: Record<string, string>,
  bookingId: string,
): Promise<boolean> {
  // P10: the sent flag is per-booking, never shared customer metadata —
  // another booking's receipt id must not suppress this booking's
  // receipt. The row carries receipt_email_id (written below on send).
  //
  // RA18: the old check-then-send raced — two concurrent calls both
  // saw an empty marker and both emailed. The row is now claimed
  // BEFORE sending, with a leased placeholder:
  //   * claim: receipt_email_id null -> "claim:<ms>" (atomic CAS on
  //     the row id; only the winner sends);
  //   * a loser whose re-read shows a real id returns true (sent);
  //   * a loser seeing a FRESH placeholder returns false (the winner
  //     is in flight; a later call sees the real id and returns true);
  //   * a STALE placeholder (>5 min, longer than any Resend call plus
  //     a serverless timeout) means the winner died mid-send: the
  //     lease is stolen and the send retried — with the SAME Resend
  //     idempotency key, so a retry after an ambiguous Resend outcome
  //     returns the original message instead of a second receipt.
  //   * a DB error anywhere in the claim fails closed (no send).
  // Legacy bookings with no row, and the no-DB path, keep the old
  // meta check-then-send: there is nothing atomic to claim on.
  const CLAIM_TTL_MS = 5 * 60 * 1000;
  const claimValue = () => `claim:${Date.now()}`;
  const isClaim = (v: string | null | undefined) => typeof v === "string" && v.startsWith("claim:");
  const claimAgeMs = (v: string) => Date.now() - (parseInt(v.slice("claim:".length), 10) || 0);
  if (dbConfigured()) {
    // N13: an unreadable DB must fail closed (no send), never degrade
    // to a claim-less send — dbSelect hides errors as "no rows", so
    // the strict variant is the only one that can tell the two apart.
    const strict = await dbSelectStrict<{ id: string; status?: string; receipt_email_id?: string | null }>(
      "gh_visits",
      `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
    );
    if (!strict.ok) return false;
    const row = strict.rows[0];
    if (row) {
      // A full refund can reach the site before the original confirmation.
      if (row.status === "refunded" || row.status === "cancelled") return false;
      const current = row.receipt_email_id ?? null;
      if (current && !isClaim(current)) return true;
      let won = false;
      if (current === null) {
        const claimed = await dbUpdateCount(
          "gh_visits",
          `id=eq.${row.id}&receipt_email_id=is.null`,
          { receipt_email_id: claimValue() },
        );
        if (claimed === 1) won = true;
        else if (claimed < 0) return false;
      }
      if (!won) {
        // Re-read: the winner may have finished, or hold a lease.
        const fresh = await dbSelect<{ id: string; receipt_email_id?: string | null }>(
          "gh_visits",
          `id=eq.${row.id}`,
        );
        const now = fresh[0]?.receipt_email_id ?? null;
        if (now && !isClaim(now)) return true;
        if (now && isClaim(now) && claimAgeMs(now) > CLAIM_TTL_MS) {
          const stolen = await dbUpdateCount(
            "gh_visits",
            `id=eq.${row.id}&receipt_email_id=eq.${encodeURIComponent(now)}`,
            { receipt_email_id: claimValue() },
          );
          if (stolen === 1) won = true;
          else if (stolen < 0) return false;
        } else if (now === "") {
          // Defensive: no code writes "", but an empty marker is not
          // a sent receipt — claim it rather than blocking forever.
          const claimedEmpty = await dbUpdateCount(
            "gh_visits",
            `id=eq.${row.id}&receipt_email_id=eq.`,
            { receipt_email_id: claimValue() },
          );
          if (claimedEmpty === 1) won = true;
          else if (claimedEmpty < 0) return false;
        }
      }
      if (!won) return false;
      // Winner continues below; the row id is remembered for the
      // final write so the placeholder is replaced precisely.
      return await sendReceiptAfterClaim(secretKey, customerId, meta, bookingId, row.id);
    }
  } else if (meta["gh_receipt_email_id"]) {
    return true;
  }
  return await sendReceiptAfterClaim(secretKey, customerId, meta, bookingId, null);
}

async function sendReceiptAfterClaim(
  secretKey: string,
  customerId: string | null,
  meta: Record<string, string>,
  bookingId: string,
  rowId: string | null,
): Promise<boolean> {
  const key = process.env["RESEND_API_KEY"];
  const amountCents = parseInt(meta["gh_report_amount_cents"] ?? meta["gh_first_price_cents"] ?? "", 10);
  if (!key || !Number.isFinite(amountCents) || amountCents <= 0) return false;
  const custRes = customerId ? await stripeGet(secretKey, `/customers/${customerId}`) : { data: {} as Record<string, unknown> };
  const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
  const custEmail = contact.email;
  const custName = contact.name;
  if (!custEmail) return false;
  const firstName = custName.trim().split(/\s+/)[0] || "there";
  const dollars = (amountCents / 100).toFixed(2).replace(/\.00$/, "");
  const frequency = await loadBookingFrequency(bookingId);
  const dateLine = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric",
  }).format(new Date());
  // C19: a reply to this receipt does not open a dispute — point the
  // client at "Report an issue" on the report page instead. Same token
  // minting as send_report in this file.
  const reportToken = encryptBookingPayload(bookingLinkSecret(secretKey), {
    bid: bookingId,
    email: custEmail,
    name: custName,
    ts: Math.floor(Date.now() / 1000),
  });
  const reportLink = `${gatehouseSiteOrigin()}/report?bt=${reportToken}`;
  try {
    const sent = await sendPreparedClientEmail({
      secretKey, providerKey: key, bookingId, visitId: rowId, kind: "receipt",
      body: JSON.stringify({
        from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
        to: [custEmail],
        reply_to: "hello@gatehousehomecleaning.com",
        subject: `Your Gatehouse receipt — $${dollars}`,
        ...receiptEmail(firstName, "Your cleaning is paid",
          `Amount paid: ${priceWithFrequency(`$${dollars}`, frequency)}\nDate: ${dateLine} (Atlanta time)\nBooking: ${bookingId.slice(0, 8)}`, reportLink),
      }),
    });
    if (!sent.ok) return false;
    const j = { id: sent.id };
    if (typeof j.id === "string" && j.id) {
      if (customerId) await stripePost(secretKey, `/customers/${customerId}`, {
        "metadata[gh_receipt_email_id]": j.id,
      });
      if (dbConfigured()) {
        // Replace the placeholder with the real id. Retried a few
        // times: if this write never lands, the lease ages out and a
        // later call re-sends — with the same idempotency key, so
        // Resend still delivers only one receipt.
        for (let attempt = 0; attempt < 3; attempt++) {
          const ok = rowId
            ? await dbUpdate("gh_visits", `id=eq.${rowId}`, { receipt_email_id: j.id })
            : await dbUpdate("gh_visits", `booking_id=eq.${bookingId}`, { receipt_email_id: j.id });
          if (ok) break;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

// RA10: receipt for a late-cancellation FEE — a separate obligation
// from the cleaning. The amount is the fee intent's own amount, the
// wording names the fee, and dedupe is per booking + intent (journal
// event), never the cleaning receipt marker. The shared-meta marker
// is only the legacy fallback when no DB is configured.
export async function sendFeeReceiptEmailOnce(
  secretKey: string,
  customerId: string,
  bookingId: string,
  piId: string,
  amountCents: number,
): Promise<boolean> {
  if (!Number.isFinite(amountCents) || amountCents <= 0 || !piId) return false;
  const key = process.env["RESEND_API_KEY"];
  if (!key) return false;
  const custRes = await stripeGet(secretKey, `/customers/${customerId}`);
  const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? custRes.data["email"] : "", typeof custRes.data["name"] === "string" ? custRes.data["name"] : "");
  const custEmail = contact.email;
  const custName = contact.name;
  if (!custEmail) return false;
  if (dbConfigured()) {
    const prior = await dbSelect<{ event?: string; detail?: Record<string, unknown> | null }>(
      "gh_events",
      `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.cancellation_fee_receipt_sent&limit=60`,
    );
    // Check the event name too, not just the intent: the query is the
    // primary filter, but the dedupe must not mistake the fee-paid
    // event itself (same intent) for the receipt event.
    if (prior.some((e) => e.event === "cancellation_fee_receipt_sent" && e.detail?.["payment_intent"] === piId)) return true;
  } else if ((custRes.data["metadata"] as Record<string, string> | undefined)?.["gh_fee_receipt_email_id"]) {
    return true;
  }
  const firstName = custName.trim().split(/\s+/)[0] || "there";
  const dollars = (amountCents / 100).toFixed(2).replace(/\.00$/, "");
  // A cancelled visit has no cleaning report or report-dispute form.
  const visitToken = encryptBookingPayload(bookingLinkSecret(secretKey), {
    bid: bookingId,
    email: custEmail,
    name: custName,
    ts: Math.floor(Date.now() / 1000),
  });
  const visitLink = `${gatehouseSiteOrigin()}/visit?bt=${visitToken}`;
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
        to: [custEmail],
        reply_to: "hello@gatehousehomecleaning.com",
        subject: `Your Gatehouse receipt — late-cancellation fee $${dollars}`,
        ...receiptEmail(firstName, "Your late-cancellation fee is paid",
          `Amount paid: $${dollars}\nBooking: ${bookingId.slice(0, 8)}\nYou cancelled less than 48 hours before the visit. We didn’t charge for cleaning.`, visitLink, "cancellation"),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) return false;
    const j = (await resp.json()) as { id?: string };
    if (dbConfigured()) {
      const rows = await dbSelect<{ id: string }>(
        "gh_visits",
        `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
      );
      if (rows[0]) {
        await logEvent(rows[0].id, bookingId, "system", "cancellation_fee_receipt_sent", {
          payment_intent: piId, amount_cents: amountCents, email_id: j.id ?? "",
        });
      }
    } else if (typeof j.id === "string" && j.id) {
      await stripePost(secretKey, `/customers/${customerId}`, {
        "metadata[gh_fee_receipt_email_id]": j.id,
      });
    }
    return true;
  } catch {
    return false;
  }
}

type VisitRowLite = {
  cleaner_id?: string | null;
  cleaner_profile?: unknown;
  reclean_status?: string | null;
  id: string;
  status: string;
  report_status: string;
  report_sent_at: string | null;
  report_email_id?: string | null;
  issue_open?: boolean | null;
  checklist: Checklist | null;
  no_photo_zones?: string | null;
  report_bounced?: boolean | null;
  updated_at?: string | null;
  visit_date: string | null;
};

async function latestVisit(bookingId: string): Promise<VisitRowLite | null> {
  if (!dbConfigured()) return null;
  const rows = await dbSelect<VisitRowLite>(
    "gh_visits",
    `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`,
  );
  return rows[0] ?? null;
}

// ---------- Cleaner access links (v2 reusable + legacy fallback) ----------
// The row type above is deliberately lite; at runtime PostgREST returns
// every column, so v2/profile fields are read through this wider view.
type CleanerRow = VisitRowLite & {
  cleaner_name?: string | null;
  cleaner_token_hash?: string | null;
  cleaner_token_expires?: string | null;
  cleaner_link_version?: string | null;
  cleaner_link_issuance?: string | null;
  cleaner_profile?: unknown;
};

type IssuedLink = { token: string; url: string; expires: string; issuance?: string };

const cleanerSecret = (): string => cleanerLinkPrimarySecret();

/** Mint a fresh v2 link (no DB write). Null when the server secret is missing. */
function mintV2Link(visitId: string, visitDate: string | null): IssuedLink | null {
  const secret = cleanerSecret();
  if (!secret) return null;
  const issuance = newIssuanceId();
  const token = mintCleanerLinkV2(secret, visitId, issuance);
  return { token, url: cleanerLinkUrl(token), expires: cleanerLinkExpiry(visitDate), issuance };
}

/** Mint a legacy random link (no DB write). */
function mintLegacyLink(visitDate: string | null): IssuedLink {
  const token = newCleanerToken();
  return { token, url: cleanerLinkUrl(token), expires: cleanerLinkExpiry(visitDate) };
}

/** Single atomic write of a v2 issuance. False when the v2 columns are
 *  absent (migration not applied yet) or the DB errors — the caller then
 *  falls back to the legacy path instead of failing the action. */
async function writeV2Link(visitId: string, issued: IssuedLink): Promise<boolean> {
  return dbUpdate("gh_visits", `id=eq.${visitId}`, v2Fields(issued));
}

/** Best-effort clear of v2 metadata when falling back to a legacy link,
 *  so a stale issuance can never shadow the legacy hash. Failures (e.g.
 *  columns absent) are safe: get_cleaner_link treats a hash mismatch as
 *  "not reusable" and the panel shows the legacy state. */
async function clearV2Fields(visitId: string): Promise<void> {
  await dbUpdate("gh_visits", `id=eq.${visitId}`, {
    cleaner_link_version: null,
    cleaner_link_issuance: null,
  });
}

// H2: rotate the cleaner link to a NEW visit date — but only when the
// current link would expire before the new date (+2 days, the same
// horizon cleanerLinkExpiry uses). A still-valid link is left untouched
// so the cleaner keeps working on the URL the owner already sent. A
// missing or already-expired link rotates too (the cleaner needs a
// working one). MB-12 (DA-39): the result is discriminated —
// "not_needed" and "failed" are NOT the same null. A caller that
// falls back to recomputing the OLD link after a failed rotation
// shows an expiring link as live; callers must surface "failed"
// (response flag + journal event) instead.
type LinkRotation =
  | { status: "not_needed" }
  | { status: "rotated"; url: string; expires: string; reusable: boolean }
  | { status: "failed"; reason: string };
function linkCoversDate(date: string, expires?: string | null) {
  const needBy = Date.parse(`${date}T23:59:59Z`) + 2 * 24 * 3600 * 1000;
  return Boolean(expires && Date.parse(expires) >= needBy);
}
async function rotateCleanerLinkForDate(
  visitId: string,
  bookingId: string,
  newDate: string,
  currentExpires: string | null,
  reason: string,
): Promise<LinkRotation> {
  if (linkCoversDate(newDate, currentExpires)) return { status: "not_needed" };
  const v2 = mintV2Link(visitId, newDate);
  if (v2 && (await writeV2Link(visitId, v2))) {
    await logEvent(visitId, bookingId, "owner", "cleaner_link_rotated", { reason, expires: v2.expires });
    return { status: "rotated", url: v2.url, expires: v2.expires, reusable: true };
  }
  const leg = mintLegacyLink(newDate);
  const okLeg = await dbUpdate("gh_visits", `id=eq.${visitId}`, {
    cleaner_token_hash: hashToken(leg.token),
    cleaner_token_expires: leg.expires,
  });
  if (okLeg) {
    await clearV2Fields(visitId);
    await logEvent(visitId, bookingId, "owner", "cleaner_link_rotated", { reason, expires: leg.expires });
    return { status: "rotated", url: leg.url, expires: leg.expires, reusable: false };
  }
  const failReason = !v2 ? "v2_mint_null" : "v2_write_failed";
  await logEvent(visitId, bookingId, "owner", "cleaner_link_legacy_fallback", {
    reason: failReason,
    legacy_saved: false,
  });
  return { status: "failed", reason: failReason };
}

// A second arrangement must compare with the current re-clean lead.
// The original visit's cleaner_id stays unchanged through A → B → A.
function recleanLeadChanged(row: BookingRow, id: string | null, name: string | null) {
  const previous = row.reclean_cleaner_id || row.cleaner_id;
  return previous || id ? previous !== id : (row.reclean_cleaner_name ?? row.cleaner_name) !== name;
}

async function recordReclean(
  row: BookingRow,
  bookingId: string,
  recleanDate: string,
  cleanerId: string | null,
  cleanerName: string | null,
  closeIssue = false,
): Promise<"visit_state_changed" | "db_error" | null> {
  const visitId = row.id;
  const currentLinkExpires = (row as CleanerRow).cleaner_token_expires;
  const changed = recleanLeadChanged(row, cleanerId, cleanerName);
  const rotate = changed || !linkCoversDate(recleanDate, currentLinkExpires);
  const patch = {
    reclean_date: recleanDate,
    reclean_cleaner_id: cleanerId,
    reclean_cleaner_name: cleanerName,
    reclean_status: "scheduled",
  };
  if ("entry_epoch" in row) {
    // The trigger revokes the old entry details in this same transaction.
    // Neither a stale tab nor a failed link write may replace the assignee
    // while leaving a live link in the previous cleaner's hands.
    if (!row.updated_at) return "visit_state_changed";
    const link = rotate ? mintV2Link(visitId, recleanDate) : null;
    if (rotate && !link) return "db_error";
    const written = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), {
      ...patch, ...(link ? v2Fields(link) : {}), ...(closeIssue ? { issue_open: false } : {}),
    });
    if (written !== 1) return written === 0 ? "visit_state_changed" : "db_error";
    if (changed) await logEvent(visitId, bookingId, "owner", "entry_revoked");
    if (link) await logEvent(visitId, bookingId, "owner", "cleaner_link_rotated", { reason: "reclean_scheduled", expires: link.expires });
    return null;
  }
  // Keep the journal-backed fallback for installations without the migration.
  const rowWritten = await dbUpdate("gh_visits", `id=eq.${visitId}`, patch);
  // Module scope has no request logger (the `log` helper lives
  // inside the request handler); a failed column write must not
  // throw here — the journal event is the authority until the
  // migration is applied, and the link rotation below must still run.
  if (!rowWritten) console.log(JSON.stringify({ step: "recordReclean", info: "reclean columns not set (migration 20261112 pending?)" }));
  let linkRotated = false;
  if (rotate) {
    const v2 = mintV2Link(visitId, recleanDate);
    if (v2 && (await writeV2Link(visitId, v2))) {
      linkRotated = true;
    } else {
      const leg = mintLegacyLink(recleanDate);
      const okLeg = await dbUpdate("gh_visits", `id=eq.${visitId}`, {
        cleaner_token_hash: hashToken(leg.token),
        cleaner_token_expires: leg.expires,
      });
      if (okLeg) {
        await clearV2Fields(visitId);
        linkRotated = true;
      }
      await logEvent(visitId, bookingId, "owner", "cleaner_link_legacy_fallback", {
        reason: !v2 ? "v2_mint_null" : "v2_write_failed",
        legacy_saved: Boolean(okLeg),
      });
    }
    if (linkRotated) {
      await logEvent(visitId, bookingId, "owner", "cleaner_link_rotated", { reason: "reclean_scheduled", expires: cleanerLinkExpiry(recleanDate) });
    }
  }
  return null;
}

/**
 * Recompute the current v2 link for a row WITHOUT changing anything:
 * no new issuance, no expiry/hash/opened_at change, no event. Returns
 * null when the row is not a live v2 link (legacy, missing secret,
 * hash mismatch, or expired — the caller maps null to the right error).
 */
function recomputeV2Link(row: CleanerRow): IssuedLink | null {
  if (row.cleaner_link_version !== "v2") return null;
  if (typeof row.cleaner_link_issuance !== "string" || !row.cleaner_link_issuance) return null;
  if (typeof row.cleaner_token_hash !== "string" || !row.cleaner_token_hash) return null;
  const expires = typeof row.cleaner_token_expires === "string" ? row.cleaner_token_expires : null;
  if (expires && Date.parse(expires) < Date.now()) return null;
  // Try every candidate secret (env first, derived fallback): links minted
  // under the fallback keep working after the env secret is added later.
  for (const secret of cleanerLinkSecretCandidates()) {
    const token = mintCleanerLinkV2(secret, row.id, row.cleaner_link_issuance);
    if (tokenHashEquals(hashToken(token), row.cleaner_token_hash)) {
      return { token, url: cleanerLinkUrl(token), expires: expires ?? "" };
    }
  }
  return null;
}

type Partner = { id: string; name: string };
export type CleanerProfile = { phone: string | null; photo: string | null; partner?: Partner; lead_name?: string };

/** MB-18 (DA-32): the owner's scope mirror of api/cleaner.ts
 *  effectiveChecklist — the stored checklist IS the scope; a row
 *  without one seeds the standard buildWorkRooms scope (the same call
 *  cleaner_link uses for a backfilled row). "Other areas" is allowed
 *  alongside scope rooms, exactly as the cleaner path allows it. */
function ownerScopeRooms(row: { checklist?: unknown; service?: string | null }): string[] {
  const stored = row.checklist as { rooms?: Array<{ name?: string }> } | null | undefined;
  if (Array.isArray(stored?.rooms) && stored.rooms.length > 0) {
    return stored.rooms.map((r) => String(r?.name ?? "")).filter(Boolean);
  }
  return buildWorkRooms({ deep: /deep|move-in/i.test(row.service ?? "") }).map((r) => r.name);
}

/** Tolerant parse of the cleaner_profile jsonb column (object, string, or absent). */
function parseCleanerProfile(raw: unknown): CleanerProfile {
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === "object") obj = raw as Record<string, unknown>;
  else if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") obj = parsed as Record<string, unknown>;
    } catch {
      obj = null;
    }
  }
  const partner = obj?.partner as Partial<Partner> | undefined;
  return {
    ...(typeof partner?.id === "string" && partner.id && typeof partner.name === "string"
      ? { partner: { id: partner.id, name: partner.name }, lead_name: typeof obj?.lead_name === "string" ? obj.lead_name : "" }
      : {}),
    phone: typeof obj?.["phone"] === "string" ? (obj["phone"] as string) : null,
    photo: typeof obj?.["photo"] === "string" ? (obj["photo"] as string) : null,
  };
}

/** Phone validation: empty = none; otherwise digits with + ( ) - . spaces, max 40. */
function validCleanerPhone(raw: string): boolean {
  const t = raw.trim();
  return t.length === 0 || (t.length <= 40 && /^[+()\-.\s\d]+$/.test(t) && /\d/.test(t));
}

// Reconcile the saved-card state with Stripe itself: the webhook normally
// maintains gh_payment_method, but a missing webhook secret or a dropped
// event must not hide a card that Stripe actually holds. Backfills the
// metadata cache when a card is found.
async function reconcileCard(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  confirmedPmId?: string | null,
): Promise<string> {
  const existing = customer.metadata["gh_payment_method"] ?? "";
  if (existing) return existing;
  // LB-06 (DA-20): page through the whole card list with the shared
  // listCustomerCards (api/card-status.ts) instead of one page of 10 —
  // a booking's card past the first page used to be silently dropped.
  // A Stripe/list failure fails closed (no backfill), as before.
  let list: Array<{ id: string }>;
  try {
    list = await listCustomerCards(secretKey, customer.id);
  } catch {
    return "";
  }
  // C13: the booking's card_confirmed event wins; else a lone card.
  // Several cards with no booking signal is ambiguous — no backfill
  // of an arbitrary card, so a charge then fails closed with
  // no_payment_method instead of charging a guessed card.
  const picked = pickCard(list, { confirmedPmId, cachedPmId: null });
  if (picked.status !== "ok") return "";
  const pm = picked.pm;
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

// Booking-scoped truth: the Stripe customer is shared by every booking of
// one email, so its metadata may describe a different booking. gh_visits
// (pinned at submission) and gh_events (per-booking journal) win for any
// booking the customer is not currently bound to; before acting on such a
// booking we hydrate the metadata from its own record.
type BookingRow = {
  cleaner_profile?: unknown;
  cleaner_id?: string | null;
  job_response?: { answer?: string | null; access?: string | null } | null;
  id: string; booking_id: string; status: string | null; updated_at?: string | null;
  amount_cents: number | null; cleaner_name: string | null;
  checklist?: Checklist | null;
  client_email: string | null; client_name?: string | null; report_sent_at: string | null;
  report_bounced: boolean | null; report_status: string | null;
  visit_date: string | null; window: string | null;
  service?: string | null;
  address?: string | null;
  is_test?: boolean | null;
  no_photo_zones?: string | null;
  // Synced on every issue transition (client issue, dispute, resolve,
  // resend, client approval); PostgREST returns them even though the
  // lite type used to omit them.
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
  stripe_customer_id?: string | null;
};
type BookingEvent = { actor?: string; event: string; detail: Record<string, unknown> | null; created_at: string };
// RA04: strict loaders that tell "no row" apart from "the DB could
// not be read". A state-changing action must fail closed on a read
// error, never silently fall back to shared customer metadata.
async function latestBookingRowStrict<T = BookingRow>(bookingId: string): Promise<{ ok: boolean; row: T | null }> {
  if (!dbConfigured()) return { ok: true, row: null };
  const r = await dbSelectStrict<T>(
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

// LB-01 (DA-07): the reminder-before-charge guard, keyed to the
// CURRENT publication — the same rule as the cron (api/auto-charge.ts
// latestCurrentEvent / publicationAnchorMs). The anchor is the latest
// (re-)publication: the reminders_rearmed event's report_sent_at when
// present, else the latest report_sent event's time. A reminder counts
// only when it was sent AFTER that anchor — a reminder sent for an old
// publication never satisfies the guard for the new one — and a
// reminder_bounced after the send means the client was never reminded.
// Local copy, not an import: api/auto-charge.ts imports this file
// (sendReceiptEmailOnce), so importing it back would be circular.
// Events here are newest-first (bookingEventsStrict: created_at desc).
function latestCurrentReminder(events: BookingEvent[]): BookingEvent | null {
  const rearm = latestEvent(events, "reminders_rearmed");
  const sent = latestEvent(events, "report_sent");
  const anchors: number[] = [];
  if (rearm) {
    const sentAt = typeof rearm.detail?.["report_sent_at"] === "string" ? rearm.detail["report_sent_at"] : "";
    const ms = Date.parse(sentAt || rearm.created_at);
    if (Number.isFinite(ms)) anchors.push(ms);
  }
  if (sent) {
    const ms = Date.parse(sent.created_at);
    if (Number.isFinite(ms)) anchors.push(ms);
  }
  const anchor = anchors.length > 0 ? Math.max(...anchors) : null;
  const matches = events.filter((e) => e.event === "reminder_sent" || e.event === "reminder_bounced");
  if (anchor === null) return matches[0] ?? null;
  return matches.find((e) => {
    const ms = Date.parse(e.created_at);
    return Number.isFinite(ms) && ms > anchor;
  }) ?? null;
}
const evStr = (ev: BookingEvent | null, key: string): string =>
  ev && typeof ev.detail?.[key] === "string" ? (ev.detail[key] as string) : "";

// A booking keeps the terms its client saw. Older forms and bookings have no version.
function validateRecleanDate(
  date: string,
  events: BookingEvent[],
): { ok: true; date: string } | { ok: false; error: string; reclean_by?: string } {
  const visitStart = visitDateStartNYMs(date);
  if (!Number.isFinite(visitStart) || date < todayInNewYork(Date.now())) {
    return { ok: false, error: "invalid_reclean_date" };
  }
  const opened = Date.parse(latestEvent(events, "issue_opened")?.created_at ?? "");
  if (!Number.isFinite(opened)) return { ok: true, date };

  let deadline = opened + 72 * 3600 * 1000;
  const version = latestEvent(events, "visit_created")?.detail?.["terms_version"];
  if (RECLEAN_TERMS_VERSIONS.some((revision) => version === revision)) {
    // Use a UTC calendar to count Atlanta dates across weekends and DST changes.
    const day = new Date(todayInNewYork(opened) + "T00:00:00Z");
    let remaining = 3;
    while (remaining > 0) {
      day.setUTCDate(day.getUTCDate() + 1);
      if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) remaining--;
    }
    day.setUTCDate(day.getUTCDate() + 1);
    deadline = visitDateStartNYMs(day.toISOString().slice(0, 10)) - 1;
  }
  return visitStart > deadline
    ? { ok: false, error: "reclean_date_too_late", reclean_by: new Date(deadline).toISOString() }
    : { ok: true, date };
}
export async function bookingEmailContact(bookingId: string, email: string, name: string): Promise<{ email: string; name: string }> {
  if (!dbConfigured()) return { email, name };
  const result = await dbSelectStrict<{ client_email?: string | null; client_name?: string | null }>("gh_visits", `booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc&limit=1`);
  if (!result.ok) return { email: "", name: "" };
  const row = result.rows[0];
  if (row?.client_email && email && row.client_email.trim().toLowerCase() !== email.trim().toLowerCase()) return { email: "", name: "" };
  return { email: row?.client_email || email, name: row?.client_name || name };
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
async function hydrateCustomerMeta(
  secretKey: string,
  customer: { id: string; metadata: Record<string, string> },
  row: BookingRow,
  events: BookingEvent[],
  persist = true,
): Promise<void> {
  const confirmEv = latestEvent(events, "visit_confirmed");
  const opened = latestEvent(events, "issue_opened");
  const resolved = latestEvent(events, "issue_resolved");
  const issueOpen = row.issue_open === true || Boolean(opened && (!resolved || resolved.created_at < opened.created_at));
  const cancelledEv = latestEvent(events, "visit_cancelled");
  // An operator approval is not client consent: a stale operator event
  // must not re-arm "approved" when this booking is hydrated (G3).
  // P01: an approval superseded by a later republication is not consent
  // for the new report either.
  const approvedEv = clientApprovedEvent(events);
  const remindedEv = latestEvent(events, "reminder_sent");
  const earlyRemindedEv = latestEvent(events, "early_reminder_sent");
  const cardEmailEv = latestEvent(events, "card_saved_email");
  const proposal = latestEvent(events, "date_proposed");
  const declined = Boolean(proposal && typeof proposal.detail?.["alt_dates"] === "string" && (!confirmEv || proposal.created_at > confirmEv.created_at));
  const state = row.status === "paid" ? "paid"
    : row.status === "refunded" ? "refunded"
    : row.status === "cancelled" || cancelledEv ? "cancelled"
    : issueOpen ? "issue_open"
    : approvedEv ? "approved"
    : declined ? "date_declined"
    : row.report_sent_at ? "report_sent"
    : confirmEv ? "card_ready"
    : row.status === "requested" ? "requested"
    : row.status ?? "requested";
  const values: Record<string, string> = {
    gh_booking_id: row.booking_id,
    gh_state: state,
    gh_first_price_cents: row.amount_cents != null ? String(row.amount_cents) : "",
    gh_recurring_price_cents: "",
    gh_report_sent_at: row.report_sent_at ?? "",
    gh_report_amount_cents: row.amount_cents != null ? String(row.amount_cents) : "",
    gh_report_bounced: row.report_bounced ? "1" : "",
    gh_booking_confirmed: confirmEv && state !== "cancelled" ? "1" : "",
    gh_confirmed_date: evStr(confirmEv, "date"),
    gh_confirmed_window: evStr(confirmEv, "window"),
    // Payment-date gate (B): the scheduled visit date, so the timer
    // selection can block a future-dated report even when no confirmed
    // date was ever set (the confirmed date wins when present).
    gh_visit_date: row.visit_date ?? "",
    gh_cleaner_name: row.cleaner_name ?? "",
    gh_issue_open: issueOpen ? "1" : "",
    gh_issue_reason: issueOpen ? evStr(opened, "reason") : "",
    gh_issue_room: issueOpen ? evStr(opened, "room") : "",
    gh_reminded_at: remindedEv ? remindedEv.created_at : "",
    // C18: the reminder flags are per-booking (the _for key names the
    // booking the flag belongs to). Hydration from this booking's own
    // journal rebuilds them after a rebind, so a repeat client's new
    // visit is not silenced by the previous visit's reminder.
    gh_reminder_for: remindedEv ? row.booking_id : "",
    gh_early_reminded_at: earlyRemindedEv ? earlyRemindedEv.created_at : "",
    gh_early_reminder_for: earlyRemindedEv ? row.booking_id : "",
    gh_card_email_sent: cardEmailEv ? "1" : "",
    gh_no_photo_zones: row.no_photo_zones ?? "",
    gh_proposed_date: evStr(proposal, "date"),
    gh_alt_dates: declined ? evStr(proposal, "alt_dates") : "",
    gh_issue_resolved_at: resolved?.created_at ?? "",
    // DA-01: the re-clean date lives on the issue_decision event
    // (issue_arrange_reclean logs reclean_date there); the
    // issue_resolved event carries it only for the legacy resolve
    // path. When both exist, the NEWER agreement wins (see
    // journalRecleanDate in api/cleaner.ts); a non-reclean latest
    // decision cancels any earlier re-clean.
    gh_reclean_date: (() => {
      const decisionEv = latestEvent(events, "issue_decision");
      const decided = decisionEv?.detail?.["decision"];
      if (typeof decided === "string" && decided !== "reclean") return "";
      const valid = (d: unknown): string =>
        typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
      const dValid = valid(decisionEv?.detail?.["reclean_date"]);
      const rValid = valid(resolved?.detail?.["reclean_date"]);
      if (decisionEv && resolved) {
        return resolved.created_at > decisionEv.created_at ? rValid : dValid;
      }
      return dValid || rValid;
    })(),
    gh_cancel_scope: evStr(cancelledEv, "scope"),
    gh_cancel_fee_cents: cancelledEv?.detail?.["fee_cents"] != null ? String(cancelledEv.detail["fee_cents"]) : "",
    gh_fee_charged: latestEvent(events, "fee_charged") || latestEvent(events, "cancellation_fee_paid") ? "1" : "",
    gh_last_payment: evStr(latestEvent(events, "payment_succeeded"), "payment_intent"),
    gh_report_version: latestEvent(events, "report_sent")?.detail?.["version"] != null ? String(latestEvent(events, "report_sent")!.detail!["version"]) : "",

  };
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) params[`metadata[${k}]`] = v;
  if (persist) await stripePost(secretKey, `/customers/${customer.id}`, params);
  Object.assign(customer.metadata, values);
}


/** A visit counts as confirmed only when the owner confirmed it: the
 * visit_confirmed journal event is the proof. Row status alone cannot
 * prove it — submit overwrites status to report_submitted, so a
 * submitted row may or may not have been confirmed first. */
async function hasVisitConfirmed(visitId: string): Promise<boolean> {
  const rows = await dbSelect<{ id: number }>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.visit_confirmed&limit=1`,
  );
  return rows.length > 0;
}

/** The owner's "Approve request" step (distinct from confirming the
 * visit): recorded as a journal event, never as a claim that a cleaner
 * is assigned or the date is final. */
async function hasRequestApproved(visitId: string): Promise<boolean> {
  const rows = await dbSelect<{ id: number }>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.request_approved&limit=1`,
  );
  return rows.length > 0;
}

type RosterRow = {
  id: string;
  name: string;
  phone: string | null;
  photo_url: string | null;
  active: boolean;
};

async function findRosterCleaner(cleanerId: string): Promise<RosterRow | null> {
  const rows = await dbSelect<RosterRow>(
    "gh_cleaners",
    `id=eq.${encodeURIComponent(cleanerId)}&limit=1`,
  );
  return rows[0] ?? null;
}

/** Parse a pasted roster CSV (the Indeed transfer path: the employer
 * dashboard export pasted into the panel). Columns: name, phone,
 * photo URL, active. A header row is skipped when its first cell reads
 * "name". Returns valid rows plus per-line errors; callers import only
 * the valid rows. */
function parseRosterCsv(csv: string): {
  rows: { name: string; phone: string | null; photo_url: string | null; active: boolean }[];
  errors: { line: number; error: string }[];
} {
  const rows: { name: string; phone: string | null; photo_url: string | null; active: boolean }[] = [];
  const errors: { line: number; error: string }[] = [];
  const lines = csv.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").trim();
    if (!raw) continue;
    const cells = raw.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
    if (i === 0 && cells[0]?.toLowerCase() === "name") continue;
    const name = cells[0] ?? "";
    const phone = cells[1] ?? "";
    const photo = cells[2] ?? "";
    const activeRaw = (cells[3] ?? "").toLowerCase();
    if (!name) {
      errors.push({ line: i + 1, error: "missing_name" });
      continue;
    }
    if (phone && !validCleanerPhone(phone)) {
      errors.push({ line: i + 1, error: "invalid_phone" });
      continue;
    }
    if (photo && !photo.startsWith("https://")) {
      errors.push({ line: i + 1, error: "invalid_photo_url" });
      continue;
    }
    rows.push({
      name: name.slice(0, 80),
      phone: phone || null,
      photo_url: photo || null,
      active: !(activeRaw === "false" || activeRaw === "no" || activeRaw === "0"),
    });
  }
  return { rows, errors };
}

/** The owner confirmation email, shared by confirm and resend. Returns
 * true only when Resend accepted the message — acceptance is not proof
 * of inbox delivery, and callers must never claim otherwise. */
async function sendConfirmationEmail(args: {
  to: string; firstName: string; date: string; win: string;
  service: string; cleaner: string; cents: number | null; visitLink: string;
  freeCancellation: boolean;
  emailOnly?: boolean;
  entryMethod?: string | null;
  frequency?: BookingFrequency | null;
}): Promise<string | null> {
  const RESEND_API_KEY = process.env["RESEND_API_KEY"];
  if (!RESEND_API_KEY) return null;
  const details = [
    `Date: ${emailDate(args.date)}`,
    `Arrival window: ${emailArrivalWindow(args.win)}`,
    args.cleaner && `Cleaner: ${args.cleaner}`,
    args.service && `Service: ${args.service}`,
    args.cents !== null && `Price for this visit: ${priceWithFrequency(`$${(args.cents / 100).toFixed(2).replace(/\.00$/, "")}`, args.frequency)}.`,
  ].filter(Boolean).join("\n");
  const entry = args.entryMethod === "home"
    ? "You’ll be home to let your cleaner in."
    : args.entryMethod === "other_person"
      ? "Someone else will meet your cleaner."
      : args.entryMethod === "decide_later"
        ? "We’ll email you before the visit to arrange entry."
        : "Please arrange entry on your private visit page before the cleaning.";
  const paragraphs = [
    details,
    entry,
    args.emailOnly ? "On the day of your visit, select “Confirm access for today” on your private visit page. You can also confirm entry by email. Never email a door code. Your team will wait for confirmation before leaving." : CLIENT_CALL,
    args.freeCancellation ? CANCELLATION_POLICY_SUMMARY : "Cancel for free at least 48 hours before your visit. Later cancellations cost $25.",
  ];
  const renderedConfirmation = {
    text: `Hi ${args.firstName},\n\nYour cleaning is confirmed.\n\n${paragraphs.join("\n\n")}\n\nView your visit:\n${args.visitLink}\n\nGatehouse Home Cleaning\n`,
    html: emailDocument({ firstName: args.firstName, heading: "Your cleaning is confirmed", paragraphs, action: { url: args.visitLink, label: "View your visit" } }),
  };
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
        to: [args.to],
        reply_to: "hello@gatehousehomecleaning.com",
        subject: `Your cleaning is confirmed — ${emailDate(args.date)}`,
        tags: [{ name: "gh_confirmation", value: "1" }],
        text: renderedConfirmation.text,
        html: renderedConfirmation.html,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) return null;
    const sent = await resp.json() as { id?: string };
    return typeof sent.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(sent.id) ? sent.id : null;
  } catch {
    return null;
  }
}

// Drop the previous link in the assignment write itself. A failed or
// delayed replacement link must not leave the previous cleaner signed in.
function clearPriorLink(row: BookingRow) {
  // The hash authenticates both link formats. Older installations do
  // not have the optional V2 columns, so only clear populated metadata.
  const hasV2 = ("cleaner_link_issuance" in row && row.cleaner_link_issuance) ||
    ("cleaner_link_version" in row && row.cleaner_link_version);
  return {
    cleaner_token_hash: null, cleaner_token_expires: null,
    ...(hasV2 ? { cleaner_link_version: null, cleaner_link_issuance: null } : {}),
  };
}

// The existing primary roster ID remains authoritative for calls and entry.
// A partner gets a dedicated link bound to this issuance and their roster ID.
function activePartner(visit: VisitRowLite | BookingRow) {
  // Published follow-ups are handled by one cleaner. This mirrors
  // the role check in cleaner.ts, including the resubmission phase.
  if (visit.reclean_status?.match(/^(scheduled|submitted|completed)$/) ||
      (visit.report_status === "returned" && !visit.checklist?.team_correction) || visit.checklist?.previous_report) return undefined;
  return parseCleanerProfile(visit.cleaner_profile).partner;
}

function partnerFields(link: IssuedLink, partner?: Partner) {
  return partner ? { partner_url: partnerLinkUrl(link.token, partner.id) } : {};
}

function v2Fields(link: IssuedLink) {
  return {
    cleaner_token_hash: hashToken(link.token), cleaner_token_expires: link.expires,
    cleaner_link_version: "v2", cleaner_link_issuance: link.issuance ?? null,
  };
}

function assignmentChanged(
  row: { cleaner_id?: string | null; cleaner_profile?: unknown } | null,
  request: { expected_cleaner_id?: string; expected_partner_id?: string },
) {
  return (request.expected_cleaner_id !== undefined && request.expected_cleaner_id !== (row?.cleaner_id ?? "")) ||
    (request.expected_partner_id !== undefined && request.expected_partner_id !== (parseCleanerProfile(row?.cleaner_profile).partner?.id ?? ""));
}

async function teamAssignment(row: BookingRow | null, lead: string, requested?: string) {
  const previous = parseCleanerProfile(row?.cleaner_profile).partner;
  const partnerId = requested ?? (lead === row?.cleaner_id ? previous?.id ?? "" : "");
  const changed = (previous?.id ?? "") !== partnerId || Boolean(previous && row?.cleaner_id !== lead);
  if (!row && partnerId) return { error: "visit_not_found", status: 404 } as const;
  if (row && changed) {
    if (cleaningStarted(row)) return { error: "cleaning_started", status: 409 } as const;
    if (row.report_sent_at || reportSubmitted(row) || (row.report_status && row.report_status !== "none") ||
        row.reclean_status?.match(/^(scheduled|submitted|completed)$/) || row.checklist?.previous_report) {
      return { error: "report_locked", status: 409 } as const;
    }
  }
  if (!partnerId) return { changed, partner: undefined } as const;
  if (!lead) return { error: "cleaner_id_required", status: 400 } as const;
  if (lead.toLowerCase() === partnerId.toLowerCase()) return { error: "duplicate_cleaner", status: 400 } as const;
  if (row && new Set(ownerScopeRooms(row)).size < 2) return { error: "team_scope_too_small", status: 409 } as const;
  const partner = await findRosterCleaner(partnerId);
  if (!partner) return { error: "cleaner_not_found", status: 404 } as const;
  if (!partner.active) return { error: "cleaner_inactive", status: 409 } as const;
  if (partner.id === lead) return { error: "duplicate_cleaner", status: 400 } as const;
  return { changed, partner: { id: partner.id, name: partner.name } } as const;
}

function teamName(lead: string, partner?: Partner) {
  return partner ? [lead, partner.name].map(name => name.slice(0, 38).trim()).join(" & ") : lead;
}

// Recheck the full date at the point of assignment. The owner may have
// loaded only the first page of visits. No entry or customer data needed.
async function assignmentProblem(row: BookingRow, cleaner: string | null | undefined, date: string, win: string, partner?: Partner) {
  if (!cleaner || (!("job_response" in row) && !partner && !parseCleanerProfile(row.cleaner_profile).partner)) return null;
  if (row.job_response?.access === "cancel_requested" ||
      (row.cleaner_id === cleaner && row.job_response?.answer === "declined")) return "visit_state_changed";
  const range = parseArrivalWindow(win);
  if (!range) return null;
  // Filter by verified roster identifiers only. A lead on one job may be
  // the second person on another, even outside the owner's current page.
  const ids = partner ? [cleaner, partner.id] : [cleaner];
  if (!ids.every(id => /^[a-zA-Z0-9_-]+$/.test(id))) return "cleaner_not_found";
  const filters = ids.flatMap(id => ["cleaner_id.eq." + id, "cleaner_profile->partner->>id.eq." + id]);
  const found = await dbSelectStrict<Pick<BookingRow, "id" | "window" | "status" | "job_response" | "is_test">>(
    "gh_visits", "or=(" + filters.join(",") + ")&visit_date=eq." + encodeURIComponent(date)
      + "&status=in.(confirmed,scheduled,requested)&report_status=in.(none,draft)&select=id,window,status,job_response,is_test",
  );
  if (!found.ok) return "db_error";
  for (const other of found.rows) {
    if (row.id === other.id || Boolean(row.is_test) !== Boolean(other.is_test) || other.job_response?.answer === "declined" ||
        (other.status !== "confirmed" && other.job_response?.answer !== "accepted")) continue;
    const booked = parseArrivalWindow(other.window);
    if (booked && booked.start < range.end && range.start < booked.end) return "schedule_conflict";
  }
  return null;
}

function validArrivalWindow(date: string, value: string): boolean {
  const range = parseArrivalWindow(value);
  if (!range) return false;
  return [range.start, range.end].every((clock) => {
    const [hour, minute] = clock.split(":").map(Number);
    return Number.isFinite(atlantaArrivalMs(date, hour * 60 + minute));
  });
}

export default async function handler(req: Req, res: Res) {
  const origin = req.headers["origin"];
  if (origin && !isAllowedOrigin(origin, ALLOWED_ORIGINS)) {
    res.status(403).json({ ok: false, error: "origin_not_allowed" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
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
    const STRIPE_SECRET_KEY = process.env["STRIPE_SECRET_KEY"];
    const ADMIN_TOKEN = process.env["ADMIN_TOKEN"];
    if (!STRIPE_SECRET_KEY) {
      logErr("config", "STRIPE_SECRET_KEY missing");
      return json(500, { ok: false, error: "server_error" });
    }
    if (!ADMIN_TOKEN) {
      logErr("config", "ADMIN_TOKEN missing");
      return json(500, { ok: false, error: "server_error" });
    }
    if (!rateLimit(clientIp(req.headers), 30)) {
      return json(429, { ok: false, error: "too_many_requests" });
    }

    // Admin auth: Bearer token. Never log the token value.
    const authRaw = req.headers["authorization"];
    const auth = Array.isArray(authRaw) ? authRaw[0] : authRaw ?? "";
    if (!isOwnerAuth(auth, ADMIN_TOKEN, Math.floor(Date.now() / 1000))) {
      logErr("auth", "unauthorized");
      return json(401, { ok: false, error: "unauthorized" });
    }

    const parsed = ActionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return json(400, { ok: false, error: "invalid_request" });
    }
    const { action, booking_id: bookingId } = parsed.data;

    // Roster actions carry no booking: they run before the per-booking
    // customer/row resolution below (which would 404 without a booking).
    if (action === "roster_add" || action === "roster_update" || action === "roster_import") {
      if (action === "roster_add") {
        const name = (parsed.data.cleaner_name ?? "").trim();
        if (!name) return json(400, { ok: false, error: "cleaner_name_required" });
        const phone = (parsed.data.cleaner_phone ?? "").trim();
        if (phone && !validCleanerPhone(phone)) return json(400, { ok: false, error: "invalid_phone" });
        const photo = (parsed.data.cleaner_photo ?? "").trim();
        if (photo && !photo.startsWith("https://")) return json(400, { ok: false, error: "invalid_photo_url" });
        const created = await dbInsert<RosterRow>("gh_cleaners", {
          name: name.slice(0, 80),
          phone: phone || null,
          photo_url: photo || null,
          active: parsed.data.active !== false,
        });
        if (!created) return json(502, { ok: false, error: "db_error" });
        return json(200, { ok: true, cleaner: created });
      }
      if (action === "roster_update") {
        const cleanerId = (parsed.data.cleaner_id ?? "").trim();
        if (!cleanerId) return json(400, { ok: false, error: "cleaner_id_required" });
        const existing = await findRosterCleaner(cleanerId);
        if (!existing) return json(404, { ok: false, error: "cleaner_not_found" });
        const patch: Record<string, unknown> = {};
        if (parsed.data.cleaner_name !== undefined) {
          const name = parsed.data.cleaner_name.trim();
          if (!name) return json(400, { ok: false, error: "cleaner_name_required" });
          patch["name"] = name.slice(0, 80);
        }
        if (parsed.data.cleaner_phone !== undefined) {
          const phone = parsed.data.cleaner_phone.trim();
          if (phone && !validCleanerPhone(phone)) return json(400, { ok: false, error: "invalid_phone" });
          patch["phone"] = phone || null;
        }
        if (parsed.data.cleaner_photo !== undefined) {
          const photo = parsed.data.cleaner_photo.trim();
          if (photo && !photo.startsWith("https://")) return json(400, { ok: false, error: "invalid_photo_url" });
          patch["photo_url"] = photo || null;
        }
        if (parsed.data.active !== undefined) patch["active"] = parsed.data.active;
        if (Object.keys(patch).length === 0) return json(400, { ok: false, error: "nothing_to_update" });
        // The roster schema has created_at, but no updated_at column.
        const ok = await dbUpdate("gh_cleaners", `id=eq.${encodeURIComponent(cleanerId)}`, patch, { touchUpdatedAt: false });
        if (!ok) return json(502, { ok: false, error: "db_error" });
        return json(200, { ok: true, cleaner: { ...existing, ...patch } });
      }
      // roster_import
      const csv = (parsed.data.csv ?? "").trim();
      if (!csv) return json(400, { ok: false, error: "csv_required" });
      const { rows: importRows, errors } = parseRosterCsv(csv);
      if (importRows.length > 50) return json(400, { ok: false, error: "too_many_rows" });
      let imported = 0;
      for (const r of importRows) {
        const created = await dbInsert("gh_cleaners", r);
        if (created) imported++;
        else errors.push({ line: 0, error: "db_error" });
      }
      return json(200, { ok: true, imported, errors });
    }
    if (!bookingId) return json(400, { ok: false, error: "invalid_request" });

    if (action === "stop_customer_texts") {
      const phone = normalizeClientPhone(parsed.data.client_phone);
      const visitId = parsed.data.visit_id;
      if (!visitId || !phone) return json(400, { ok: false, error: "invalid_request" });
      const result = await dbRpc<{ stopped: boolean }>("gh_quo_owner_stop", {
        p_visit: visitId, p_booking: bookingId, p_expected: phone,
      });
      if (!result) return json(503, { ok: false, error: "status_unavailable" });
      if (!result.stopped) return json(409, { ok: false, error: "sms_contact_changed" });
      return json(200, { ok: true, sms_stopped: true });
    }
    if (action === "review_sms_notice") {
      const visitId = parsed.data.visit_id;
      const key = parsed.data.sms_notice_key;
      if (!visitId || !key) return json(400, { ok: false, error: "invalid_request" });
      const visit = await dbSelectStrict("gh_visits", `id=eq.${visitId}&booking_id=eq.${encodeURIComponent(bookingId)}&select=id&limit=1`);
      if (!visit.ok) return json(503, { ok: false, error: "db_unreadable" });
      if (!visit.rows.length) return json(404, { ok: false, error: "visit_not_found" });
      const sms = await loadQuoNotices([visitId]);
      if (!sms.available) return json(503, { ok: false, error: "status_unavailable" });
      if (!sms.notices.get(visitId)?.some(n => n.key === key)) return json(200, { ok: true, already: true });
      const saved = await logEventStrict(visitId, bookingId, "owner", "quo_attention_reviewed", { key });
      return json(saved ? 200 : 503, { ok: saved, ...(saved ? {} : { error: "db_error" }) });
    }
    if (action === "mark_same_cleaner_reviewed") {
      const visitId = parsed.data.visit_id;
      if (!visitId) return json(400, { ok: false, error: "visit_id_required" });
      const match = `id=eq.${visitId}&booking_id=eq.${encodeURIComponent(bookingId)}&same_cleaner_requested_at=not.is.null`;
      const changed = await dbUpdateCount("gh_visits", match + "&same_cleaner_reviewed_at=is.null",
        { same_cleaner_reviewed_at: new Date().toISOString() });
      if (changed < 0) return json(503, { ok: false, error: "request_unavailable" });
      if (changed === 0) {
        const prior = await dbSelectStrict<{ same_cleaner_reviewed_at: string | null }>("gh_visits", match + "&select=same_cleaner_reviewed_at&limit=1");
        if (!prior.ok) return json(503, { ok: false, error: "request_unavailable" });
        if (!prior.rows[0]?.same_cleaner_reviewed_at) return json(404, { ok: false, error: "request_not_found" });
      }
      return json(200, { ok: true, same_cleaner_reviewed: true });
    }

    if (action === "invite_next_visit") {
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok || !result.row) return json(503, { ok: false, error: "status_unavailable" });
      const visit = result.row;
      if (visit.status !== "paid") return json(409, { ok: false, error: "visit_not_complete" });
      const journal = await bookingEventsStrict(bookingId);
      if (!journal.ok) return json(503, { ok: false, error: "status_unavailable" });
      const prior = journal.events.find((event) => event.event === "next_visit_invitation_sent");
      if (prior && Date.now() - Date.parse(prior.created_at) < 24 * 3600 * 1000) return json(200, { ok: true, email_sent: true, already_sent: true });
      const sent = await sendShortClientEmail({ secretKey: STRIPE_SECRET_KEY, bookingId, customer: { email: visit.client_email ?? "", name: visit.client_name ?? "" }, subject: "Ready for your next clean? — Gatehouse Home Cleaning", heading: "Arrange your next visit", lines: ["Check the price and choose a date. There’s no charge to request a visit.", "We’ll confirm your date, arrival window and cleaner by email."], buttonLabel: "Check price & dates", buttonUrl: `${gatehouseSiteOrigin()}/quote?service=standard&frequency=every2weeks` });
      if (sent) await logEvent(visit.id, bookingId, "owner", "next_visit_invitation_sent");
      else await logEvent(visit.id, bookingId, "owner", "notification_email_failed", { kind: "next_visit_invitation" });
      return json(200, { ok: true, email_sent: sent });
    }

    if (action === "set_test_booking") {
      if (parsed.data.is_test === undefined) return json(400, { ok: false, error: "invalid_request" });
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok) return json(503, { ok: false, error: "db_unreadable" });
      if (!result.row) return json(404, { ok: false, error: "booking_not_found" });
      const saved = await dbUpdateCount("gh_visits", `id=eq.${result.row.id}`, { is_test: parsed.data.is_test });
      return json(saved === 1 ? 200 : 503, { ok: saved === 1, ...(saved !== 1 ? { error: "test_flag_not_saved" } : {}) });
    }
    if (action === "resend_status_email") {
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok || !result.row) return json(503, { ok: false, error: "status_unavailable" });
      const visit = result.row;
      const sent = await sendShortClientEmail({ secretKey: STRIPE_SECRET_KEY, bookingId, customer: { email: visit.client_email ?? "", name: visit.client_name ?? "" }, subject: "Your visit update — Gatehouse Home Cleaning", heading: visit.status === "cancelled" ? "Your visit is cancelled" : "Your visit update", lines: [visit.status === "cancelled" ? "This visit is cancelled. View your visit page for the cancellation details." : "Open your visit page for the latest confirmed status, date and payment details."], buttonLabel: "Your visit" });
      await logEvent(visit.id, bookingId, "owner", sent ? "notification_email_sent" : "notification_email_failed", { kind: "status_update" });
      return json(200, { ok: true, email_sent: sent });
    }

    if (action === "resend_owner_notification") {
      // Explicit owner retry of the new-request notification. It never
      // changes the booking itself: one call sends at most one email,
      // and only when no `owner_notification` is journaled for the visit
      // yet. The creation path (send-contact-email) journals
      // owner_notification on success and owner_notification_failed on
      // failure; a visit whose notification failed — or one created
      // before that journaling existed — can be re-sent from /owner. A
      // cancelled visit has nothing to notify about.
      //
      // Runs BEFORE the shared customer resolution below on purpose:
      // a quote that never got a card has no Stripe customer, and the
      // common path would 404 before this action ran.
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok) return json(502, { ok: false, error: "db_unreadable" });
      if (!result.row) return json(404, { ok: false, error: "booking_not_found" });
      const visit = result.row;
      if (visit.status === "cancelled") {
        return json(409, { ok: false, error: "invalid_transition", status: visit.status });
      }
      const journal = await bookingEventsStrict(bookingId);
      if (!journal.ok) return json(503, { ok: false, error: "status_unavailable" });
      if (journal.events.some((e) => e.event === "owner_notification")) {
        return json(200, { ok: true, email_sent: false, already: true });
      }
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      let emailSent = false;
      let failure = "provider_error";
      if (!RESEND_API_KEY) {
        failure = "unconfigured";
      } else {
        const phone = await loadClientPhone(visit.id);
        const body = ownerRequestEmailBody({
          visitId: visit.id,
          name: visit.client_name ?? "",
          email: visit.client_email ?? "",
          phone: phone ?? undefined,
          service: visit.service ?? "",
          date: visit.checklist?.arrival_request?.date ?? visit.visit_date ?? "",
          preference: visit.checklist?.arrival_request && arrivalLabel(visit.checklist.arrival_request.choice),
          window: visit.checklist?.arrival_request ? undefined : visit.window ?? "",
          address: visit.address ?? "",
          amountCents: visit.amount_cents ?? null,
          bookingId,
          isTest: visit.is_test ?? false,
          scopeReview: journal.events.some((e) => e.event === "scope_review"),
          needsCustomQuote: visit.amount_cents == null || visit.amount_cents <= 0,
        });
        try {
          const resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${RESEND_API_KEY}`,
              "Content-Type": "application/json",
              "Idempotency-Key": `owner-resend/${bookingId}`,
            },
            body: JSON.stringify({
              from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
              to: [ownerNotificationEmail()],
              subject: body.subject,
              text: body.text,
              html: body.html,
            }),
            signal: AbortSignal.timeout(15000),
          });
          emailSent = resp.ok;
          if (!resp.ok) {
            logErr("resend_owner_notification", `provider ${resp.status}`);
            failure = `provider_${resp.status}`;
          }
        } catch (err) {
          logErr("resend_owner_notification", err);
          failure = err instanceof Error ? err.message : String(err);
        }
      }
      await logEvent(visit.id, bookingId, "owner", emailSent ? "owner_notification" : "owner_notification_failed", emailSent ? {} : { error: failure });
      log("resend_owner_notification", { booking: bookingId, emailSent });
      return json(200, { ok: true, email_sent: emailSent });
    }

    // Owner-only repair for contacts lost by older booking versions.
    if (action === "set_client_phone") {
      const phone = normalizeClientPhone(parsed.data.client_phone);
      if (!phone) return json(400, { ok: false, error: "invalid_phone" });
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok) return json(502, { ok: false, error: "db_unreadable" });
      if (!result.row) return json(404, { ok: false, error: "booking_not_found" });
      if (result.row.checklist?.email_only) return json(409, { ok: false, error: "email_only" });
      const saved = await dbInsert("gh_events", { visit_id: result.row.id, booking_id: bookingId, actor: "owner", event: "client_contact", detail: { phone } });
      if (!saved) return json(503, { ok: false, error: "contact_save_failed" });
      return json(200, { ok: true });
    }

    // Older owner screens do not say who requested cancellation. Only an
    // explicit client request can establish a late fee.
    if (action === "owner_cancel") {
      const result = await latestBookingRowStrict(bookingId);
      if (!result.ok) return json(503, { ok: false, error: "db_unreadable" });
      const visit = result.row;
      if (!visit) return json(404, { ok: false, error: "booking_not_found" });
      const rowStatus = visit.status ?? "";
      if (rowStatus === "cancelled") return json(409, { ok: false, error: "already_cancelled" });
      if (rowStatus === "paid") return json(409, { ok: false, error: "already_paid" });
      if (rowStatus === "refunded") return json(409, { ok: false, error: "already_refunded" });
      if (reportSubmitted(visit)) return json(409, { ok: false, error: "report_locked" });
      if (visit.report_status === "sent" || visit.report_sent_at) {
        return json(409, { ok: false, error: "report_already_sent" });
      }
      if (cleaningStarted(visit)) return json(409, { ok: false, error: "cleaning_started" });
      const schedule = await loadCancellationJournal(visit.id);
      if (!schedule.ok) return json(503, { ok: false, error: "db_unreadable" });
      const requestedBy = parsed.data.cancellation_requested_by ?? "unspecified";
      const noEntry = parsed.data.entry_unconfirmed === true;
      if (noEntry && requestedBy !== "gatehouse") return json(409, { ok: false, error: "invalid_transition" });
      const { confirmed, feeCents: clientFee, review } = cancellationForVisit(activeVisitConfirmation(schedule.rows), visit, Date.now(), freeCancellation(visit.checklist, schedule.rows, visit.id));
      const fee = requestedBy === "client" ? clientFee : 0;
      const expected = parsed.data.expected_fee_cents;
      if (fee > (expected ?? 0)) {
        return json(409, { ok: false, error: "cancellation_fee_changed", cancel_fee_cents: fee });
      }
      const changed = await dbUpdateCount(
        "gh_visits",
        scheduleSnapshotMatch(visit),
        { status: "cancelled" },
      );
      if (changed !== 1) {
        // M11: the conditional update lost a race — another cancel
        // already moved the row (or the DB failed). Re-read the row
        // and report the CURRENT state instead of a confusing 503:
        // an already-cancelled visit is an idempotent cancel (200),
        // not an error, and the loser must not re-journal, re-sync
        // Stripe or re-email — the winner owns those side effects.
        // Only a row that is still cancellable (a real DB failure)
        // keeps the 503.
        const reread = await latestBookingRowStrict(bookingId);
        if (!reread.ok) return json(503, { ok: false, error: "db_unreadable" });
        const current = reread.row;
        if (!current) return json(404, { ok: false, error: "booking_not_found" });
        const currentStatus = current.status ?? "";
        if (currentStatus === "cancelled") {
          // The other caller may have cancelled for a different reason.
          // A fee is known only after that caller writes the journal.
          const journal = await loadCancellationJournal(visit.id);
          const cancelledEv = journal.ok ? latestEvent(journal.rows, "visit_cancelled") : null;
          const recordedFee = cancelledEv?.detail?.["fee_cents"];
          const settledFee = typeof recordedFee === "number" ? recordedFee : null;
          log("owner_cancel", { booking: bookingId, fee_cents: settledFee, already_cancelled: true });
          return json(200, { ok: true, already_cancelled: true, fee_cents: settledFee, email_sent: false });
        }
        if (currentStatus === "paid") return json(409, { ok: false, error: "already_paid" });
        if (currentStatus === "refunded") return json(409, { ok: false, error: "already_refunded" });
        if (changed === 0 && (rowStatus !== currentStatus || visit.updated_at !== current.updated_at)) {
          const history = await loadCancellationJournal(current.id);
          if (!history.ok) return json(503, { ok: false, error: "db_unreadable" });
          const fresh = cancellationForVisit(activeVisitConfirmation(history.rows), current, Date.now(), freeCancellation(current.checklist, history.rows, current.id));
          if (requestedBy === "client" && fresh.feeCents > (expected ?? 0)) {
            return json(409, { ok: false, error: "cancellation_fee_changed", cancel_fee_cents: fresh.feeCents });
          }
          return json(409, { ok: false, error: "visit_state_changed" });
        }
        return json(503, { ok: false, error: "cancellation_not_saved" });
      }
      const journaled = await logEventStrict(visit.id, bookingId, "owner", "visit_cancelled", { scope: "once", requested_by: requestedBy, ...(noEntry ? { entry_unconfirmed: true } : {}), fee_cents: fee, ...(review && requestedBy === "client" ? { review_arrival_window: true } : {}), confirmed_at_cancellation: confirmed });
      if (!journaled) {
        await dbUpdateCount("gh_visits", `id=eq.${visit.id}&status=eq.cancelled`, { status: rowStatus });
        return json(503, { ok: false, error: "cancellation_not_saved" });
      }
      const accessDeleted = await deleteAccess(visit.id);
      await logEvent(visit.id, bookingId, "owner", accessDeleted ? "entry_revoked" : "entry_revoke_failed");
      // Best-effort mirrors: the row + journal above are the durable
      // record; a missing Stripe customer (or a failed sync/email)
      // must not fail a cancel that already happened.
      let emailSent = false;
      try {
        const cust = (await findCustomerByBooking(STRIPE_SECRET_KEY, bookingId))
          ?? (visit.client_email ? await findCustomerByEmail(STRIPE_SECRET_KEY, visit.client_email, bookingId) : null);
        if (cust) {
          await stripePost(STRIPE_SECRET_KEY, `/customers/${cust.id}`, {
            "metadata[gh_state]": "cancelled",
            "metadata[gh_cancel_scope]": "once",
            "metadata[gh_cancel_fee_cents]": String(fee),
            "metadata[gh_cancelled_at]": new Date().toISOString(),
          });
        }
        if (visit.client_email) {
          emailSent = await sendShortClientEmail({
            secretKey: STRIPE_SECRET_KEY, bookingId,
            customer: { email: visit.client_email, name: visit.client_name ?? "" },
            subject: "Your visit is cancelled — Gatehouse Home Cleaning",
            heading: "Your visit is cancelled",
            lines: [
              noEntry ? "Gatehouse cancelled this visit because we couldn’t confirm entry before your cleaner needed to leave. The cleaner did not travel to your home."
                : requestedBy === "gatehouse" ? "Gatehouse cancelled this visit."
                : requestedBy === "client" ? "We cancelled this visit at your request." : "This visit has been cancelled.",
              fee > 0
                ? "The $25 late-cancellation fee applies because you cancelled less than 48 hours before your confirmed arrival window."
                : "No fee applies to this cancellation.",
            ],
            buttonLabel: "Your visit",
          });
        }
      } catch { /* best-effort: the cancel itself already stands */ }
      log("owner_cancel", { booking: bookingId, fee_cents: fee });
      return json(200, { ok: true, fee_cents: fee, email_sent: emailSent });
    }

    if (action === "cleaner_link") {
      // Issue (or rotate) the cleaner's token link for this booking's
      // current visit. The owner passes the raw link to the cleaner out
      // of band (e.g. WhatsApp). Prefer a v2 reusable link; when the
      // server secret or the v2 columns are missing, fall back to the
      // legacy random link so the action never breaks pre-migration.
      // This is the ONLY path that replaces a link — reading a visit
      // never rotates anything.
      if (!dbConfigured()) {
        return json(501, { ok: false, error: "db_not_configured" });
      }
      const existing = await latestBookingRowStrict<VisitRowLite>(bookingId);
      if (!existing.ok) return json(502, { ok: false, error: "db_unreadable" });
      let visit = existing.row;
      if (assignmentChanged(visit, parsed.data)) return json(409, { ok: false, error: "visit_state_changed" });
      // MB-24 (DA-41): a row created here has a PROVISIONAL scope.
      // The real dimensions (bedrooms / full baths / half baths /
      // extra zones) are not stored anywhere for a Stripe-only
      // booking: Stripe customer metadata carries only gh_service,
      // gh_first_price_cents and state (see api/create-checkout-
      // session.ts), and the quote inputs live only in the gh_visits
      // row send-contact-email creates — which does not exist yet
      // here. Reading dimensions from metadata is therefore
      // impossible; instead the default scope is marked provisional
      // (journal event + response flag) so the owner — and the
      // cleaner, via the M1 scope lock — knows it is a guess, not
      // the booking's scope. The checklist itself stays the same
      // default buildWorkRooms call.
      let scopeProvisional = false;
      if (!visit) {
        // Only a Stripe-only booking needs billing data to backfill a visit.
        const customer = await findCustomerByBooking(STRIPE_SECRET_KEY, bookingId);
        if (!customer) return json(404, { ok: false, error: "booking_not_found" });
        const meta = customer.metadata;
        scopeProvisional = true;
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        // Insert-or-read (same rule as send-contact): a concurrent
        // cleaner_link must never merge-overwrite an existing row.
        const created = await dbInsert<VisitRowLite & { id: string }>(
          "gh_visits",
          {
            booking_id: bookingId,
            visit_no: 1,
            stripe_customer_id: customer.id,
            client_name: typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : null,
            client_email: typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : null,
            service: meta["gh_service"] ?? null,
            amount_cents: parseInt(meta["gh_first_price_cents"] ?? "", 10) || null,
            cleaner_name: meta["gh_cleaner_name"] ?? null,
            // One checklist source: the same buildWorkRooms the quote
            // flow uses (public task labels). PROVISIONAL here — no
            // dimensions are stored in the booking metadata, so this
            // is the standard scope (Kitchen, Bathrooms, Bedrooms,
            // Living room); deep / move-in-out add the extra tasks.
            // See scopeProvisional above.
            checklist: { rooms: buildWorkRooms({ deep: /deep|move-in/i.test(meta["gh_service"] ?? "") }) },
            status: "scheduled",
          },
        );
        visit = created ?? (await latestVisit(bookingId));
        // L2: close the check-then-act race — two concurrent cleaner_link
        // calls for a Stripe-only booking can both see "no visit" and
        // both insert a visit_no-1 row. Re-check: if an earlier row for
        // this booking exists, drop ours and issue the link on it (no
        // journal events or emails exist for our row yet). A failed
        // re-check fails open: the row already exists and the link must
        // still be issued.
        if (created) {
          const recheck = await dbSelectStrict<VisitRowLite & { id: string; created_at?: string }>(
            "gh_visits",
            `booking_id=eq.${encodeURIComponent(bookingId)}&order=created_at.asc&limit=2`,
          );
          if (recheck.ok && recheck.rows.length > 1) {
            const other = recheck.rows.find((r) => r.id !== created.id);
            if (other) {
              await dbDelete("gh_visits", `id=eq.${created.id}`);
              log("booking_duplicate_race", { kept: other.id, dropped: created.id });
              visit = other;
            }
          }
        }
        if (!visit) return json(502, { ok: false, error: "db_error" });
      }
      if (scopeProvisional) {
        await logEvent(visit.id, bookingId, "owner", "cleaner_link_scope_provisional", {
          reason: "no_dimensions_in_stripe_metadata",
        });
      }
      const v2 = mintV2Link(visit.id, visit.visit_date);
      const partner = activePartner(visit);
      if (partner || parsed.data.expected_cleaner_id !== undefined) {
        if (!v2) return json(503, { ok: false, error: "reusable_unavailable" });
        const written = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(visit), v2Fields(v2));
        if (written !== 1) return json(written < 0 ? 502 : 409, { ok: false, error: written < 0 ? "db_error" : "visit_state_changed" });
        await logEvent(visit.id, bookingId, "owner", "cleaner_link_issued", { expires: v2.expires, version: "v2" });
        return json(200, { ok: true, url: v2.url, expires: v2.expires, reusable: true,
          ...partnerFields(v2, partner),
          ...(scopeProvisional ? { scope_provisional: true } : {}) });
      }
      if (v2 && (await writeV2Link(visit.id, v2))) {
        await logEvent(visit.id, bookingId, "owner", "cleaner_link_issued", { expires: v2.expires, version: "v2" });
        log("cleaner_link", { booking: bookingId, expires: v2.expires, version: "v2" });
        return json(200, { ok: true, url: v2.url, expires: v2.expires, reusable: true, ...(scopeProvisional ? { scope_provisional: true } : {}) });
      }
      const leg = mintLegacyLink(visit.visit_date);
      const okUpd = await dbUpdate("gh_visits", `id=eq.${visit.id}`, {
        cleaner_token_hash: hashToken(leg.token),
        cleaner_token_expires: leg.expires,
      });
      if (!okUpd) return json(502, { ok: false, error: "db_error" });
      await clearV2Fields(visit.id);
      await logEvent(visit.id, bookingId, "owner", "cleaner_link_issued", { expires: leg.expires, version: "legacy" });
      log("cleaner_link", { booking: bookingId, expires: leg.expires, version: "legacy" });
      return json(200, { ok: true, url: leg.url, expires: leg.expires, reusable: false, ...(scopeProvisional ? { scope_provisional: true } : {}) });
    }

    if (action === "get_cleaner_link") {
      // Re-fetch the CURRENT reusable (v2) link for the owner panel.
      // Read-only by construction: no new issuance, no expiry/hash/
      // opened_at change, no event, no-store response. Anything that is
      // not a live v2 link (legacy token, missing secret, hash mismatch,
      // expired) is reported as such — the panel then offers the
      // explicit Replace/Create path instead of silently rotating.
      if (!dbConfigured()) {
        return json(501, { ok: false, error: "db_not_configured" });
      }
      const existing = await latestBookingRowStrict<CleanerRow>(bookingId);
      if (!existing.ok) return json(502, { ok: false, error: "db_unreadable" });
      const visit = existing.row;
      if (!visit) return json(404, { ok: false, error: "visit_not_found" });
      if (assignmentChanged(visit, parsed.data)) return json(409, { ok: false, error: "visit_state_changed" });
      if (
        visit.cleaner_link_version !== "v2" ||
        typeof visit.cleaner_link_issuance !== "string" ||
        !visit.cleaner_link_issuance ||
        typeof visit.cleaner_token_hash !== "string" ||
        !visit.cleaner_token_hash
      ) {
        return json(409, { ok: false, error: "link_not_reusable" });
      }
      if (!cleanerSecret()) {
        return json(503, { ok: false, error: "reusable_unavailable" });
      }
      const recomputed = recomputeV2Link(visit);
      if (!recomputed) {
        // Either the stored hash no longer matches the v2 derivation
        // (e.g. a legacy link overwrote it) or the link expired. An
        // expired link must NOT come back to life on a plain read.
        const expires = typeof visit.cleaner_token_expires === "string" ? visit.cleaner_token_expires : null;
        if (expires && Date.parse(expires) < Date.now()) {
          return json(410, { ok: false, error: "link_expired" });
        }
        return json(409, { ok: false, error: "link_not_reusable" });
      }
      res.setHeader("Cache-Control", "no-store");
      log("get_cleaner_link", { booking: bookingId });
      const partner = activePartner(visit);
      return json(200, { ok: true, url: recomputed.url, expires: recomputed.expires, reusable: true,
        ...partnerFields(recomputed, partner) });
    }

    // C12: revoke the cleaner's link WITHOUT rotating it. Revoke is
    // not rotation: no new issuance, no new expiry — the stored hash,
    // issuance and expiry are cleared, so the current token (v2 or
    // legacy) stops resolving at once. DB-only, like owner_cancel:
    // it runs before the Stripe-customer lookup, so a booking with
    // no Stripe customer can still have its link revoked. Idempotent:
    // revoking an already-revoked (or never-issued) link succeeds
    // with revoked: false.
    if (action === "revoke_cleaner_link") {
      if (!dbConfigured()) {
        return json(501, { ok: false, error: "db_not_configured" });
      }
      const visit = (await latestVisit(bookingId)) as CleanerRow | null;
      if (!visit) return json(404, { ok: false, error: "visit_not_found" });
      if (assignmentChanged(visit, parsed.data)) return json(409, { ok: false, error: "visit_state_changed" });
      const hadLink = Boolean(visit.cleaner_token_hash ?? visit.cleaner_link_issuance);
      const cleared = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(visit), {
        cleaner_token_hash: null,
        cleaner_token_expires: null,
        cleaner_link_version: null,
        cleaner_link_issuance: null,
      });
      if (cleared === 0) return json(409, { ok: false, error: "visit_state_changed" });
      if (cleared !== 1) return json(502, { ok: false, error: "db_error" });
      await logEvent(visit.id, bookingId, "owner", "cleaner_link_revoked", { had_link: hadLink });
      log("revoke_cleaner_link", { booking: bookingId, had_link: hadLink });
      return json(200, { ok: true, revoked: hadLink });
    }

    // Owner deletes a visit permanently: the visit row(s), its journal,
    // its report photos (DB rows + the private bucket objects) and its
    // entry arrangement. DB-only, like owner_cancel / revoke_cleaner_link:
    // it runs before the Stripe-customer lookup and never calls Stripe —
    // payments, customers and payouts stay exactly as they are. The
    // cleaner link dies with the visit row (it is derived from the row's
    // token/issuance columns, not a separate record). Idempotent:
    // deleting an already-deleted visit succeeds with deleted: false.
    if (action === "delete_visit") {
      if (!dbConfigured()) {
        return json(501, { ok: false, error: "db_not_configured" });
      }
      const latest = await latestBookingRowStrict(bookingId);
      if (!latest.ok) return json(503, { ok: false, error: "db_unreadable" });
      if (!latest.row) {
        return json(200, { ok: true, booking_id: bookingId, deleted: false, already_deleted: true, visit_ids: [], photos_removed: 0, photos_storage_failed: 0, events_deleted: 0 });
      }
      // Task 4 (12.11.2026): a paid or disputed visit is evidence, not
      // clutter. Deleting it would erase the report photos, the entry
      // arrangement and the whole journal — the exact record a chargeback
      // or a re-clean dispute needs. Refuse while ANY visit of the
      // booking is paid/refunded, has an open issue, or ever had one.
      // A requested/confirmed visit with no payment and no complaint
      // stays deletable (test bookings, duplicates).
      const all = await dbSelectStrict<{ id: string; status: string | null; issue_open: boolean | null; issue_ever: boolean | null; fee_status: string | null; fee_intent_id: string | null }>(
        "gh_visits",
        `select=id,status,issue_open,issue_ever,fee_status,fee_intent_id&booking_id=eq.${encodeURIComponent(bookingId)}&order=visit_no.desc`,
      );
      if (!all.ok) return json(503, { ok: false, error: "db_unreadable" });
      const visitIds = all.rows.map((r) => r.id).filter(Boolean);
      if (visitIds.length === 0) {
        return json(200, { ok: true, booking_id: bookingId, deleted: false, already_deleted: true, visit_ids: [], photos_removed: 0, photos_storage_failed: 0, events_deleted: 0 });
      }
      // G3: a visit with ANY payment is evidence, not clutter — paid,
      // refunded, a charge in flight, or a fee that was paid, is in
      // flight, or even has a recorded intent. Deleting it would erase
      // the report photos, the entry arrangement and the whole journal
      // — the exact record a chargeback, a duplicate-charge claim or a
      // re-clean dispute needs. Only unpaid, uncharged visits delete.
      const protectedVisit = all.rows.find(
        (r) =>
          r.status === "paid" ||
          r.status === "refunded" ||
          r.status === "payment_pending" ||
          r.issue_open === true ||
          r.issue_ever === true ||
          r.fee_status === "fee_paid" ||
          r.fee_status === "fee_pending" ||
          (r.fee_intent_id ?? "") !== "",
      );
      if (protectedVisit) {
        const reason =
          protectedVisit.status === "paid" || protectedVisit.status === "refunded"
            ? protectedVisit.status
            : protectedVisit.status === "payment_pending"
              ? "payment_pending"
              : protectedVisit.issue_open === true
                ? "issue_open"
                : protectedVisit.issue_ever === true
                  ? "issue_ever"
                  : protectedVisit.fee_status === "fee_paid"
                    ? "fee_paid"
                    : protectedVisit.fee_status === "fee_pending"
                      ? "fee_pending"
                      : "fee_intent";
        return json(409, {
          ok: false,
          error: "visit_protected",
          reason,
          visit_id: protectedVisit.id,
          message: "This visit is paid or has a complaint history, so its visit record and journal cannot be deleted. Photos still follow the 90-day retention policy.",
        });
      }
      // G3: the row can lag the money — a payment the webhook journaled
      // (cleaning payment_succeeded, fee_charged / cancellation_fee_paid)
      // while the row update failed still counts as a payment record.
      // The journal is the authority here, so a paid visit whose row
      // never flipped to paid still cannot be deleted.
      const journal = await bookingEventsStrict(bookingId);
      if (!journal.ok) return json(503, { ok: false, error: "db_unreadable" });
      const paymentEvent = journal.events.find((e) =>
        e.event === "payment_succeeded" || e.event === "fee_charged" || e.event === "cancellation_fee_paid",
      );
      if (paymentEvent) {
        return json(409, {
          ok: false,
          error: "visit_protected",
          reason: "payment_record",
          visit_id: visitIds[0] ?? null,
          message: "This visit has a payment record in its journal, so its visit record and journal cannot be deleted. Photos still follow the 90-day retention policy.",
        });
      }
      // Report photos first: remove the bucket objects, then the rows.
      // A storage failure is reported, not fatal — the object is
      // unreferenced once the visit row is gone (no signed URL can be
      // minted for it), but the caller must know it survived.
      let photosRemoved = 0;
      let photosStorageFailed = 0;
      for (const visitId of visitIds) {
        const photos = await dbSelectStrict<{ id: string; storage_path: string }>(
          "gh_photos",
          `visit_id=eq.${encodeURIComponent(visitId)}`,
        );
        if (!photos.ok) return json(502, { ok: false, error: "db_error" });
        for (const photo of photos.rows) {
          const removed = await storageRemove(photo.storage_path);
          if (removed) photosRemoved++;
          else photosStorageFailed++;
        }
        const photosGone = await dbDeleteCount("gh_photos", `visit_id=eq.${encodeURIComponent(visitId)}`);
        if (photosGone < 0) return json(502, { ok: false, error: "db_error" });
        // Entry arrangement (secret included) — verified delete.
        const accessGone = await deleteAccess(visitId);
        if (!accessGone) return json(502, { ok: false, error: "db_error" });
      }
      // Journal for the whole booking, then the visit row(s) last —
      // verified, so a failure here leaves the visit in place and the
      // caller can retry (the cleanup above is idempotent).
      const eventsGone = await dbDeleteCount("gh_events", `booking_id=eq.${encodeURIComponent(bookingId)}`);
      if (eventsGone < 0) return json(502, { ok: false, error: "db_error" });
      const visitsGone = await dbDeleteCount("gh_visits", `booking_id=eq.${encodeURIComponent(bookingId)}`);
      if (visitsGone < 0) return json(502, { ok: false, error: "db_error" });
      if (visitsGone === 0) {
        return json(200, { ok: true, booking_id: bookingId, deleted: false, already_deleted: true, visit_ids: visitIds, photos_removed: photosRemoved, photos_storage_failed: photosStorageFailed, events_deleted: eventsGone });
      }
      log("delete_visit", { booking: bookingId, visits: visitsGone, photos: photosRemoved, photos_storage_failed: photosStorageFailed, events: eventsGone });
      return json(200, {
        ok: true,
        booking_id: bookingId,
        deleted: true,
        visit_ids: visitIds,
        photos_removed: photosRemoved,
        photos_storage_failed: photosStorageFailed,
        events_deleted: eventsGone,
      });
    }

    if (action === "resolve_cleaner_concern") {
      const visit = await latestVisit(bookingId);
      const details = visit?.checklist;
      const concern = details?.concerns?.find((c) => c.id === parsed.data.concern_id);
      const decision = parsed.data.note?.trim();
      if (!visit || !details || !concern) return json(404, { ok: false, error: "concern_not_found" });
      if (!decision) return json(400, { ok: false, error: "decision_required" });
      if (concern.decision) return json(200, { ok: true, already: true });
      const guard = visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : "";
      const changed = await dbUpdateCount("gh_visits",
        `id=eq.${visit.id}&report_status=in.(none,draft,returned)&status=neq.cancelled${guard}`,
        { checklist: { ...details, concerns: details.concerns!.map((c) => c.id === concern.id ? { ...c, decision } : c) } });
      if (changed !== 1) return json(changed < 0 ? 502 : 409, { ok: false, error: changed < 0 ? "db_error" : "report_state_changed" });
      await logEvent(visit.id, bookingId, "owner", "cleaner_concern_resolved", { id: concern.id, room: concern.room });
      return json(200, { ok: true });
    }

    const boundCustomer = await findCustomerByBooking(STRIPE_SECRET_KEY, bookingId);
    const rowRes = await latestBookingRowStrict(bookingId);
    if (!rowRes.ok) {
      logErr("lookup", "visit row unreadable");
      return json(502, { ok: false, error: "db_unreadable" });
    }
    const row = rowRes.row;
    if (["assign_confirm", "set_cleaner", "confirm"].includes(action) && assignmentChanged(row, parsed.data)) {
      return json(409, { ok: false, error: "visit_state_changed" });
    }
    let events: BookingEvent[] = [];
    if (row) {
      const evRes = await bookingEventsStrict(bookingId);
      if (!evRes.ok) {
        logErr("lookup", "visit journal unreadable");
        return json(502, { ok: false, error: "db_unreadable" });
      }
      events = evRes.events;
      if (events.length >= 60 && ["confirm", "assign_confirm", "resend_confirmation"].includes(action) && !freeCancellation(row.checklist, events, row.id)) {
        const journal = await loadCancellationJournal(row.id);
        if (!journal.ok) return json(502, { ok: false, error: "db_unreadable" });
        events.push(...journal.rows.filter(e => e.event === "visit_created"));
      }
      if (action === "status" && events.length >= 60) {
        // The activity feed can push a card change or payment outside its window.
        const history = await dbSelectStrict<BookingEvent>("gh_events",
          `booking_id=eq.${encodeURIComponent(bookingId)}&event=in.(card_confirmed,payment_failed,payment_requires_action,payment_unknown,payment_succeeded,payment_processing)&order=created_at.desc,id.desc`);
        if (!history.ok) return json(502, { ok: false, error: "db_unreadable" });
        events = [...history.rows, ...events].sort((a, b) => b.created_at.localeCompare(a.created_at));
      }
      if (parsed.data.reclean_date && (action === "resolve" || action === "issue_arrange_reclean") && events.length >= 60) {
        // The general timeline is capped. Retrieve missing policy anchors directly on long bookings.
        for (const event of ["visit_created", "issue_opened"]) {
          if (latestEvent(events, event)) continue;
          const history = await dbSelectStrict<BookingEvent>("gh_events",
            `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.${event}&order=created_at.desc&limit=1`);
          if (!history.ok) return json(502, { ok: false, error: "db_unreadable" });
          events.push(...history.rows);
        }
      }
    }
    let customer = boundCustomer;
    // C13: the visit row's own stripe_customer_id, where present, is
    // the strongest binding — resolve it directly and verify its
    // email, before falling back to the email search.
    if (!customer && row?.stripe_customer_id && row.client_email) {
      const byRow = await resolveCustomerByRowId(
        (id) => stripeGet(STRIPE_SECRET_KEY, `/customers/${encodeURIComponent(id)}`),
        row.stripe_customer_id, row.client_email,
      );
      if (byRow) customer = { id: byRow.id, metadata: byRow.metadata ?? {}, email: byRow.email, name: byRow.name };
    }
    if (!customer && row?.client_email) {
      customer = await findCustomerByEmail(STRIPE_SECRET_KEY, row.client_email, bookingId);
    }
    // B4: a booking with no Stripe customer at all (Kate 86548240)
    // must still answer status/client_link from its own visit row —
    // the row carries the email and name the client link needs, and
    // the payment state is "no card can be charged", not "not found".
    // Every other action keeps the 404: without a customer there is
    // nothing to charge, detach, or sync.
    if (!customer && row && (action === "status" || action === "client_link")) {
      if (action === "status") {
        const rowState = row.status === "cancelled" ? "cancelled"
          : row.status === "paid" ? "paid"
          : row.status === "refunded" ? "refunded"
          : row.report_status === "sent" ? "report_sent"
          : row.status ?? "requested";
        return json(200, {
          ok: true,
          booking_id: bookingId,
          state: rowState,
          issue_open: row.issue_open === true,
          payment_method: "none",
          booking_confirmed: events.some((e) => e.event === "visit_confirmed"),
          confirmed_date: "",
          confirmed_window: "",
          no_stripe_customer: true,
          ops: {
            proposed_date: "",
            alt_dates: "",
            cleaner_name: row.cleaner_name ?? "",
            no_photo_zones: row.no_photo_zones ?? "",
            issue_room: "",
            issue_reason: "",
            issue_resolved_at: "",
            reclean_date: "",
            report_version: "",
            report_sent_at: row.report_sent_at ?? "",
            report_amount_cents: row.amount_cents != null ? String(row.amount_cents) : "",
            report_bounced: row.report_bounced === true,
            cancel_scope: "",
            cancel_fee_cents: "",
            fee_charged: false,
            last_payment: "",
            first_price_cents: row.amount_cents != null ? String(row.amount_cents) : "",
            recurring_price_cents: "",
          },
        });
      }
      // client_link from the row: same v2 token minting as the
      // customer-backed path below, with the row's own email/name.
      const email = row.client_email ?? "";
      const name = row.client_name ?? "";
      if (!email) return json(502, { ok: false, error: "no_client_email" });
      const token = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
        bid: bookingId, email, name, ts: Math.floor(Date.now() / 1000),
      });
      await logEvent(null, bookingId, "owner", "client_link_issued");
      return json(200, {
        ok: true,
        url: `${gatehouseSiteOrigin()}/visit?bt=${encodeURIComponent(token)}`,
        no_stripe_customer: true,
      });
    }
    if (!customer) {
      logErr("lookup", "booking not found");
      return json(404, { ok: false, error: "booking_not_found" });
    }
    const bound = Boolean(boundCustomer);
    if (row && (!bound || action === "status")) {
      try {
        await hydrateCustomerMeta(STRIPE_SECRET_KEY, customer, row, events, action !== "status");
      } catch {
        /* actions below re-check state before writing */
      }
    }
    // C9: keep the reconciled payment-method id — the status branch
    // resolves its brand/last4 from Stripe (or, for a paid booking
    // whose card is gone, from this booking's card_confirmed event).
    const confirmedPm = confirmedPaymentMethodId(events);
    let reconciledPm = "";
    try {
      if (action === "status" && confirmedPm) {
        // Read only. Never silently substitute another attached card for this booking.
        const cards = await listCustomerCards(STRIPE_SECRET_KEY, customer.id);
        if (cards.some(card => card.id === confirmedPm)) reconciledPm = confirmedPm;
      } else {
        reconciledPm = await reconcileCard(STRIPE_SECRET_KEY, customer, confirmedPm);
      }
    } catch {
      /* cached metadata still applies */
    }
    const meta = customer.metadata;
    const state = meta["gh_state"] ?? "unknown";
    const issueOpen = meta["gh_issue_open"] === "1";

    if (action === "status") {
      // Approval is consent, not the result of a bank attempt. Never persist
      // display-only states to the shared customer or use them to charge.
      let displayState = state;
      if (row && !["paid", "refunded", "cancelled", "issue_open"].includes(state)) {
        const attempt = events.find(e => ["payment_failed", "payment_requires_action", "payment_processing",
          "payment_succeeded", "payment_unknown"].includes(e.event)
          && (!row.report_sent_at || Date.parse(e.created_at) >= Date.parse(row.report_sent_at)));
        if (row.status === "payment_pending" || attempt?.event === "payment_processing") displayState = "payment_pending";
        else if (attempt && attempt.event !== "payment_succeeded") displayState = attempt.event;
      }
      // C9: the saved-card flag alone lies for paid bookings (the card
      // may have been detached after payment, so gh_payment_method is
      // empty while a card DID pay). Brand/last4 come from the live
      // Stripe card when one is on file, else from this booking's own
      // card_confirmed journal event — never from another booking's
      // shared metadata. payment_method stays "saved" for a paid
      // booking whose card_confirmed event proves a card paid it;
      // card_on_file is the live truth (a card is attached right now).
      let cardBrand = "";
      let cardLast4 = "";
      if (reconciledPm) {
        try {
          const pmRes = await stripeGet(
            STRIPE_SECRET_KEY,
            `/payment_methods/${encodeURIComponent(reconciledPm)}`,
          );
          const card = pmRes.data["card"] as { brand?: string; last4?: string } | undefined;
          if (card) {
            cardBrand = String(card.brand ?? "");
            cardLast4 = String(card.last4 ?? "");
          }
        } catch {
          /* journal fallback below */
        }
      }
      const confirmedCardEv = latestEvent(events, "card_confirmed");
      if (!cardBrand && typeof confirmedCardEv?.detail?.["brand"] === "string") {
        cardBrand = confirmedCardEv.detail["brand"];
      }
      if (!cardLast4 && typeof confirmedCardEv?.detail?.["last4"] === "string") {
        cardLast4 = confirmedCardEv.detail["last4"];
      }
      const isPaid = row?.status === "paid" || state === "paid";
      const paymentMethod =
        reconciledPm || (isPaid && confirmedCardEv) ? "saved" : "none";
      return json(200, {
        ok: true,
        booking_id: bookingId,
        state: displayState,
        issue_open: issueOpen,
        payment_method: paymentMethod,
        card_brand: cardBrand,
        card_last4: cardLast4,
        card_on_file: Boolean(reconciledPm),
        card_used_for_booking: Boolean(confirmedCardEv),
        booking_confirmed: meta["gh_booking_confirmed"] === "1",
        confirmed_date: meta["gh_confirmed_date"] ?? "",
        confirmed_window: meta["gh_confirmed_window"] ?? "",
        // Everything the operator needs to work the booking in one call:
        ops: {
          proposed_date: meta["gh_proposed_date"] ?? "",
          alt_dates: meta["gh_alt_dates"] ?? "",
          cleaner_name: meta["gh_cleaner_name"] ?? "",
          // access_notes intentionally absent: the legacy shared-
          // metadata channel is closed; entry lives in gh_visit_access.
          no_photo_zones: meta["gh_no_photo_zones"] ?? "",
          issue_room: meta["gh_issue_room"] ?? "",
          issue_reason: meta["gh_issue_reason"] ?? "",
          issue_resolved_at: meta["gh_issue_resolved_at"] ?? "",
          reclean_date: meta["gh_reclean_date"] ?? "",
          report_version: meta["gh_report_version"] ?? "",
          report_sent_at: meta["gh_report_sent_at"] ?? "",
          report_amount_cents: meta["gh_report_amount_cents"] ?? "",
          report_bounced: meta["gh_report_bounced"] === "1",
          cancel_scope: meta["gh_cancel_scope"] ?? "",
          cancel_fee_cents: meta["gh_cancel_fee_cents"] ?? "",
          fee_charged: meta["gh_fee_charged"] === "1",
          last_payment: meta["gh_last_payment"] ?? "",
          first_price_cents: meta["gh_first_price_cents"] ?? "",
          recurring_price_cents: meta["gh_recurring_price_cents"] ?? "",
        },
      });
    }

    if (action === "confirm") {
      // Owner confirms the visit date/window with the client. Confirmation
      // and email delivery are separate results: the saved record decides
      // success, the email only decides the notification status.
      const date = (parsed.data.confirmed_date ?? "").trim();
      const win = (parsed.data.confirmed_window ?? "").trim();
      if (!date) {
        return json(400, { ok: false, error: "confirmed_date_required" });
      }
      if (!win) {
        return json(400, { ok: false, error: "confirmed_window_required" });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json(400, { ok: false, error: "invalid_date" });
      }
      // MB-20 / LB-07 (DA-21): the regex alone accepts impossible
      // calendar dates ("2026-02-30", "2026-13-40") — and the old
      // string comparison below ("2026-13-40" > today) passed them
      // as future. A real calendar date is required.
      if (!Number.isFinite(visitDateStartNYMs(date))) {
        return json(400, { ok: false, error: "invalid_date" });
      }
      if (!validArrivalWindow(date, win)) return json(400, { ok: false, error: "confirmed_window_required" });
      const cleanerName = (row?.cleaner_name ?? meta["gh_cleaner_name"] ?? "").trim();
      if (!cleanerName) {
        return json(400, { ok: false, error: "cleaner_required" });
      }
      // Transition guard: confirmation is for requested visits, plus the
      // explicit repair of a visit whose report was submitted without
      // confirmation (the "Needs review" case). Cancelled/paid visits
      // never come back through confirm.
      const rowStatus = row?.status ?? "";
      if (rowStatus === "cancelled" || rowStatus === "paid" || rowStatus === "refunded") {
        return json(409, { ok: false, error: "invalid_transition", status: rowStatus });
      }
      const wasConfirmed = row
        ? await hasVisitConfirmed(row.id)
        : meta["gh_booking_confirmed"] === "1";
      const reportStatus = row?.report_status ?? "";
      const needsRepair = !wasConfirmed && (reportStatus === "submitted" || reportStatus === "sent");
      const repair = needsRepair && parsed.data.repair === true;
      if (needsRepair && !repair) {
        return json(409, { ok: false, error: "needs_review" });
      }
      // §7/§8: "already" is per-booking, from the visit ROW. The shared
      // Stripe customer metadata follows the LAST booking for the email,
      // so a metadata-only check wrongly suppresses the row update (and
      // the journal event) when a different booking for the same email is
      // confirmed with the same date/window. Row-less legacy bookings
      // keep the metadata check.
      const metaAlready =
        meta["gh_booking_confirmed"] === "1" &&
        meta["gh_confirmed_date"] === date &&
        (meta["gh_confirmed_window"] ?? "") === win;
      const already = row
        ? row.status === "confirmed" && row.visit_date === date && (row.window ?? "") === win
        : metaAlready;
      // P9: a visit whose report is already sent must never be
      // re-confirmed to a new date — the sent report would be orphaned
      // (status confirmed, report_status sent → chargeVisit blocks
      // forever with report_not_current; neither send_report nor a
      // re-submission can fix it). An exact repeat stays a no-op.
      if (cleaningStarted(row) && (row?.report_status === "draft" || row?.report_status === "returned")) return json(409, { ok: false, error: "cleaning_started" });
      if (wasConfirmed && reportSubmitted(row)) return json(409, { ok: false, error: "report_locked" });
      if (wasConfirmed && reportStatus === "sent" && !already) {
        return json(409, { ok: false, error: "report_already_sent" });
      }
      // G3: a NEW confirmation may not set a visit date in the past —
      // the date is compared with today in America/New_York, the same
      // clock the payment-date gate uses. Today itself is fine: a visit
      // happening today can still be confirmed. Exempt: an exact repeat
      // of the recorded confirmation (already) — an idempotent
      // re-confirm must not start failing once its date has passed —
      // and the explicit repair of a visit whose report was submitted
      // without confirmation, which by definition records the date of
      // a visit that already happened.
      if (!repair && !already && date < todayInNewYork(Date.now())) {
        return json(400, { ok: false, error: "confirmed_date_in_past", confirmed_date: date });
      }
      if (row && !repair && !already) {
        const partner = parseCleanerProfile(row.cleaner_profile).partner;
        if (partner && (!row.cleaner_id || !(await findRosterCleaner(row.cleaner_id))?.active || !(await findRosterCleaner(partner.id))?.active)) {
          return json(409, { ok: false, error: "cleaner_inactive" });
        }
        const problem = await assignmentProblem(row, row.cleaner_id, date, win, partner);
        if (problem) return json(problem === "db_error" ? 502 : 409, { ok: false, error: problem });
      }
      // Metadata refresh (idempotent): the client page reads confirmation
      // from metadata, and the shared customer record may currently carry
      // another booking's values.
      const syncConfirmation = () => stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_booking_confirmed]": "1",
        "metadata[gh_confirmed_date]": date,
        "metadata[gh_confirmed_window]": win,
      });
      if (already) {
        await syncConfirmation();
        // Repeating the same confirmation sends no second email.
        return json(200, {
          ok: true,
          booking_confirmed: true,
          confirmed_date: date,
          confirmed_window: win,
          email_sent: false,
          already_confirmed: true,
        });
      }
      // Save FIRST: never report success when the record did not persist.
      // Only EXISTING columns: gh_visits has no confirmed_date /
      // confirmed_window columns, and a PATCH naming one fails as a
      // whole. The confirmed date/window become the row's operative
      // visit_date / window; the requested date stays in the journal.
      // Report state is untouched: a repair confirmation keeps a
      // submitted report in review instead of silently dropping it.
      // MB-12 (DA-39): a failed link rotation is surfaced on the
      // response, not swallowed — declared before the row update so
      // the success return below can carry it.
      let linkRotationFailed = false;
      if (row) {
        const linkExpires = (row as unknown as CleanerRow).cleaner_token_expires ?? null;
        // A legacy fallback cannot authorize the second cleaner. When a
        // pair needs a longer lifetime, move both links with the date.
        const renewPair = linkExpires && activePartner(row) && !linkCoversDate(date, linkExpires);
        const teamLink = renewPair ? mintV2Link(row.id, date) : null;
        if (renewPair && !teamLink) return json(503, { ok: false, error: "reusable_unavailable" });
        const saved = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), {
          ...(teamLink ? v2Fields(teamLink) : {}),
          status: "confirmed",
          visit_date: date,
          window: win,
        });
        if (saved === 0) return json(409, { ok: false, error: "visit_state_changed" });
        if (saved < 0) {
          logErr("confirm", "visit row update failed");
          return json(502, { ok: false, error: "db_error" });
        }
        // H2: the cleaner link was minted from the OLD visit date — a
        // reschedule can leave it expiring before the visit. Rotate it
        // to the new date when a link exists and does not cover it.
        // MB-12 (DA-39): a failed rotation is surfaced, not swallowed —
        // the confirmation stands (the date was saved), but the owner
        // must know the cleaner link did not survive the move.
        if (teamLink) {
          await logEvent(row.id, bookingId, "owner", "cleaner_link_rotated", { reason: "visit_rescheduled", expires: teamLink.expires });
        } else if (linkExpires) {
          const rotated = await rotateCleanerLinkForDate(row.id, bookingId, date, linkExpires, "visit_rescheduled");
          if (rotated.status === "failed") {
            linkRotationFailed = true;
            await logEvent(row.id, bookingId, "owner", "cleaner_link_rotation_failed", { reason: rotated.reason, date });
          }
        }
      }
      // Email second: a failed send keeps the confirmation and surfaces
      // as notification status, never as a rolled-back confirmation.
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      await syncConfirmation();
      let confirmationId: string | null = null;
      if (RESEND_API_KEY) {
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
        const custEmail = contact.email;
        const custName = contact.name;
        if (custEmail) {
          const firstName = custName.trim().split(/\s+/)[0] || "there";
          const visitToken = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId,
            email: custEmail,
            name: custName,
            ts: Math.floor(Date.now() / 1000),
          });
          const cents = row?.amount_cents ?? parseInt(meta["gh_first_price_cents"] ?? "", 10);
          confirmationId = await sendConfirmationEmail({
          emailOnly: !!row?.checklist?.email_only,
          freeCancellation: freeCancellation(row?.checklist, events, row?.id),
            to: custEmail,
            firstName,
            date,
            win,
            service: row?.service ?? "",
            frequency: await loadBookingFrequency(bookingId, { events }),
            cleaner: cleanerName,
            cents: Number.isFinite(cents) && cents > 0 ? cents : null,
            visitLink: `${gatehouseSiteOrigin()}/visit?bt=${visitToken}`,
            entryMethod: (row as unknown as { entry_method?: string | null } | null)?.entry_method ?? null,
          });
        }
      }
      const emailSent = confirmationId !== null;
      if (row) {
        await logEvent(row.id, bookingId, "owner", "visit_confirmed", { date, ...arrivalWindowDetail(win), ...(repair ? { repair: true } : {}) });
        await logEvent(row.id, bookingId, "system", emailSent ? "confirmation_email_sent" : "confirmation_email_failed",
          confirmationId ? { email_id: confirmationId } : {});
      }
      log("confirm", { booking: bookingId, emailSent, already: false });
      return json(200, {
        ok: true,
        booking_confirmed: true,
        confirmed_date: date,
        confirmed_window: win,
        email_sent: emailSent,
        already_confirmed: false,
        ...(linkRotationFailed ? { cleaner_link_rotation_failed: true } : {}),
      });
    }

    if (action === "assign_confirm") {
      // One step: assign a roster cleaner AND confirm the visit. The
      // assignment runs on the roster's stable ID (never free text for a
      // new assignment), and the confirmation email carries the roster
      // cleaner's name. Repeat clicks with the same cleaner/date/window
      // are a no-op — no duplicate email, no link rotation.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      const cleanerId = (parsed.data.cleaner_id ?? "").trim();
      if (!cleanerId) return json(400, { ok: false, error: "cleaner_id_required" });
      const date = (parsed.data.confirmed_date ?? "").trim();
      const win = (parsed.data.confirmed_window ?? "").trim();
      if (!date) return json(400, { ok: false, error: "confirmed_date_required" });
      if (!win) return json(400, { ok: false, error: "confirmed_window_required" });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(400, { ok: false, error: "invalid_date" });
      // MB-20 / LB-07 (DA-21): the regex alone accepts impossible
      // calendar dates ("2026-02-30", "2026-13-40") — a real calendar
      // date is required (same rule as confirm).
      if (!Number.isFinite(visitDateStartNYMs(date))) return json(400, { ok: false, error: "invalid_date" });
      if (!validArrivalWindow(date, win)) return json(400, { ok: false, error: "confirmed_window_required" });
      const roster = await findRosterCleaner(cleanerId);
      if (!roster) return json(404, { ok: false, error: "cleaner_not_found" });
      if (!roster.active) return json(409, { ok: false, error: "cleaner_inactive" });
      const team = await teamAssignment(row, cleanerId, parsed.data.partner_id);
      if ("error" in team) return json(team.status, { ok: false, error: team.error });
      const { partner } = team;
      const name = teamName(roster.name, partner);
      const rowStatus = row.status ?? "";
      if (rowStatus === "cancelled" || rowStatus === "paid" || rowStatus === "refunded") {
        return json(409, { ok: false, error: "invalid_transition", status: rowStatus });
      }
      const wasConfirmed = await hasVisitConfirmed(row.id);
      const reportStatus = row.report_status ?? "";
      const needsRepair = !wasConfirmed && (reportStatus === "submitted" || reportStatus === "sent");
      const repair = needsRepair && parsed.data.repair === true;
      if (needsRepair && !repair) {
        return json(409, { ok: false, error: "needs_review" });
      }
      const prevCleaner = row.cleaner_name ?? "";
      const rowCleanerId = (row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null;
      // G4: a change of person is decided by the stable roster ID, not
      // the name — two roster cleaners can share a name, and the second
      // one must still revoke the first one's link. Rows minted before
      // cleaner_id existed fall back to the name comparison.
      const changed = Boolean(prevCleaner) && (team.changed || (rowCleanerId ? rowCleanerId !== cleanerId : prevCleaner !== name));
      const firstAssignment = !prevCleaner;
      const already =
        !team.changed && rowStatus === "confirmed" &&
        row.visit_date === date &&
        (row.window ?? "") === win &&
        (rowCleanerId === cleanerId || (!rowCleanerId && prevCleaner === name));
      // P9: a visit whose report is already sent must never be
      // re-confirmed to a new date — the sent report would be orphaned
      // (status confirmed, report_status sent → chargeVisit blocks
      // forever with report_not_current). An exact repeat stays a no-op.
      if (cleaningStarted(row) && (row?.report_status === "draft" || row?.report_status === "returned")) return json(409, { ok: false, error: "cleaning_started" });
      if (wasConfirmed && reportSubmitted(row)) return json(409, { ok: false, error: "report_locked" });
      if (wasConfirmed && reportStatus === "sent" && !already) {
        return json(409, { ok: false, error: "report_already_sent" });
      }
      // G3: same past-date rule as confirm — a NEW assignment may not
      // set a visit date in the past (today is fine). An exact repeat
      // of the recorded assignment and the explicit repair of a visit
      // whose report was submitted without confirmation are exempt, for
      // the same reasons as in confirm.
      if (!repair && !already && date < todayInNewYork(Date.now())) {
        return json(400, { ok: false, error: "confirmed_date_in_past", confirmed_date: date });
      }
      if (!repair && !already) {
        const problem = await assignmentProblem(row, cleanerId, date, win, partner);
        if (problem) return json(problem === "db_error" ? 502 : 409, { ok: false, error: problem });
      }
      // Metadata refresh (idempotent): the client page reads
      // confirmation from metadata, and the shared customer record may
      // currently carry another booking's values.
      const syncConfirmation = () => stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_booking_confirmed]": "1",
        "metadata[gh_confirmed_date]": date,
        "metadata[gh_confirmed_window]": win,
        "metadata[gh_cleaner_name]": name.slice(0, 80),
        "metadata[gh_cleaner_photo]": roster.photo_url ?? "",
      });
      if (already) {
        await syncConfirmation();
        return json(200, {
          ok: true,
          booking_confirmed: true,
          confirmed_date: date,
          confirmed_window: win,
          cleaner_id: cleanerId,
          cleaner_name: name,
          email_sent: false,
          already_confirmed: true,
        });
      }
      // The link and both identities must change together. A delayed link
      // write must never turn a replaced cleaner's URL into a valid one.
      const renewPair = team.changed || (partner && !linkCoversDate(date, (row as unknown as CleanerRow).cleaner_token_expires));
      const teamLink = renewPair ? mintV2Link(row.id, date) : null;
      if (renewPair && !teamLink) return json(503, { ok: false, error: "reusable_unavailable" });
      // N09: revoke BEFORE the assignment lands, verified. The old
      // order (assign first, revoke best-effort after) let an A→B
      // change with a failed revoke keep the old secret bound to A —
      // and a later A reassignment re-exposed it. A failed revoke now
      // aborts the assignment entirely.
      if (changed) {
        const revoked = await revokeAccessForCleanerChange(row.id, cleanerId);
        if (!revoked) {
          logErr("assign_confirm", "entry revoke failed — assignment aborted");
          return json(502, { ok: false, error: "entry_revoke_failed" });
        }
      }
      // Save FIRST: one patch for assignment + confirmation, so the
      // record can never show one without the other. Report state is
      // untouched: a repair keeps a submitted report in review.
      const saved = await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), {
        cleaner_id: cleanerId,
        ...(teamLink ? v2Fields(teamLink) : changed || firstAssignment ? clearPriorLink(row) : {}),
        ...(team.changed && "job_response" in row ? { job_response: null } : {}),
        cleaner_name: name.slice(0, 80),
        cleaner_profile: { phone: roster.phone, photo: roster.photo_url,
          ...(partner ? { lead_name: roster.name, partner } : {}) },
        status: "confirmed",
        visit_date: date,
        window: win,
      });
      if (saved === 0) return json(409, { ok: false, error: "visit_state_changed" });
      if (saved < 0) {
        logErr("assign_confirm", "visit row update failed");
        return json(502, { ok: false, error: "db_error" });
      }
      await syncConfirmation();
      // Task 4: a scheduled re-clean follows the cleaner — a
      // reassignment while a re-clean is pending moves the re-clean
      // to the new person (best-effort; the columns do not exist
      // until migration 20261112_reclean_fields).
      if (row.reclean_status === "scheduled") {
        await dbUpdate("gh_visits", `id=eq.${row.id}`, {
          reclean_cleaner_id: cleanerId,
          reclean_cleaner_name: name.slice(0, 80),
        });
      }
      if (changed) {
        await logEvent(row.id, bookingId, "owner", "entry_revoked");
      }
      // Link: a new or changed person gets a fresh v2 link (old one
      // dies); the same person keeps the current link.
      // MB-12 (DA-39): a failed mint/write is surfaced as
      // cleaner_link_rotation_failed — never as a silent 200 with no
      // link, and never by showing the OLD (expiring) link as live.
      let linkOut: { url: string; expires: string; reusable: boolean } | null = null;
      let linkRotationFailed = false;
      if (teamLink) {
        linkOut = { url: teamLink.url, expires: teamLink.expires, reusable: true };
        await logEvent(row.id, bookingId, "owner", "cleaner_link_rotated", { reason: team.changed ? "team_changed" : "visit_rescheduled", expires: teamLink.expires });
      } else if (changed || firstAssignment) {
        // H2: mint from the NEW confirmed date, not the row snapshot
        // taken before the update — a link minted from the old date can
        // expire before a rescheduled visit.
        const v2 = mintV2Link(row.id, date);
        if (v2 && (await writeV2Link(row.id, v2))) {
          linkOut = { url: v2.url, expires: v2.expires, reusable: true };
        } else {
          const leg = mintLegacyLink(date);
          const okLeg = await dbUpdate("gh_visits", `id=eq.${row.id}`, {
            cleaner_token_hash: hashToken(leg.token),
            cleaner_token_expires: leg.expires,
          });
          if (okLeg) {
            await clearV2Fields(row.id);
            linkOut = { url: leg.url, expires: leg.expires, reusable: false };
          }
          // The old code fell back silently: a mint failure and a DB
          // write failure looked identical afterwards. Log the reason
          // so the next legacy link is diagnosable.
          await logEvent(row.id, bookingId, "owner", "cleaner_link_legacy_fallback", {
            reason: !v2 ? "v2_mint_null" : "v2_write_failed",
            legacy_saved: Boolean(okLeg),
          });
          if (!linkOut) {
            linkRotationFailed = true;
            await logEvent(row.id, bookingId, "owner", "cleaner_link_rotation_failed", { reason: !v2 ? "v2_mint_null" : "v2_write_failed", date });
          }
        }
        if (linkOut) {
          await logEvent(row.id, bookingId, "owner", "cleaner_link_rotated", { reason: "cleaner_changed", expires: linkOut.expires });
        }
      } else {
        // H2: the same person keeps the current link — unless the visit
        // moved to a date the link does not cover, in which case rotate
        // it to the new date (the old URL dies; the panel shows the new
        // one). A still-valid link is left untouched.
        const rotated = await rotateCleanerLinkForDate(row.id, bookingId, date, (row as unknown as CleanerRow).cleaner_token_expires ?? null, "visit_rescheduled");
        if (rotated.status === "rotated") {
          linkOut = { url: rotated.url, expires: rotated.expires, reusable: rotated.reusable };
        } else if (rotated.status === "failed") {
          // MB-12: do NOT recompute the old link here — it expires
          // before the new date, so showing it would present a dead
          // link as working. Surface the failure instead.
          linkRotationFailed = true;
          await logEvent(row.id, bookingId, "owner", "cleaner_link_rotation_failed", { reason: rotated.reason, date });
        } else {
          const recomputed = recomputeV2Link(row as unknown as CleanerRow);
          if (recomputed) linkOut = { url: recomputed.url, expires: recomputed.expires, reusable: true };
        }
      }
      if (changed || firstAssignment) {
        await logEvent(row.id, bookingId, "owner", "cleaner_assigned", { cleaner_id: cleanerId, cleaner_name: name });
      }
      // Email second: a failed send keeps the assignment + confirmation
      // and surfaces as notification status, never as a rollback.
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      let confirmationId: string | null = null;
      if (RESEND_API_KEY) {
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
        const custEmail = contact.email;
        const custName = contact.name;
        if (custEmail) {
          const firstName = custName.trim().split(/\s+/)[0] || "there";
          const visitToken = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId,
            email: custEmail,
            name: custName,
            ts: Math.floor(Date.now() / 1000),
          });
          const cents = row?.amount_cents ?? parseInt(meta["gh_first_price_cents"] ?? "", 10);
          confirmationId = await sendConfirmationEmail({
          emailOnly: !!row?.checklist?.email_only,
          freeCancellation: freeCancellation(row?.checklist, events, row?.id),
            to: custEmail,
            firstName,
            date,
            win,
            service: row.service ?? "",
            frequency: await loadBookingFrequency(bookingId, { events }),
            cleaner: name,
            cents: Number.isFinite(cents) && cents > 0 ? cents : null,
            visitLink: `${gatehouseSiteOrigin()}/visit?bt=${visitToken}`,
            entryMethod: (row as unknown as { entry_method?: string | null }).entry_method ?? null,
          });
        }
      }
      const emailSent = confirmationId !== null;
      await logEvent(row.id, bookingId, "owner", "visit_confirmed", { date, ...arrivalWindowDetail(win), ...(repair ? { repair: true } : {}) });
      await logEvent(row.id, bookingId, "system", emailSent ? "confirmation_email_sent" : "confirmation_email_failed",
        confirmationId ? { email_id: confirmationId } : {});
      log("assign_confirm", { booking: bookingId, emailSent, already: false });
      return json(200, {
        ok: true,
        booking_confirmed: true,
        confirmed_date: date,
        confirmed_window: win,
        cleaner_id: cleanerId,
        cleaner_name: name,
        email_sent: emailSent,
        already_confirmed: false,
        ...(linkOut ? { url: linkOut.url, expires: linkOut.expires, reusable: linkOut.reusable } : {}),
        ...(teamLink ? partnerFields(teamLink, partner) : {}),
        ...(linkRotationFailed ? { cleaner_link_rotation_failed: true } : {}),
      });
    }

    if (action === "resend_confirmation") {
      // Explicit owner retry of the confirmation email. It never changes
      // the booking itself and never re-creates the confirmation: one
      // call sends one email, and only for a visit that was confirmed.
      const wasConfirmed = row
        ? await hasVisitConfirmed(row.id)
        : meta["gh_booking_confirmed"] === "1";
      if (!wasConfirmed) {
        return json(409, { ok: false, error: "not_confirmed" });
      }
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      let confirmationId: string | null = null;
      if (RESEND_API_KEY) {
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
        const custEmail = contact.email;
        const custName = contact.name;
        if (custEmail) {
          const firstName = custName.trim().split(/\s+/)[0] || "there";
          const visitToken = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId,
            email: custEmail,
            name: custName,
            ts: Math.floor(Date.now() / 1000),
          });
          const cents = row?.amount_cents ?? parseInt(meta["gh_first_price_cents"] ?? "", 10);
          confirmationId = await sendConfirmationEmail({
          emailOnly: !!row?.checklist?.email_only,
          freeCancellation: freeCancellation(row?.checklist, events, row?.id),
            to: custEmail,
            firstName,
            date: row?.visit_date ?? meta["gh_confirmed_date"] ?? "",
            win: row?.window ?? meta["gh_confirmed_window"] ?? "",
            service: row?.service ?? "",
            frequency: await loadBookingFrequency(bookingId, { events }),
            cleaner: (row?.cleaner_name ?? meta["gh_cleaner_name"] ?? "").trim(),
            cents: Number.isFinite(cents) && cents > 0 ? cents : null,
            visitLink: `${gatehouseSiteOrigin()}/visit?bt=${visitToken}`,
            entryMethod: (row as unknown as { entry_method?: string | null } | null)?.entry_method ?? null,
          });
        }
      }
      const emailSent = confirmationId !== null;
      if (row) {
        await logEvent(row.id, bookingId, "system", emailSent ? "confirmation_email_sent" : "confirmation_email_failed",
          confirmationId ? { email_id: confirmationId } : {});
      }
      log("resend_confirmation", { booking: bookingId, emailSent });
      return json(200, { ok: true, email_sent: emailSent });
    }

    if (action === "approve_request") {
      // The owner accepts the request into the pipeline. This is NOT a
      // confirmation: it claims neither an assigned cleaner nor a final
      // date. The client page keeps showing "awaiting confirmation"
      // until Assign & confirm runs — approval alone must never imply
      // the visit is settled.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      const rowStatus = row.status ?? "";
      if (rowStatus === "cancelled" || rowStatus === "paid" || rowStatus === "refunded") {
        return json(409, { ok: false, error: "invalid_transition", status: rowStatus });
      }
      if (await hasRequestApproved(row.id)) {
        return json(200, { ok: true, request_approved: true, already: true });
      }
      await logEvent(row.id, bookingId, "owner", "request_approved", {});
      return json(200, { ok: true, request_approved: true, already: false });
    }

    if (action === "dispute") {
      // A dispute after a completed charge cannot just block: the money has
      // moved. It needs a refund flow, not a state flip.
      if (state === "paid" || row?.status === "paid") {
        logErr("dispute", "blocked: already paid, needs refund flow");
        return json(409, { ok: false, error: "already_paid" });
      }
      // Audit fix (§4): an email issue used to have no path into the
      // system at all — the panel had no button for it, so the timer
      // kept running while the complaint sat in the inbox. The panel
      // now opens issues through this action, so it must be safe to
      // press twice: an already-open issue returns success without a
      // second journal event or a second client email.
      const alreadyOpen = row
        ? issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open
        : state === "issue_open";
      if (alreadyOpen) {
        return json(200, { ok: true, state: "issue_open", already_open: true, email_sent: false });
      }
      if (row) {
        // Claim the transition in the authoritative visit row before any
        // success email or shared Stripe metadata update. The conditional
        // write also gives concurrent owner requests a single winner.
        const claimed = await dbUpdateCount("gh_visits",
          `id=eq.${row.id}&or=(issue_open.is.null,issue_open.eq.false)`,
          { issue_open: true, issue_ever: true });
        if (claimed < 0) return json(502, { ok: false, error: "db_error" });
        if (claimed === 0) {
          return json(200, { ok: true, state: "issue_open", already_open: true, email_sent: false });
        }
        const recorded = await logEventStrict(row.id, bookingId, "owner", "issue_opened", { reason: (parsed.data.reason ?? "").slice(0, 200) });
        // Never undo issue_ever on a later failure: it is the permanent
        // financial block, including after the journal's retention window.
        if (!recorded) return json(502, { ok: false, error: "issue_audit_failed", issue_blocked: true });
      }
      // N28: the Stripe mirror write is checked — a failed sync must
      // not look like a fully-recorded dispute. The block itself is
      // already durable (row CAS + journal above), so the client email
      // still goes out; the 502 below says honestly that the Stripe
      // mirror failed and the panel may show stale state.
      const metaUpd = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_state]": "issue_open",
        "metadata[gh_issue_open]": "1",
        "metadata[gh_issue_ever]": "1",
        "metadata[gh_issue_reason]": (parsed.data.reason ?? "").slice(0, 200),
      });
      if (!metaUpd.ok) {
        logErr("dispute", `stripe ${metaUpd.status} (issue already blocked in DB)`);
      }
      // The client must learn the email complaint was accepted: the
      // confirmation mirrors the /report issue flow, including the
      // payment-in-flight caveat (a charge already moving may still
      // complete; the issue then becomes a re-clean-or-refund case).
      const paymentInFlight = state === "payment_pending";
      const emailSent = await sendShortClientEmail({
        secretKey: STRIPE_SECRET_KEY,
        customer,
        bookingId,
        subject: paymentInFlight
          ? "We received your report — a payment was already in progress"
          : "We received your report — the charge is paused",
        heading: "Issue received",
        lines: paymentInFlight
          ? [
              "A payment was already in progress when your report arrived, so it may still complete — we will review it right away and make it right (a re-clean or a refund) if the visit wasn't right.",
              "We'll reply within one business day.",
            ]
          : [
              "The charge is paused — nothing will be charged while we look into it, and it will not resume on its own. Once we've fixed it, you approve the report again to pay.",
              "We'll reply within one business day.",
            ],
        buttonLabel: "Your visit",
      });
      log("dispute", { booking: bookingId, emailSent });
      if (!metaUpd.ok) {
        return json(502, { ok: false, error: "stripe_unavailable", issue_blocked: true, email_sent: emailSent });
      }
      return json(200, { ok: true, state: "issue_open", email_sent: emailSent });
    }

    if (action === "resolve") {
      // resolve only re-opens a disputed booking. It must never move a paid
      // (or payment_pending) booking back to approved — that would re-arm
      // charging for an already-settled visit. The gate is booking-scoped
      // (row + journal) for row-backed bookings: shared customer metadata
      // may describe another booking of this email (O1).
      const issueIsOpen = row
        ? issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open
        : state === "issue_open";
      if (!issueIsOpen) {
        logErr("resolve", `blocked: no open issue (shared state=${state})`);
        return json(409, { ok: false, error: "nothing_to_resolve" });
      }
      // Both owner actions enforce the re-clean terms accepted for this booking.
      const recleanRaw = (parsed.data.reclean_date ?? "").trim();
      if (recleanRaw) {
        const checked = validateRecleanDate(recleanRaw, events);
        // NB: `!checked.ok` does NOT narrow this union under the app
        // tsconfig (strict:false) — the explicit comparison does.
        if (checked.ok === false) {
          return checked.error === "reclean_date_too_late"
            ? json(409, { ok: false, error: checked.error, reclean_by: checked.reclean_by })
            : json(400, { ok: false, error: checked.error });
        }
      }
      const atomicReclean = row && recleanRaw && "entry_epoch" in row;
      if (atomicReclean) {
        const error = await recordReclean(row, bookingId, recleanRaw, row.cleaner_id ?? null, row.cleaner_name, true);
        if (error) return json(error === "visit_state_changed" ? 409 : 502, { ok: false, error });
      }
      await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_state]": "approved",
        "metadata[gh_issue_open]": "",
        "metadata[gh_issue_resolved_at]": new Date().toISOString(),
        ...(parsed.data.reclean_date
          ? { "metadata[gh_reclean_date]": parsed.data.reclean_date }
          : {}),
      });
      if (row) {
        await logEvent(row.id, bookingId, "owner", "issue_resolved", { reclean_date: parsed.data.reclean_date ?? "" });
        if (!atomicReclean) {
          await dbUpdate("gh_visits", `id=eq.${row.id}`, { issue_open: false });
          if (recleanRaw) await recordReclean(row, bookingId, recleanRaw, row.cleaner_id ?? null, row.cleaner_name);
        }
      }
      log("resolve", { booking: bookingId });
      return json(200, { ok: true, state: "approved" });
    }

    if (action === "issue_request_payment" || action === "issue_arrange_reclean" || action === "issue_waive_charge" || action === "issue_renotify") {
      // TASK 1 (fix6): the owner's three decisions on an open issue,
      // plus an idempotent re-notification. No decision ever charges
      // the card: Request payment only notifies the client, who then
      // approves the report themselves; Arrange re-clean is manual
      // work by the owner; Waive closes the visit without payment.
      // Every decision is journaled first (issue_decision) so a retry
      // or a double-click never sends a second email for the same
      // decision text.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      if (row.status === "paid" || row.status === "refunded") {
        logErr("issue_decision", "blocked: already paid or refunded, needs refund flow");
        return json(409, { ok: false, error: row.status === "refunded" ? "already_refunded" : "already_paid" });
      }
      const decisionOf = (a: string): "payment_requested" | "reclean" | "waived" =>
        a === "issue_arrange_reclean" ? "reclean" : a === "issue_waive_charge" ? "waived" : "payment_requested";
      const prevDecision = latestIssueDecision(events);
      const issueIsOpen = issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open;
      const resolution = (parsed.data.resolution ?? "").trim().slice(0, 1000);
      const amountCents = typeof row.amount_cents === "number" && row.amount_cents > 0 ? row.amount_cents : null;
      const amountStr = amountCents !== null ? `$${(amountCents / 100).toFixed(2).replace(/\.00$/, "")}` : null;
      const clientEmail = (customer.email ?? row.client_email ?? "").trim();
      const clientName = (customer.name ?? row.client_name ?? "").trim();
      const reportLink = clientEmail
        ? `${gatehouseSiteOrigin()}/visit?bt=${encodeURIComponent(encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId, email: clientEmail, name: clientName, ts: Math.floor(Date.now() / 1000),
          }))}#report`
        : "";
      // The client email for a decision, built from the spec texts.
      // Request payment carries the spec's "Issue reviewed — payment
      // requested" lines verbatim; re-clean and waive reuse the same
      // shape with their own outcome line (the spec gives no separate
      // template for them).
      const sendDecisionEmail = async (decision: "payment_requested" | "reclean" | "waived", text: string): Promise<boolean> => {
        if (!clientEmail || !reportLink) return false;
        const lines =
          decision === "payment_requested"
            ? [
                "We've reviewed your concern about your cleaning.",
                `Our response: ${text}`,
                ...(amountStr ? [`Amount due: ${amountStr}`] : []),
                "Please review your report and approve it when you're ready to pay.",
                "If something is still unresolved, you can reply to this email.",
              ]
            : decision === "reclean"
              ? [
                  "We've reviewed your concern about your cleaning.",
                  `Our response: ${text}`,
                  "We'll send you an updated report after the re-clean.",
                  "Nothing will be charged unless you approve the report.",
                  "Please make sure your entry arrangement is up to date on your visit page — the cleaner will need it again for the re-clean.",
                ]
              : [
                  "We've reviewed your concern about your cleaning.",
                  `Our response: ${text}`,
                  "No charge will be made for this visit.",
                ];
        return sendShortClientEmail({
          secretKey: STRIPE_SECRET_KEY,
          customer: { email: clientEmail, name: clientName },
          bookingId,
          subject: "Update on your cleaning concern",
          heading: "An update on your cleaning",
          lines,
          buttonLabel: "Your visit",
          buttonUrl: reportLink,
        });
      };

      if (action === "issue_renotify") {
        // Re-notify only after a decision was communicated, and at most
        // once per 24h per decision — the journal event is the dedupe,
        // so a double-click or a retry never sends a second email.
        if (!prevDecision || (prevDecision.decision !== "payment_requested" && prevDecision.decision !== "reclean")) {
          return json(409, { ok: false, error: "nothing_to_renotify" });
        }
        if (!issueIsOpen) {
          return json(409, { ok: false, error: "nothing_to_resolve" });
        }
        const priorRenotify = events
          .filter((e) => e.event === "issue_renotify"
            && e.detail?.["decision"] === prevDecision.decision
            && e.detail?.["decided_at"] === prevDecision.decided_at)
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
        if (priorRenotify && Date.now() - Date.parse(priorRenotify.created_at) < 24 * 3600 * 1000) {
          return json(200, { ok: true, already: true, decision: prevDecision.decision, email_sent: false });
        }
        const renotifyRecorded = await logEventStrict(row.id, bookingId, "owner", "issue_renotify", {
          decision: prevDecision.decision, decided_at: prevDecision.decided_at,
        });
        if (!renotifyRecorded) return json(502, { ok: false, error: "db_error" });
        const renotifySent = await sendDecisionEmail(prevDecision.decision, prevDecision.resolution);
        log("issue_renotify", { booking: bookingId, decision: prevDecision.decision, emailSent: renotifySent });
        return json(200, { ok: true, decision: prevDecision.decision, email_sent: renotifySent });
      }

      const decision = decisionOf(action);
      // A repeated waive on an already-waived (closed) visit is a
      // no-op, not an error: the visit is already closed without
      // payment, and no second email goes out.
      if (decision === "waived" && prevDecision?.decision === "waived" && !issueIsOpen) {
        return json(200, { ok: true, already: true, decision: "waived", email_sent: false });
      }
      // Same decision, same text, issue still open: a double-click or
      // a retry — success without a second journal event or email.
      // (Waive is excluded here on purpose: a waive whose row close
      // failed must be allowed to complete on retry, not short-
      // circuited while the issue is still open.)
      const sameArrangement = decision !== "reclean" || !parsed.data.reclean_date || !("entry_epoch" in row) ||
        (row.reclean_status === "scheduled" && row.reclean_date === parsed.data.reclean_date &&
          (row.reclean_cleaner_id || row.cleaner_id) === (parsed.data.cleaner_id?.trim() || row.cleaner_id));
      if (sameArrangement && decision !== "waived" && prevDecision?.decision === decision && prevDecision.resolution === resolution && issueIsOpen) {
        return json(200, { ok: true, already: true, decision, email_sent: false });
      }
      if (!issueIsOpen) {
        logErr("issue_decision", `blocked: no open issue (decision=${decision})`);
        return json(409, { ok: false, error: "nothing_to_resolve" });
      }
      // P7: a waive promises "No charge will be made" — but a charge
      // already in flight (payment_pending) can still complete after
      // the waive, and the in-flight intent would then be adopted as
      // paid. Refuse while a charge is in flight; the owner retries
      // once the charge settles (paid → already_paid, failed → the
      // waive proceeds).
      if (decision === "waived" && row.status === "payment_pending") {
        return json(409, { ok: false, error: "payment_in_flight" });
      }
      // Request payment and Arrange re-clean must say what the
      // decision IS — the text is what the client reads as "Our
      // response". Waive is held to the same rule (confirmed owner
      // decision 16.11): a waive with no response is refused, so the
      // owner can never tap it blindly.
      const decisionText = resolution;
      if (!decisionText) {
        return json(400, { ok: false, error: "resolution_required" });
      }
      // Task 4: Arrange re-clean may carry the agreed date (and an
      // optional different cleaner). Validated like `resolve` — same
      // booking-specific deadline — and recorded on the row, not journal-only.
      // Without a date the re-clean is arranged date-less, as before.
      const recleanRaw = decision === "reclean" ? (parsed.data.reclean_date ?? "").trim() : "";
      let recleanCleanerId: string | null = null;
      let recleanCleanerName: string | null = null;
      if (recleanRaw) {
        const checked = validateRecleanDate(recleanRaw, events);
        // NB: `!checked.ok` does NOT narrow this union under the app
        // tsconfig (strict:false) — the explicit comparison does.
        if (checked.ok === false) {
          return checked.error === "reclean_date_too_late"
            ? json(409, { ok: false, error: checked.error, reclean_by: checked.reclean_by })
            : json(400, { ok: false, error: checked.error });
        }
        const recleanCleanerArg = (parsed.data.cleaner_id ?? "").trim();
        if (recleanCleanerArg) {
          const roster = await findRosterCleaner(recleanCleanerArg);
          if (!roster) return json(404, { ok: false, error: "cleaner_not_found" });
          if (!roster.active) return json(409, { ok: false, error: "cleaner_inactive" });
          recleanCleanerId = roster.id;
          recleanCleanerName = roster.name;
        } else {
          const rowWide = row as unknown as { cleaner_id?: string | null };
          recleanCleanerId = rowWide.cleaner_id ?? null;
          recleanCleanerName = row.cleaner_name ?? null;
        }
      }
      // Durable record FIRST: the decision event is the authority the
      // report page and the charge gates read. The email is best
      // effort after it — a failed send never un-records the decision.
      // A waive retry whose decision was already logged (row close
      // failed last time) does not log a second decision event.
      const decisionAlreadyLogged = prevDecision?.decision === decision && prevDecision.resolution === decisionText;
      const decidedAt = decisionAlreadyLogged ? prevDecision.decided_at : new Date().toISOString();
      if (!decisionAlreadyLogged) {
        const decisionRecorded = await logEventStrict(row.id, bookingId, "owner", "issue_decision", {
          decision, resolution: decisionText, decided_at: decidedAt,
          ...(recleanRaw ? { reclean_date: recleanRaw } : {}),
        });
        if (!decisionRecorded) return json(502, { ok: false, error: "db_error" });
      }
      if (decision === "waived") {
        // Waive is terminal: close the dispute in the journal (the
        // timer stays blocked forever via issue_ever) and clear the
        // row flag, verified. A failed row write is a 502 — the
        // decision is recorded, the visit is NOT yet closed.
        const resolvedEv = latestEvent(events, "issue_resolved");
        const alreadyResolved = Boolean(resolvedEv && prevDecision && resolvedEv.created_at > prevDecision.decided_at);
        if (!alreadyResolved) {
          const resolvedLogged = await logEventStrict(row.id, bookingId, "owner", "issue_resolved", {
            via: "owner_waive_charge",
          });
          if (!resolvedLogged) return json(502, { ok: false, error: "db_error", decision_recorded: true });
        }
        const closed = await dbUpdateCount("gh_visits", `id=eq.${row.id}&issue_open=eq.true`, { issue_open: false });
        if (closed < 0) return json(502, { ok: false, error: "db_error", decision_recorded: true });
        // Waive durability (fix round 2): the journal is capped at 60
        // events, so a busy visit can push the waive out of the
        // window. The row flag is the durable truth. Best-effort and
        // AFTER the close above: the column does not exist until
        // migration 20261112_charge_waived is applied, and a failed
        // write must never fail the waive itself — the journal event
        // above is the authority until then.
        const waivedFlagged = await dbUpdate("gh_visits", `id=eq.${row.id}`, { charge_waived: true });
        if (!waivedFlagged) log("issue_waive_charge", "charge_waived column not set (migration 20261112 pending?)");
        // Best-effort Stripe mirror: the client/owner pages read the
        // DB, not shared metadata; a failed mirror never fails the
        // close itself.
        try {
          await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
            "metadata[gh_state]": "approved",
            "metadata[gh_issue_open]": "",
          });
        } catch {
          /* durable state is in the DB */
        }
      }
      if (decision === "reclean" && recleanRaw) {
        // Older installations have no transaction trigger to revoke entry.
        if (!("entry_epoch" in row) && recleanLeadChanged(row, recleanCleanerId, recleanCleanerName)) {
          const revoked = await revokeAccessForCleanerChange(row.id, recleanCleanerId);
          if (!revoked) {
            logErr("issue_arrange_reclean", "entry revoke failed — arrange aborted");
            return json(502, { ok: false, error: "entry_revoke_failed", decision_recorded: true });
          }
          await logEvent(row.id, bookingId, "owner", "entry_revoked");
        }
        const error = await recordReclean(row, bookingId, recleanRaw, recleanCleanerId, recleanCleanerName);
        if (error) return json(error === "visit_state_changed" ? 409 : 502, { ok: false, error, decision_recorded: true });
      }
      const emailSent = await sendDecisionEmail(decision, decisionText);
      log("issue_decision", { booking: bookingId, decision, emailSent });
      return json(200, { ok: true, decision, email_sent: emailSent });
    }

    if (action === "approve") {
      // CLOSED (G3): an operator approval used to write gh_state=approved
      // and a report_approved journal event, which the charge action then
      // treated as client consent — so a booking with a card but no sent
      // report could be charged without the client ever seeing a report.
      // Payment approval comes only from the client's own Approve on
      // /report, or from the 24h timer rule; the charge action checks
      // that basis directly, so no operator "arming" step exists anymore.
      // Request acceptance stays approve_request; issue handling stays
      // resolve. (A client who approves by email presses Approve on the
      // report link; after 24h of silence the timer rule applies.)
      logErr("approve", "blocked: operator approve is not client payment approval");
      return json(409, { ok: false, error: "operator_approve_disabled" });
    }

    if (action === "charge") {
      const amountCents = parsed.data.amount_cents;
      if (!amountCents) {
        return json(400, { ok: false, error: "amount_required" });
      }
      // Row-backed bookings charge through the single shared flow
      // (RA01-RA13): the row's pinned amount, the journal's publication,
      // an atomic claim, reconcile-before-create, a verified paid write.
      // An operator charge never pays a draft, submitted or returned
      // report (RA05) and never reuses consent voided by a later
      // dispute (RA09).
      if (row) {
        if (row.status === "paid") {
          logErr("charge", "blocked: already paid");
          return json(409, { ok: false, error: "already_paid" });
        }
        if (row.status === "refunded") {
          logErr("charge", "blocked: refunded");
          return json(409, { ok: false, error: "already_refunded" });
        }
        if (row.status === "cancelled") {
          logErr("charge", "blocked: already cancelled");
          return json(409, { ok: false, error: "already_cancelled" });
        }
        const paymentMethod = meta["gh_payment_method"];
        if (!paymentMethod) {
          logErr("charge", "blocked: no saved payment method");
          return json(409, { ok: false, error: "no_payment_method" });
        }
        // C16: the cron's reminder-before-charge guard, applied to the
        // manual charge too — but only where it protects someone: a
        // TIMER-basis charge to a client who never responded. A client
        // approval (clientApprovedEvent: current publication, not
        // voided by a later dispute) IS the client's engagement, so
        // approved charges skip it; a charge with no basis at all keeps
        // its existing error from chargeVisit below, not this one.
        // The journal event is per-booking, so another booking's
        // reminder never satisfies this booking's guard.
        const basis = paymentBasis(
          {
            reportSentAt: row.report_sent_at ?? null,
            events,
            issueOpenRow: row.issue_open ?? null,
            issueEverRow: row.issue_ever ?? null,
            bounced: row.report_bounced ?? null,
            // Payment-date gate (B): the basis itself is date-aware,
            // so a future-dated report never shows a charge basis.
            visitDate: effectiveVisitDate(evStr(latestEvent(events, "visit_confirmed"), "date"), row.visit_date),
            // Waive durability (fix round 2): the row flag is the
            // durable waive fact; paymentBasis ORs it with the journal.
            chargeWaivedRow: row.charge_waived ?? null,
            // Fix round 2: a refunded visit has no basis.
            status: row.status ?? null,
          },
          Date.now(),
        );
        // LB-01 (DA-07): the guard is keyed to the CURRENT
        // publication (latestCurrentReminder, same rule as the cron):
        // a reminder sent for an old publication — or bounced after
        // the send — does not satisfy it for the new publication.
        const latestReminder = latestCurrentReminder(events);
        const reminded = latestReminder?.event === "reminder_sent";
        if (basis === "timer_rule" && !reminded) {
          if (parsed.data.confirm_no_reminder !== true) {
            logErr("charge", "blocked: no reminder sent for this report");
            return json(409, {
              ok: false,
              error: "needs_reminder_confirm",
              needs_reminder_confirm: true,
              hint: "No reminder was sent for this report yet. Confirm to charge without a reminder.",
            });
          }
          await logEvent(row.id, bookingId, "owner", "charge_without_reminder", {});
        }
        const outcome = await chargeVisit({
          secretKey: STRIPE_SECRET_KEY,
          bookingId,
          customerId: customer.id,
          customerEmail: customer.email ?? null,
          paymentMethod,
          source: "owner_charge",
          allowedBases: ["client_approved", "timer_rule"],
          requestedAmountCents: amountCents,
          nowMs: Date.now(),
          deps: {
            setCustomerMeta: async (patch) => {
              const params: Record<string, string> = {};
              for (const [k, v] of Object.entries(patch)) params[`metadata[${k}]`] = v;
              await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, params);
            },
            sendReceipt: (cents) => sendReceiptEmailOnce(
              STRIPE_SECRET_KEY, customer.id,
              { ...meta, gh_report_amount_cents: String(cents) },
              bookingId,
            ),
            sendPaymentFailedEmail: async (visitId) => {
              await sendPaymentFailedEmailOnce(
                STRIPE_SECRET_KEY, customer.id, bookingId, visitId,
              );
            },
          },
        });
        if (outcome.outcome === "paid") {
          log("charge", { booking: bookingId, status: outcome.adopted ? "adopted" : "succeeded", payment_intent: outcome.payment_intent });
          return json(200, { ok: true, state: "paid", payment_intent: outcome.payment_intent, receipt_sent: outcome.receipt_sent, ...(outcome.adopted ? { adopted: true } : {}) });
        }
        if (outcome.outcome === "blocked") {
          if (outcome.error === "visit_not_chargeable") return json(409, { ok: false, error: "already_cancelled" });
          if (outcome.error === "price_review_required") return json(409, { ok: false, error: "price_review_required", pinned_cents: outcome.pinned_cents });
          return json(409, { ok: false, error: outcome.error });
        }
        if (outcome.outcome === "processing") return json(409, { ok: false, error: "payment_processing" });
        if (outcome.outcome === "mismatch") return json(409, { ok: false, error: "payment_intent_mismatch" });
        if (outcome.outcome === "failed") {
          // MB-10 (DA-36): a 3DS challenge is completable only with
          // the PaymentIntent's client_secret and the account's
          // publishable key — the same pair /api/report returns (see
          // api/report.ts), where STRIPE_PUBLISHABLE_KEY comes from
          // the server env. The owner cannot complete the challenge
          // themselves (off-session); the key pair lets the panel hand
          // the client the completion step, or — when the publishable
          // key is unset in Vercel — tell the owner plainly to ask
          // the client to approve on their report page instead.
          // The publishable key is public by design (it ships in
          // client code); the client_secret is per-intent, not a
          // server secret.
          const requiresAction = outcome.error === "payment_requires_action";
          return json(402, {
            ok: false,
            error: requiresAction ? "payment_requires_action" : "payment_failed",
            detail: outcome.detail,
            ...(requiresAction
              ? {
                  client_secret: outcome.client_secret ?? "",
                  payment_intent: outcome.payment_intent ?? "",
                  publishable_key: process.env["STRIPE_PUBLISHABLE_KEY"] ?? "",
                  hint: "Only the client can complete the card challenge — ask them to approve on their report page.",
                }
              : {}),
          });
        }
        return json(502, { ok: false, error: outcome.error });
      }
      // No visit row: there is no durable obligation to charge
      // (N08/RA01). Shared customer metadata is not proof of amount,
      // consent, payment or absence of a dispute, so a booking without
      // a row is NOT chargeable here — it needs an explicit migration
      // record first, not a metadata charge. A DB read failure would
      // have produced the same shape, so it fails closed too.
      logErr("charge", "blocked: no visit row for booking");
      return json(409, { ok: false, error: "no_visit_row" });
    }

    if (action === "send_report") {
      // Operator sends the photo report: photo URLs are chunked into
      // customer metadata (Stripe caps a metadata value at 500 chars, so
      // the JSON list is split into 4 × 450-char keys gh_rp_0..3), the 24h
      // Terms clock starts now, and the client is emailed the /report link.
      // Re-sending (e.g. after a re-clean) bumps gh_report_version and
      // clears any open issue — the new report supersedes the old one.
      // The identical photo set re-sent within 10 minutes is a no-op
      // (double-click protection; no duplicate email).
      const rawPhotos = parsed.data.photos ?? [];
      const photos = rawPhotos.map((p) =>
        typeof p === "string" ? { url: p } : p,
      );
      if (photos.some((p) => !p.url.startsWith("https://"))) {
        return json(400, { ok: false, error: "invalid_photo_url" });
      }
      if (state === "paid" || state === "payment_pending") {
        return json(409, { ok: false, error: "already_paid" });
      }
      // Visit-pipeline gate: when the booking has a visit record, the
      // cleaner must have submitted the report and the owner sends THAT
      // report (photos come from private storage as long-lived signed
      // URLs, valid for the 90-day report retention window). A draft or
      // returned report cannot be sent to the client from here.
      let finalPhotos = photos;
      const visitRow = await latestVisit(bookingId);
      if (row && (!visitRow || visitRow.id !== row.id)) return json(409, { ok: false, error: "visit_state_changed" });
      // The stable storage paths of the rebuilt photo set, for the
      // double-send guard below. The guard must hash the SAME input
      // the cleaner's auto-publish hashes (raw storage paths) —
      // hashing the signed URLs instead silently broke the guard
      // across the two publish paths: a signed URL embeds the
      // Supabase host and bucket, so it never equals the storage
      // path the cleaner hashed, and an owner re-send within 10
      // minutes of a cleaner publish sent a duplicate email.
      // (Declared here, outside the visitRow block, because the
      // hash is computed after it.)
      let dbPhotoPaths: string[] | null = null;
      let dbPhotoIds: string[] = [];
      // A failed owner send restores the previous publication time. An
      // envelope for a different time belongs to that unfinished attempt.
      const storedDelivery = visitRow?.checklist?.delivery;
      const pendingDelivery = visitRow?.report_bounced && !visitRow.report_email_id && storedDelivery && storedDelivery.at !== visitRow.report_sent_at
        ? storedDelivery : undefined;
      if (pendingDelivery && !canReplayDelivery(pendingDelivery)) return json(502, { ok: false, error: "delivery_lookup_required" });
      if (visitRow) {
        // A re-send must not land while a charge is in flight: its CAS
        // would overwrite the claim's payment_pending status back to
        // report_sent, orphaning a succeeded intent (payment_unconfirmed
        // with money moved, unadoptable until the timer). The window is
        // seconds wide; the owner retries after the charge settles.
        if (visitRow.status === "payment_pending") {
          return json(409, {
            ok: false, error: "payment_in_flight",
            hint: "A payment for this visit is in progress. Wait for it to settle, then re-send if still needed.",
          });
        }
        // C17: a cancelled visit never gets a (re-)sent report — the
        // email would restart the 24h clock on a visit that no longer
        // happens. Same 409 shape as confirm/assign_confirm.
        if (visitRow.status === "cancelled") {
          return json(409, { ok: false, error: "visit_cancelled", status: visitRow.status });
        }
        if (allRoomsSkipped(visitRow.checklist?.rooms)) return json(409, { ok: false, error: "no_work_completed" });
        if (visitRow.report_status === "submitted" && (teamReviewRooms(visitRow.checklist).length || visitRow.checklist?.team_access_review) && !parsed.data.reviewed_scope) {
          return json(409, { ok: false, error: "scope_review_required" });
        }
        if (visitRow.checklist?.concerns?.some((c) => !c.decision)) return json(409, { ok: false, error: "owner_decision_required" });
        if (visitRow.report_status !== "submitted" && visitRow.report_status !== "sent") {
          return json(409, { ok: false, error: "report_not_ready", report_status: visitRow.report_status });
        }
        // First publish requires a confirmed visit: a report submitted
        // without confirmation is a "Needs review" record, and publishing
        // it would show the client a report for a visit that was never
        // agreed. Re-sends of an already-published report are exempt.
        if (visitRow.report_status === "submitted" && !(await hasVisitConfirmed(visitRow.id))) {
          return json(409, { ok: false, error: "needs_confirmation" });
        }
        // Payment-date gate (B): a visit may be published on or after
        // its date, never before. The first publish starts the 24h
        // clock, and a re-send restarts it — both are blocked for a
        // future-dated visit, so a report can never reach "sent" (and
        // the timer can never run) before the cleaning happened. The
        // effective date is the confirmed date when set, else the
        // scheduled visit date.
        const effectiveDate = effectiveVisitDate(evStr(latestEvent(events, "visit_confirmed"), "date"), visitRow.visit_date);
        if (isFutureVisitDate(effectiveDate)) {
          return json(409, { ok: false, error: "report_too_early", visit_date: effectiveDate });
        }
        // N07 (extended) journal repair: a previous send emailed the
        // report but lost the tracking/journal write, so the row is
        // stuck "sent" with the timer blocked and the owner sees a
        // failure — while the client already has the report link.
        // Two shapes: (a) the row kept the Resend id but the
        // report_sent journal event was lost; (b) the row tracking
        // write itself failed (cleaner auto-publish, or this send's
        // own tracking write) — the row id is null, but Stripe
        // metadata carries the same publication's Resend id and
        // sentAt. Either way the Resend id proves the email went
        // out, so repair WITHOUT re-emailing: record the id on the
        // row, clear the pessimistic bounce, journal report_sent.
        // The sentAt match binds the metadata id to THIS publication
        // — a stale id from an older version cannot repair a newer
        // claim. The journal check is scoped to this version: an
        // older version's report_sent event must not block repairing
        // the current one (an unversioned event is treated as a
        // match, conservatively). This runs BEFORE the 10-minute
        // double-send guard below: the guard would swallow the
        // retry as "already sent" (email_sent: false) while the
        // timer stays blocked. A bounce that arrives later still
        // lands: the repaired row carries the Resend id, so the
        // webhook can match it and re-block the clock.
        if (visitRow.report_status === "sent") {
          const metadataEmailId = meta["gh_report_email_id"] ?? "";
          const metadataSentAt = meta["gh_report_sent_at"] ?? "";
          const rowEmailId = visitRow.report_email_id ?? null;
          const repairVersion = parseInt(meta["gh_report_version"] ?? "", 10) || 1;
          const repairId = rowEmailId && rowEmailId === metadataEmailId
            ? rowEmailId
            : (!rowEmailId && metadataEmailId && metadataSentAt && metadataSentAt === visitRow.report_sent_at
              ? metadataEmailId
              : null);
          const sentJournaledForVersion = events.some((e) =>
            e.event === "report_sent" &&
            (e.detail?.["version"] === repairVersion || e.detail?.["version"] === undefined));
          if (repairId && !sentJournaledForVersion) {
            const repairedRow = await dbUpdateCount("gh_visits",
              `id=eq.${visitRow.id}&report_sent_at=eq.${encodeURIComponent(visitRow.report_sent_at ?? "")}&report_status=eq.sent`,
              { report_email_id: repairId, report_bounced: false });
            if (repairedRow !== 1) {
              return json(502, { ok: false, error: "journal_failed" });
            }
            const repaired = await logEventStrict(visitRow.id, bookingId, "owner", "report_sent", {
              version: repairVersion, email_sent: true, photos: 0, journal_repaired: true,
              ...(visitRow.checklist?.delivery?.photo_ids && visitRow.checklist.delivery.at === visitRow.report_sent_at ? {
                photo_ids: visitRow.checklist.delivery.photo_ids,
                report_sent_at: visitRow.report_sent_at,
                photo_report_sent_at: visitRow.checklist.delivery.first_at ?? visitRow.checklist.delivery.at,
              } : {}),
            });
            if (!repaired) {
              return json(502, { ok: false, error: "journal_failed" });
            }
            return json(200, { ok: true, state: "report_sent", already_sent: true, email_sent: true, journal_repaired: true });
          }
        }
        if (visitRow.report_status === "sent" && visitRow.report_bounced && !visitRow.report_email_id && visitRow.checklist?.rooms?.some((r) => r.result)) {
          const original = visitRow.checklist.delivery;
          if (original && original.at === visitRow.report_sent_at) {
            if (visitRow.issue_open || meta["gh_issue_open"] === "1") return json(409, { ok: false, error: "issue_open" });
            const key = process.env.RESEND_API_KEY;
            if (!key) return json(502, { ok: false, error: "report_email_failed" });
            const replay = await retryReportEmail(visitRow.id, original, key);
            if (!replay.id) return json(502, { ok: false, error: replay.error });
            const firstConfirmedAt = new Date().toISOString();
            const fixed = await dbUpdateCount("gh_visits", `id=eq.${visitRow.id}&report_status=eq.sent&report_sent_at=eq.${encodeURIComponent(original.at)}&report_bounced=eq.true&report_email_id=is.null&issue_open=neq.true`,
              { report_email_id: replay.id, report_bounced: false, report_sent_at: firstConfirmedAt });
            if (fixed < 0) return json(502, { ok: false, error: "report_email_tracking_failed" });
            if (fixed === 0) {
              const actual = await latestVisit(bookingId);
              if (!actual?.report_bounced && actual?.report_email_id === replay.id) return json(200, { ok: true, already_sent: true, email_sent: true });
              return json(409, { ok: false, error: "report_state_changed" });
            }
            await logEvent(visitRow.id, bookingId, "owner", "report_sent", {
              email_sent: true, retry: true, version: parseInt(meta["gh_report_version"] || "1", 10),
              ...(original.photo_ids ? { photo_ids: original.photo_ids, report_sent_at: firstConfirmedAt,
                photo_report_sent_at: original.first_at ?? original.at } : {}),
            });
            await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
              "metadata[gh_report_sent_at]": firstConfirmedAt, "metadata[gh_report_email_id]": replay.id, "metadata[gh_report_bounced]": "",
            });
            return json(200, { ok: true, state: "report_sent", email_sent: true });
          }
          // The other publisher may still be recording its immutable email.
          if (!original && Date.now() - Date.parse(visitRow.report_sent_at ?? "") < 60000) return json(409, { ok: false, error: "report_delivery_in_progress" });
        }
        if (visitRow.report_status === "sent" && visitRow.checklist?.rooms?.some((r) => r.result) &&
            visitRow.report_email_id && !visitRow.report_bounced) {
          return json(200, { ok: true, state: "report_sent", already_sent: true, email_sent: true });
        }
        // The stable storage paths of the rebuilt photo set, for the
        // double-send guard below (see the declaration above).
        if (visitRow.report_status === "submitted" || visitRow.report_status === "sent") {
          // Also for an already-sent report: the photo set must be
          // rebuilt from storage so the double-send guard hashes the
          // same stable paths and can recognize a duplicate publish.
          const photoRead = await dbSelectStrict<{ id: string; room: string; storage_path: string; note: string | null; kind: string; created_at?: string }>(
            "gh_photos",
            `visit_id=eq.${visitRow.id}&order=created_at.asc&limit=60`,
          );
          if (!photoRead.ok) return json(502, { ok: false, error: "db_unavailable" });
          const publications = await loadPhotoPublications(visitRow.id);
          if (!publications.ok) return json(502, { ok: false, error: "db_unavailable" });
          const dbPhotos = photoRead.rows.filter((p) => p.kind !== "client" &&
            !roomPhotosBlocked(visitRow.checklist, visitRow.no_photo_zones, p.room) &&
            photoDownloadTtl(p.created_at, photoPublicationSentAt(p.created_at, p.kind, visitRow.report_sent_at, publications.publications, p.id), 1) > 0);
          const rooms = visitRow.checklist?.rooms ?? [];
          const modern = rooms.some((r) => r.result);
          if (modern && rooms.some((r) => roomNeeds(r, dbPhotos, visitRow.no_photo_zones, rooms.map(room => room.name)) || skipNeedsOwner(r, visitRow.checklist?.concerns))) {
            return json(409, { ok: false, error: "rooms_incomplete" });
          }
          if (!modern && dbPhotos.length === 0) {
            return json(409, { ok: false, error: "report_has_no_photos" });
          }
          dbPhotoPaths = dbPhotos.map((p) => p.storage_path);
          dbPhotoIds = dbPhotos.map((p) => p.id);
          // Verify signing before publication, without creating a long-lived
          // URL or storing it in metadata/email. Preserve the existing failure
          // gate so an unavailable report cannot start its payment clock.
          let signedCount = 0;
          for (const photo of dbPhotos) {
            const ttl = photoDownloadTtl(photo.created_at,
              photoPublicationSentAt(photo.created_at, photo.kind, visitRow.report_sent_at, publications.publications, photo.id), 60);
            if (ttl > 0 && await storageSignDownload(photo.storage_path, ttl)) signedCount++;
          }
          if (dbPhotos.length && signedCount === 0) return json(502, { ok: false, error: "photo_signing_failed" });
          // DB reports store paths and mint short-lived URLs only when viewed.
          // No photo URL is needed in the link-only report email or metadata.
          finalPhotos = [];
        }
      }
      const reportPhotoCount = dbPhotoPaths?.length ?? finalPhotos.length;
      const photosJson = JSON.stringify(finalPhotos);
      // DB-sourced photos (the visit pipeline) are NOT stored in Stripe
      // metadata: signed URLs are long, and 4+ photos overflow the
      // 4 x 450-char chunk budget. /api/report re-reads them from the
      // database and signs fresh URLs at view time (gh_rp_source=db).
      // Only the legacy path (operator-passed URLs, no visit record)
      // still chunks URLs into metadata and keeps the size guard.
      const rpSource = visitRow ? "db" : "";
      if (!rpSource && photosJson.length > 450 * 4) {
        return json(400, { ok: false, error: "photo_payload_too_large" });
      }
      // Pin the agreed amount for THIS visit's report. A visit's price is
      // fixed at submission (gh_visits.amount_cents): a (re-)send never
      // re-prices it — the old "recurring price after the first report"
      // rule charged resends at the recurring rate (G2). The operator
      // may pass amount_cents, but for a row-backed booking it must
      // equal the pinned price. Legacy bookings without a row keep the
      // agreed-order validation (first or recurring price).
      const firstCents = parseInt(meta["gh_first_price_cents"] ?? "", 10);
      const recurringCents = parseInt(meta["gh_recurring_price_cents"] ?? "", 10);
      let amountCents = parsed.data.amount_cents;
      if (row?.amount_cents) {
        if (amountCents !== undefined && amountCents !== row.amount_cents) {
          return json(400, { ok: false, error: "amount_not_agreed" });
        }
        amountCents = row.amount_cents;
      } else if (amountCents !== undefined) {
        if (amountCents !== firstCents && amountCents !== recurringCents) {
          return json(400, { ok: false, error: "amount_not_agreed" });
        }
      } else if ((parseInt(meta["gh_report_version"] ?? "0", 10) || 0) === 0) {
        amountCents = firstCents;
      } else {
        amountCents = Number.isFinite(recurringCents) && recurringCents > 0 ? recurringCents : firstCents;
      }
      if (amountCents === undefined || !Number.isFinite(amountCents) || amountCents <= 0) {
        return json(409, { ok: false, error: "quote_missing" });
      }
      // For DB photos the signed URLs change on every send, so the
      // double-send guard hashes the stable storage paths instead —
      // the same input the cleaner's auto-publish hashes, so the
      // guard recognizes a duplicate publish across both paths.
      // (Hashing the signed URLs here used to silently break it:
      // the URL embeds host and bucket, so it never matched the
      // storage-path hash the cleaner stored.)
      const hashInput = rpSource && dbPhotoPaths
        ? dbPhotoPaths.join("|")
        : photosJson;
      const photoHash = createHash("sha256").update(hashInput).digest("hex").slice(0, 16);
      const prevSentMs = Date.parse(meta["gh_report_sent_at"] ?? "");
      // A failed (bounced) send is always retryable: without this, a
      // re-send within 10 minutes of a failed send would no-op and the
      // client would never get the report email.
      if (
        meta["gh_report_bounced"] !== "1" &&
        meta["gh_state"] === "report_sent" &&
        meta["gh_rp_hash"] === photoHash &&
        Number.isFinite(prevSentMs) &&
        Date.now() - prevSentMs < 10 * 60 * 1000
      ) {
        return json(200, { ok: true, state: "report_sent", already_sent: true, email_sent: false });
      }
      // C3: an open customer issue freezes the clock. Re-sending must
      // never silently clear it — the owner either resolves the issue
      // first, or explicitly resolves it together with this re-send, so
      // metadata, the gh_visits column and the event journal move as one.
      // M3: the open-issue signal is the ROW as well as the shared
      // customer metadata — metadata may describe another booking of
      // this email, or lag an issue the client just opened. Either
      // source blocks a publish that does not resolve the issue.
      const issueIsOpen = meta["gh_issue_open"] === "1" || visitRow?.issue_open === true;
      if (issueIsOpen && parsed.data.resolve_issue !== true) {
        return json(409, {
          ok: false,
          error: "issue_open",
          hint: "Resolve the customer issue first, or re-send with resolve_issue to resolve it together with the new report.",
        });
      }
      const version = (parseInt(meta["gh_report_version"] ?? "0", 10) || 0) + 1;
      const sentAt = new Date().toISOString();
      // R01: claim the publication BEFORE sending the email. Two
      // concurrent (re-)sends both pass the sequential 10-minute guard
      // above (same old metadata read); only the CAS winner sends.
      // First publish: submitted→sent. Resend: the row's current
      // report_sent_at is the expected value — only send_report writes
      // it, so a changed value means another send already claimed this
      // slot. The loser returns the existing result, no second email,
      // no second report_sent event. Legacy (no row) keeps the guard.
      // (A stuck publication — email sent but tracking/journal lost —
      // is repaired by the N07 check above, before the guard.)
      if (visitRow) {
        // N01: the CAS must check the PAYMENT status too, atomically.
        // The old resend CAS matched only report_sent_at, so a resend
        // that read the pre-charge state could overwrite a charge's
        // payment_pending claim back to report_sent — orphaning the
        // in-flight intent while a new Approve minted a second one
        // (the audit's $200 × 2). A first publish additionally
        // requires the row NOT to be payment_pending.
        // M3: the claim also requires issue_open=false — an issue opened
        // concurrently with this send (after the pre-check read the row)
        // must make the publish lose instead of charging past the
        // dispute. `neq.true` matches both false and legacy null, like
        // the charge path in api/_payment_obligation.ts. A send that
        // explicitly resolves the issue (resolve_issue) is exempt: its
        // success path closes the issue after the email is proven sent,
        // so the claim must not fail on the very issue it is about to
        // resolve.
        const issueGuard = parsed.data.resolve_issue === true ? "" : "&issue_open=neq.true";
        const casMatch = visitRow.report_status === "submitted"
          ? `id=eq.${visitRow.id}&report_status=eq.submitted&status=neq.payment_pending${issueGuard}`
          : visitRow.report_sent_at
            ? `id=eq.${visitRow.id}&report_sent_at=eq.${encodeURIComponent(visitRow.report_sent_at)}&status=eq.report_sent${issueGuard}`
            : `id=eq.${visitRow.id}&report_status=eq.sent&status=eq.report_sent${issueGuard}`;
        const teamGuard = visitRow.checklist?.lead_done && visitRow.updated_at
          ? `&updated_at=eq.${encodeURIComponent(visitRow.updated_at)}` : "";
        const claimed = await dbUpdateCount("gh_visits", casMatch + teamGuard, {
          report_status: "sent",
          report_sent_at: sentAt,
          status: "report_sent",
          report_email_id: null,
          report_bounced: true,
          // B8: the CAS deliberately does NOT close an open issue.
          // issue_open flips to false only after the report email is
          // proven sent (success path below). If the email fails, the
          // failure branch restores the pre-claim publication, so the
          // dispute survives and the 24h timer is not restarted.
        });
        if (claimed === 0) {
          // N01: a lost CAS is not automatically "already sent". If a
          // payment is in flight, say so honestly; only a row that is
          // already sent (and not pending) is an existing result.
          const freshVisit = await latestVisit(bookingId);
          if (freshVisit?.status === "payment_pending") {
            return json(409, {
              ok: false, error: "payment_in_flight",
              hint: "A payment for this visit is in progress. Wait for it to settle, then re-send if still needed.",
            });
          }
          // M3: a lost claim because an issue opened mid-publish is not
          // "already sent" — it is a held report for the owner queue.
          // (A send that resolves the issue never loses on this guard:
          // its claim carries no issue condition.)
          if (freshVisit?.issue_open === true && parsed.data.resolve_issue !== true) {
            return json(409, {
              ok: false, error: "issue_open",
              hint: "A customer issue opened while this report was being sent. Resolve the issue first, or re-send with resolve_issue to resolve it together with the new report.",
            });
          }
          // MB-17 (DA-42): any OTHER lost claim is not "already sent"
          // either — the row moved to a state this send did not
          // expect (returned, cancelled, re-submitted, ...). Only a
          // row that is actually sent is an existing result; anything
          // else is a 409 with the current state, so the owner
          // reloads instead of believing a report went out.
          if (freshVisit?.report_status === "sent") {
            return json(200, { ok: true, state: "report_sent", already_sent: true, email_sent: !!freshVisit.report_email_id && !freshVisit.report_bounced });
          }
          return json(409, {
            ok: false, error: "report_state_changed",
            report_status: freshVisit?.report_status ?? visitRow.report_status,
            hint: "The report moved to a different state before this send landed. Reload the visit and try again.",
          });
        }
        // RA15: claimed === -1 means the DB could not be read for the
        // claim. Fail closed: no email, no metadata write, no
        // report_sent event. The row stays submitted, so a retry
        // after recovery completes the same publication exactly once.
        // (Falling through to the legacy path here used to send the
        // email and mark the report sent while the row stayed
        // submitted — a phantom publication.)
        if (claimed < 0) {
          return json(502, { ok: false, error: "db_error" });
        }
      }
      // B8: pre-send metadata snapshot. The issue fields are NOT cleared
      // here anymore — they clear only on the success path, after the
      // email is proven sent. On a failed send the failure branch below
      // restores the timer fields from this snapshot, so a failed send
      // neither closes the dispute nor restarts the 24h clock.
      const prevReportSentAt = meta["gh_report_sent_at"] ?? "";
      const prevReportVersion = meta["gh_report_version"] ?? "";
      const prevState = meta["gh_state"] ?? "";
      const prevEmailId = meta["gh_report_email_id"] ?? "";
      const params: Record<string, string> = {
        "metadata[gh_state]": "report_sent",
        "metadata[gh_report_sent_at]": sentAt,
        "metadata[gh_report_email_id]": "",
        "metadata[gh_report_version]": String(version),
        "metadata[gh_report_amount_cents]": String(amountCents),
        "metadata[gh_report_bounced]": "",
        "metadata[gh_rp_hash]": photoHash,
      };
      params["metadata[gh_rp_source]"] = rpSource;
      for (let i = 0; i < 4; i++) {
        params[`metadata[gh_rp_${i}]`] = rpSource ? "" : photosJson.slice(i * 450, (i + 1) * 450);
      }
      await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, params);
      let emailSent = false;
      let reportEmailId = "";
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      if (RESEND_API_KEY) {
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
        const custEmail = contact.email;
        const custName = contact.name;
        if (custEmail) {
          const firstName = custName.trim().split(/\s+/)[0] || "there";
          const token = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId,
            email: custEmail,
            name: custName,
            ts: Math.floor(Date.now() / 1000),
          });
          const link = `${gatehouseSiteOrigin()}/visit?bt=${token}#report`;
          const renderedReportEmail = reportEmail({
            firstName, link,
            lockedUp: !!visitRow?.visit_date && visitRow.checklist?.locked_on === visitRow.visit_date && !visitRow.checklist?.team_access_review,
            frequency: await loadBookingFrequency(bookingId, { events }),
            amount: `$${(amountCents / 100).toFixed(2).replace(/\.00$/, "")}`,
            deadline: emailReviewDeadline(Date.parse(sentAt) + 24 * 3600 * 1000),
            autoChargeBlocked: row ? teamApprovalOnly(visitRow?.checklist) || issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).ever : meta["gh_issue_ever"] === "1",
          });
          try {
            const resp = await sendReportEmail(visitRow?.id ?? "", visitRow?.checklist ?? null, sentAt, RESEND_API_KEY, JSON.stringify({
                from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
                to: [custEmail],
                reply_to: reportReplyAddress(visitRow?.id) ?? "hello@gatehousehomecleaning.com",
                tags: [{ name: "gh_report", value: "1" }],
                subject: "Your cleaning report is ready",
                text: renderedReportEmail.text,
                html: renderedReportEmail.html,
              }), pendingDelivery, dbPhotoIds);
            emailSent = resp.ok;
            if (resp.ok) {
              // Capture the Resend message id so a later confirmed bounce
              // (api/resend-webhook) can void this report's 24h clock.
              try {
                const j = (await resp.json()) as { id?: string };
                if (typeof j.id === "string" && j.id) {
                  reportEmailId = j.id;
                  await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
                    "metadata[gh_report_email_id]": j.id,
                  });
                }
              } catch {
                /* best-effort */
              }
            }
          } catch {
            emailSent = false;
          }
        }
      }
      if (!emailSent && visitRow) {
        // N07: the report email did not go out, so the 24h clock must
        // NOT run on this publication. The bounce block is a VERIFIED
        // row write; if even that fails, the publication itself is
        // rolled back to its pre-CAS state (no report_sent journal
        // event is written either way) and the operator gets an error
        // to retry — never a silent "sent" row the client never saw.
        const bounced = await dbUpdateCount("gh_visits", `id=eq.${visitRow.id}`, {
          report_bounced: true,
        });
        if (bounced !== 1) {
          await dbUpdateCount(
            "gh_visits",
            `id=eq.${visitRow.id}&report_sent_at=eq.${encodeURIComponent(sentAt)}&status=eq.report_sent`,
            {
              report_status: visitRow.report_status,
              report_sent_at: visitRow.report_sent_at,
              status: visitRow.status,
              issue_open: visitRow.issue_open === true,
            },
          );
          await logEvent(visitRow.id, bookingId, "system", "report_delivery_failed", {
            version, reason: "email_failed_bounce_write_failed",
          });
          logErr("send_report", "email not sent and bounce write failed — publication rolled back");
          return json(502, { ok: false, error: "db_error" });
        }
        // B8: the email did not go out, so undo the publication claim:
        // restore the pre-CAS report_status / report_sent_at / status so
        // the 24h timer is NOT restarted, and restore issue_open to its
        // pre-claim value (true when this send carried resolve_issue).
        // report_bounced stays true — it is what blocks the clock until
        // a re-send succeeds. The row is the source of truth for the
        // timer; the metadata timer fields are restored alongside it.
        const restored = await dbUpdateCount(
          "gh_visits",
          `id=eq.${visitRow.id}&report_sent_at=eq.${encodeURIComponent(sentAt)}&status=eq.report_sent`,
          {
            report_status: visitRow.report_status,
            report_sent_at: visitRow.report_sent_at ?? null,
            status: visitRow.status,
            issue_open: visitRow.issue_open === true,
          },
        );
        if (restored !== 1) {
          logErr("send_report", "email not sent and publication restore failed — row keeps the claimed sent time");
        }
        await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
          "metadata[gh_report_bounced]": "1",
          "metadata[gh_report_sent_at]": prevReportSentAt,
          "metadata[gh_report_email_id]": prevEmailId,
          "metadata[gh_report_version]": prevReportVersion,
          "metadata[gh_state]": prevState,
        });
        await logEvent(visitRow.id, bookingId, "system", "report_delivery_failed", {
          version, reason: "email_not_sent",
        });
        if (issueIsOpen) {
          await logEvent(visitRow.id, bookingId, "owner", "issue_kept_open", {
            version, reason: "email_not_sent",
            note: "The re-sent report email did not go out, so the issue stays open.",
          });
        }
        logErr("send_report", "email not sent — auto-charge clock blocked, publication not journaled");
        return json(502, {
          ok: false, error: "report_email_failed",
          hint: "The report email did not go out, so the 24h clock is blocked. Re-send the report.",
        });
      }
      if (!emailSent && !visitRow) {
        // Legacy (no row): nothing durable to block the clock on, so
        // the metadata bounce flag is the only block — set it and
        // report the failure honestly instead of a silent success.
        // B8: restore the metadata timer fields too, so the failed send
        // does not restart the 24h clock in metadata either.
        await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
          "metadata[gh_report_bounced]": "1",
          "metadata[gh_report_sent_at]": prevReportSentAt,
          "metadata[gh_report_email_id]": prevEmailId,
          "metadata[gh_report_version]": prevReportVersion,
          "metadata[gh_state]": prevState,
        });
        logErr("send_report", "email not sent (legacy, no row)");
        return json(502, { ok: false, error: "report_email_failed" });
      }
      if (visitRow) {
        // The publication itself was already claimed by the CAS above;
        // this only records the email outcome of the winning send.
        // Email success is proven here (emailSent true), so the
        // journal event carries email_sent: true — the timer's
        // delivery proof (N07). If the journal write fails, the
        // operator retries and the repair path above heals it
        // without a duplicate email.
        if (!reportEmailId) {
          return json(502, { ok: false, error: "report_email_tracking_failed", email_sent: true });
        }
        const tracked = await dbUpdateCount("gh_visits",
          `id=eq.${visitRow.id}&report_sent_at=eq.${encodeURIComponent(sentAt)}&report_status=eq.sent`,
          { report_email_id: reportEmailId, report_bounced: false });
        if (tracked !== 1) {
          return json(502, { ok: false, error: "report_email_tracking_failed", email_sent: true });
        }
        // M6: a (re-)publication re-arms the auto-charge reminders,
        // mirroring api/cleaner.ts publishReportToClient — the reminder
        // passes read gh_reminded_at / gh_reminder_for and
        // gh_early_reminded_at / gh_early_reminder_for off the Stripe
        // customer, so clearing them here makes the new publication's
        // 4h and 20h reminders fire again instead of the old
        // publication's flags silencing them. Best-effort Stripe write;
        // the journal event below still records the re-arm.
        try {
          await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
            "metadata[gh_reminded_at]": "",
            "metadata[gh_reminder_for]": "",
            "metadata[gh_early_reminded_at]": "",
            "metadata[gh_early_reminder_for]": "",
          });
        } catch {
          /* best-effort: the journal event below still records the re-arm */
        }
        const photoManifest = pendingDelivery ? pendingDelivery.photo_ids : dbPhotoIds;
        const photoPublication = photoManifest ? { photo_ids: photoManifest,
          photo_report_sent_at: pendingDelivery ? pendingDelivery.first_at ?? pendingDelivery.at : sentAt } : {};
        await logEvent(visitRow.id, bookingId, "system", "reminders_rearmed", {
          version, report_sent_at: sentAt, ...photoPublication,
        });
        const journaled = await logEventStrict(visitRow.id, bookingId, "owner", "report_sent", {
          version, report_sent_at: sentAt, ...photoPublication,
          email_sent: true, photos: reportPhotoCount, reminders_rearmed: true,
            ...(parsed.data.reviewed_scope ? { reviewed_scope: true } : {}),
        });
        if (!journaled) {
          logErr("send_report", "email sent but report_sent journal failed — retry repairs it");
          return json(502, { ok: false, error: "journal_failed", email_sent: true });
        }
        if (issueIsOpen) {
          // B8: the issue closes only now — the report email is proven
          // sent. The row write comes first: if it fails, no
          // issue_resolved event is journaled, so the issue stays open
          // (and keeps blocking the timer) instead of the journal
          // claiming a resolution the row does not reflect.
          const closed = await dbUpdateCount("gh_visits", `id=eq.${visitRow.id}`, { issue_open: false });
          if (closed === 1) {
            await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
              "metadata[gh_issue_open]": "",
              "metadata[gh_issue_reason]": "",
            });
            await logEvent(visitRow.id, bookingId, "owner", "issue_resolved", {
              via: "report_resend", note: "Resolved by owner decision together with the re-sent report.",
            });
          } else {
            logErr("send_report", "email sent but issue close failed — issue stays open");
          }
        }
      }
      if (visitRow) {
        // Entry cleanup after a successful publish: the cleaner no
        // longer needs access. A cleanup failure is journaled but
        // does not fail the publish — the sent report_status itself
        // gates the cleaner view, so a leftover row cannot re-expose
        // the secret (N09).
        const accessDeleted = await deleteAccess(visitRow.id);
        if (!accessDeleted) {
          await logEvent(visitRow.id, bookingId, "system", "entry_revoke_failed", { via: "send_report" });
        } else {
          await logEvent(visitRow.id, bookingId, "system", "entry_revoked");
        }
      }
      log("send_report", { booking: bookingId, version, photos: reportPhotoCount, emailSent });
      return json(200, {
        ok: true,
        state: "report_sent",
        report_version: version,
        report_sent_at: sentAt,
        photos: reportPhotoCount,
        email_sent: emailSent,
        ...(emailSent ? {} : { warning: "report_email_not_sent_clock_blocked" }),
      });
    }

      if (action === "decline_date") {
      // The requested date does not work: record the decline plus the
      // operator's alternative dates. The client picks one (or proposes
      // their own) from the /visit page — no form to refill, and the
      // saved card stays attached to the same request.
      // P8: declining the date after the report is sent (or the visit
      // is paid / a charge is in flight) breaks the visit: the client
      // page moves to date_declined, and accept_alt_date can then move
      // the visit date while the sent report — and its 24h charge
      // timer — still point at the old one. Declines are only for
      // unconfirmed, unreported requests.
      const declineReportStatus = row?.report_status ?? "";
      if (
        declineReportStatus === "submitted" || declineReportStatus === "sent" || declineReportStatus === "returned" ||
        row?.report_sent_at || meta["gh_report_sent_at"] ||
        state === "report_sent" || state === "approved"
      ) {
        return json(409, { ok: false, error: "report_already_sent" });
      }
      if (
        row?.status === "paid" || row?.status === "payment_pending" || row?.status === "refunded" || row?.status === "cancelled" ||
        state === "paid" || state === "payment_pending" || state === "refunded" || state === "cancelled"
      ) {
        return json(409, { ok: false, error: "invalid_transition", status: row?.status ?? state });
      }
      const alts = (parsed.data.alt_dates ?? []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
      // G3: an alternative date in the past is not an alternative — the
      // client cannot pick it. Same New York "today" as confirm: today
      // itself is fine, yesterday is not.
      const pastAlt = alts.find((d) => d < todayInNewYork(Date.now()));
      if (pastAlt) {
        return json(400, { ok: false, error: "alt_date_in_past", alt_date: pastAlt });
      }
      await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_state]": "date_declined",
        "metadata[gh_alt_dates]": alts.join(","),
      });
      let emailed = false;
      const RESEND_API_KEY = process.env["RESEND_API_KEY"];
      if (RESEND_API_KEY) {
        const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
        const contact = await bookingEmailContact(bookingId, typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "", typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "");
        const custEmail = contact.email;
        const custName = contact.name;
        if (custEmail) {
          const token = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
            bid: bookingId, email: custEmail, name: custName,
            ts: Math.floor(Date.now() / 1000),
          });
          const firstName = custName.trim().split(/\s+/)[0] || "there";
          try {
            const link = `${gatehouseSiteOrigin()}/visit?bt=${token}`;
            const paragraphs = [
              "Your requested date is unavailable.",
              alts.length ? `Available dates: ${alts.map(emailDate).join(", ")}.` : "",
              "Choose another date or cancel for free. Your card stays on file. You haven’t been charged.",
            ].filter(Boolean);
            const resp = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${RESEND_API_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
                to: [custEmail],
                reply_to: "hello@gatehousehomecleaning.com",
                subject: "About your requested date",
                text: `Hi ${firstName},\n\n${paragraphs.join("\n\n")}\n\nView your visit:\n${link}\n\nGatehouse Home Cleaning\n`,
                html: emailDocument({ firstName, heading: "Please choose another date", paragraphs, action: { url: link, label: "View your visit" } }),
              }),
              signal: AbortSignal.timeout(15000),
            });
            emailed = resp.ok;
          } catch {
            emailed = false;
          }
        }
      }
      if (row) {
        await logEvent(row.id, bookingId, "owner", "date_proposed", { alt_dates: alts.join(",") });
      }
      log("decline_date", { booking: bookingId, alts: alts.length, emailed });
      return json(200, { ok: true, state: "date_declined", alt_dates: alts, email_sent: emailed });
    }

    if (action === "set_cleaner") {
      // Assign (or replace) the cleaner the client will see. The photo
      // URL is stored only when the operator supplies one — by house
      // rule that means the cleaner agreed to be shown. Phone + photo
      // live in cleaner_profile on THIS visit row only: changing the
      // person resets them instead of carrying the previous person's
      // contact over, and editing the same person's details keeps the
      // current link (re-saving a name must not kill a link already
      // handed out — only a real change or an explicit Replace does).
      // Roster-first: a cleaner_id resolves name/phone/photo from the
      // roster (the stable ID is the assignment). A new person by free
      // text alone is refused — the owner picks from the roster instead.
      // Same-person detail edits without an ID keep working.
      const rosterId = (parsed.data.cleaner_id ?? "").trim();
      const prevCleaner = row?.cleaner_name ?? "";
      let name = (parsed.data.cleaner_name ?? "").trim();
      let photo = (parsed.data.cleaner_photo ?? "").trim();
      let rosterPhone: string | null | undefined;
      const oldProfile = parseCleanerProfile(row?.cleaner_profile);
      // A phone/photo-only edit is not a team change. Only roster picks may
      // select or remove the second cleaner.
      if (!rosterId && parsed.data.partner_id !== undefined) return json(400, { ok: false, error: "cleaner_id_required" });
      const team = rosterId ? await teamAssignment(row, rosterId, parsed.data.partner_id)
        : { partner: oldProfile.partner, changed: false };
      if ("error" in team) return json(team.status, { ok: false, error: team.error });
      const { partner } = team;
      let leadName = oldProfile.lead_name;
      if (rosterId) {
        const roster = await findRosterCleaner(rosterId);
        if (!roster) return json(404, { ok: false, error: "cleaner_not_found" });
        if (!roster.active) return json(409, { ok: false, error: "cleaner_inactive" });
        leadName = roster.name;
        name = teamName(roster.name, partner);
        photo = roster.photo_url ?? "";
        rosterPhone = roster.phone;
      } else if (prevCleaner && name && prevCleaner !== name) {
        return json(400, { ok: false, error: "cleaner_id_required" });
      }
      if (!name) return json(400, { ok: false, error: "cleaner_name_required" });
      if (photo && !photo.startsWith("https://")) {
        return json(400, { ok: false, error: "invalid_photo_url" });
      }
      const phoneRaw = rosterPhone !== undefined
        ? rosterPhone
        : (parsed.data.cleaner_phone !== undefined ? parsed.data.cleaner_phone.trim() : null);
      if (phoneRaw !== null && !validCleanerPhone(phoneRaw)) {
        return json(400, { ok: false, error: "invalid_phone" });
      }
      // MB-11 (DA-38): a paid / cancelled / refunded visit is closed —
      // assigning a cleaner to it must not issue a link (or email the
      // client about a cleaner change) for a visit that will never
      // happen. Same terminal set as confirm / assign_confirm.
      if (row && (row.status === "paid" || row.status === "cancelled" || row.status === "refunded")) {
        return json(409, { ok: false, error: "invalid_transition", status: row.status });
      }
      const wasConfirmed = row?.status === "confirmed";
      // G4: same rule as assign_confirm — the stable roster ID decides
      // a change of person; the name is only the fallback for rows
      // minted before cleaner_id existed.
      const rowCleanerId = (row as unknown as { cleaner_id?: string | null } | null)?.cleaner_id ?? null;
      const changed = Boolean(prevCleaner) && (team.changed || (rosterId && rowCleanerId ? rowCleanerId !== rosterId : prevCleaner !== name));
      const firstAssignment = !prevCleaner;
      if (row && rosterId && (changed || firstAssignment) && row.visit_date && row.window) {
        const problem = await assignmentProblem(row, rosterId, row.visit_date, row.window, partner);
        if (problem) return json(problem === "db_error" ? 502 : 409, { ok: false, error: problem });
      }
      const teamLink = row && team.changed ? mintV2Link(row.id, row.visit_date) : null;
      if (team.changed && !teamLink) return json(503, { ok: false, error: "reusable_unavailable" });
      // N09: revoke BEFORE any cleaner change lands (profile, name,
      // link). A failed revoke aborts the whole assignment, so a
      // failed A→B change can never leave A's secret re-exposable.
      if (row && changed) {
        const revoked = await revokeAccessForCleanerChange(row.id, rosterId || null);
        if (!revoked) {
          logErr("set_cleaner", "entry revoke failed — assignment aborted");
          return json(502, { ok: false, error: "entry_revoke_failed" });
        }
      }
      // MB-11 (DA-38): the Stripe mirror write is checked — a failed
      // metadata write must not be reported as an assignment that
      // landed (the client page reads the cleaner name from metadata).
      const metaUpd = await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        "metadata[gh_cleaner_name]": name.slice(0, 80),
        "metadata[gh_cleaner_photo]": photo,
      });
      if (!metaUpd.ok) {
        logErr("set_cleaner", "stripe metadata update failed");
        return json(502, { ok: false, error: "stripe_error" });
      }
      // Per-visit profile: present key = set (empty = clear); on a
      // same-person edit an absent key leaves the value untouched — but
      // a CHANGE of person always resets the profile, so the new cleaner
      // never silently inherits the previous person's phone or photo.
      const atomic = Boolean(teamLink || partner || (row && "job_response" in row));
      let nextProfile: CleanerProfile | null = null;
      let profileSaved = true;
      if (row && (changed || rosterId || parsed.data.cleaner_phone !== undefined || parsed.data.cleaner_photo !== undefined)) {
        const base = changed ? { phone: null, photo: null } : parseCleanerProfile((row as unknown as CleanerRow).cleaner_profile);
        nextProfile = rosterId
          ? { phone: rosterPhone ?? null, photo: photo || null }
          : {
              phone: parsed.data.cleaner_phone !== undefined ? (phoneRaw && phoneRaw.length > 0 ? phoneRaw : null) : base.phone,
              photo: parsed.data.cleaner_photo !== undefined ? (photo ? photo : null) : base.photo,
            };
        if (partner) Object.assign(nextProfile, { partner, lead_name: leadName });
        // Only legacy installations may lack the profile columns. For teams
        // the profile is the assignment and must be saved in the same CAS.
        if (!atomic) profileSaved = await dbUpdate("gh_visits", `id=eq.${row.id}`, { cleaner_profile: nextProfile });
      }
      let linkOut: { url: string; expires: string; reusable: boolean } | null = null;
      if (row) {
        // MB-11 (DA-38): the cleaner_name write is checked — the old
        // code awaited it without looking, so a failed write still
        // returned 200 with a link for a cleaner the row never got.
        const patch = {
          cleaner_name: name.slice(0, 80),
          ...(rosterId ? { cleaner_id: rosterId } : {}),
          ...(atomic && nextProfile ? { cleaner_profile: nextProfile } : {}),
          ...(team.changed && "job_response" in row ? { job_response: null } : {}),
          ...(teamLink ? v2Fields(teamLink) : changed || firstAssignment ? clearPriorLink(row) : {}),
        };
        const nameSaved = atomic
          ? await dbUpdateCount("gh_visits", scheduleSnapshotMatch(row), patch)
          : (await dbUpdate("gh_visits", `id=eq.${row.id}`, patch) ? 1 : -1);
        if (nameSaved === 0) return json(409, { ok: false, error: "visit_state_changed" });
        if (nameSaved !== 1) {
          logErr("set_cleaner", "visit row update failed");
          return json(502, { ok: false, error: "db_error" });
        }
        // Task 4: a scheduled re-clean follows the cleaner — a
        // reassignment while a re-clean is pending moves the re-clean
        // to the new person (best-effort; the columns do not exist
        // until migration 20261112_reclean_fields).
        if (changed && (row as BookingRow).reclean_status === "scheduled") {
          await dbUpdate("gh_visits", `id=eq.${row.id}`, {
            reclean_cleaner_id: rosterId ?? null,
            reclean_cleaner_name: name.slice(0, 80),
          });
        }
        const visitRow = row as unknown as CleanerRow;
        if (teamLink) {
          linkOut = { url: teamLink.url, expires: teamLink.expires, reusable: true };
          await logEvent(row.id, bookingId, "owner", "cleaner_link_rotated", { reason: "team_changed", expires: teamLink.expires });
        } else if (changed || firstAssignment) {
          // A different person (or the first assignment) revokes the
          // previous access: issue a fresh link and return it at once.
          const v2 = mintV2Link(row.id, row.visit_date);
          if (v2 && (await writeV2Link(row.id, v2))) {
            linkOut = { url: v2.url, expires: v2.expires, reusable: true };
          } else {
            const leg = mintLegacyLink(row.visit_date);
            const okLeg = await dbUpdate("gh_visits", `id=eq.${row.id}`, {
              cleaner_token_hash: hashToken(leg.token),
              cleaner_token_expires: leg.expires,
            });
            if (okLeg) {
              await clearV2Fields(row.id);
              linkOut = { url: leg.url, expires: leg.expires, reusable: false };
            }
            // The old code fell back silently: a mint failure and a DB
            // write failure looked identical afterwards. Log the reason
            // so the next legacy link is diagnosable.
            await logEvent(row.id, bookingId, "owner", "cleaner_link_legacy_fallback", {
              reason: !v2 ? "v2_mint_null" : "v2_write_failed",
              legacy_saved: Boolean(okLeg),
            });
          }
          if (linkOut) {
            await logEvent(row.id, bookingId, "owner", "cleaner_link_rotated", { reason: "cleaner_changed", expires: linkOut.expires });
          }
        } else {
          // Same person, details edit only: keep the current link. A v2
          // link is recomputed so the panel can show the result at once;
          // a legacy link cannot be re-shown (hash only) — the panel then
          // offers the explicit reusable upgrade instead.
          const recomputed = recomputeV2Link(visitRow);
          if (recomputed) linkOut = { url: recomputed.url, expires: recomputed.expires, reusable: true };
        }
        // MB-11 (DA-38): a new/changed cleaner with no link is a
        // failure, not a 200 with reusable:false and no url — the
        // owner would otherwise believe the cleaner can open their
        // cabinet. (The name/profile writes above stand; retrying
        // set_cleaner re-mints the link.)
        if ((changed || firstAssignment) && !linkOut) {
          logErr("set_cleaner", "cleaner link issue failed");
          return json(502, { ok: false, error: "cleaner_link_failed" });
        }
      }
      // §8: the client learns about a cleaner change in advance. A
      // replacement, or a first assignment after confirmation, emails the
      // client (a first assignment before confirmation is covered by the
      // confirmation email itself).
      let cleanerEmailSent = false;
      if (row && changed) {
        await logEvent(row.id, bookingId, "owner", "entry_revoked");
      }
      if (row && (changed || (!prevCleaner && wasConfirmed))) {
        await logEvent(row.id, bookingId, "owner", "cleaner_changed", { from: prevCleaner || null, to: name });
        cleanerEmailSent = await sendShortClientEmail({
          secretKey: STRIPE_SECRET_KEY,
          customer,
          bookingId,
          subject: "Your cleaner has changed — Gatehouse Home Cleaning",
          heading: "Your cleaner has changed",
          lines: [
            `Your cleaning will now be done by ${name}.`,
            "Nothing else about your visit changes — same date, same price.",
          ],
          buttonLabel: "Your visit",
        });
      }
      log("set_cleaner", { booking: bookingId, cleanerEmailSent });
      return json(200, {
        ok: true,
        cleaner_name: name,
        cleaner_email_sent: cleanerEmailSent,
        cleaner_profile: nextProfile,
        cleaner_profile_saved: profileSaved,
        ...(teamLink ? partnerFields(teamLink, partner) : {}),
        ...(linkOut ? { url: linkOut.url, expires: linkOut.expires, reusable: linkOut.reusable } : { reusable: false }),
      });
    }

    if (action === "set_access_notes") {
      // Owner correction of the visit's entry note. Stored ONLY in
      // gh_visit_access — never in Stripe metadata or the visit row —
      // so a later hydration cannot resurrect stale text, and secrets
      // never enter the shared customer record.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      const value = (parsed.data.access_notes ?? "").trim().slice(0, 1000);
      if (unsafeEntryNote(value, "", value ? await readEntry(row.id) : null)) return json(400, { ok: false, error: "secret_in_note" });
      const okUpd = "entry_epoch" in row
        ? !await writeEntry(row, { action: "note", note: value })
        : await saveAccessNote(row.id, bookingId, value);
      if (!okUpd) return json(500, { ok: false, error: "update_failed" });
      await logEvent(row.id, bookingId, "owner", "access_notes_updated", { length: value.length });
      log("set_access_notes", { booking: bookingId });
      return json(200, { ok: true, access_notes: value });
    }

    if (action === "set_access_secret") {
      // H5: the owner sets the entry code for a SCHEDULED re-clean —
      // the code the client gave them by phone/text when the client
      // cannot re-save it themselves on /visit. The original access
      // row was deleted when the report was sent, so without this the
      // re-clean cleaner has no lock code. Encrypted at rest via
      // saveAccess (AES-256-GCM); the secret is never logged, never
      // mirrored to Stripe metadata, never returned in a response.
      // Only for a scheduled re-clean: the original visit's entry is
      // the client's to save on /visit.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      const recleanScheduled = row.reclean_status === "scheduled"
        || latestIssueDecision(events)?.decision === "reclean"
        || (typeof latestEvent(events, "issue_resolved")?.detail?.["reclean_date"] === "string");
      if (!recleanScheduled) {
        return json(409, { ok: false, error: "no_reclean_scheduled" });
      }
      const secret = (parsed.data.secret ?? "").trim();
      if (!secret) return json(400, { ok: false, error: "secret_required" });
      const note = (parsed.data.note ?? "").trim().slice(0, 500);
      const recleanCleanerId = (row as unknown as { reclean_cleaner_id?: string | null }).reclean_cleaner_id
        ?? (row as unknown as { cleaner_id?: string | null }).cleaner_id ?? null;
      const recleanDate = (row as unknown as { reclean_date?: string | null }).reclean_date
        // DA-01: the re-clean date lives on the issue_decision event
        // (issue_arrange_reclean logs it there); the issue_resolved
        // event carries it only for the legacy resolve path. When
        // both exist, the NEWER agreement wins (see journalRecleanDate
        // in api/cleaner.ts).
        ?? (() => {
          const decisionEv = latestEvent(events, "issue_decision");
          const resolvedEv = latestEvent(events, "issue_resolved");
          const valid = (d: unknown): string | null =>
            typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
          const dValid = latestIssueDecision(events)?.decision === "reclean"
            ? valid(decisionEv?.detail?.["reclean_date"])
            : null;
          const rValid = valid(resolvedEv?.detail?.["reclean_date"]);
          if (decisionEv && resolvedEv) {
            return resolvedEv.created_at > decisionEv.created_at ? rValid : dValid;
          }
          return dValid ?? rValid;
        })()
        ?? row.visit_date ?? null;
      if (unsafeEntryNote(note, secret, note ? await readEntry(row.id) : null)) return json(400, { ok: false, error: "secret_in_note" });
      if ("entry_epoch" in row) {
        if (row.reclean_status !== "scheduled") return json(409, { ok: false, error: "no_reclean_scheduled" });
        const error = await writeEntry(row, { action: "save", method: "arrange", note, secret,
          secretAction: "replace", lockup: (row as { lockup_on?: string }).lockup_on });
        if (error) return json(error === "entry_changed" ? 409 : 502, { ok: false, error });
        await logEvent(row.id, bookingId, "owner", "entry_secret_set", { reclean_date: recleanDate ?? "" });
        return json(200, { ok: true, entry_saved: true });
      }
      const saved = await saveAccess({
        visitId: row.id, bookingId, method: "arrange",
        note, secret, secretAction: "replace",
        cleanerId: recleanCleanerId,
        visitDate: recleanDate,
      });
      if (!saved.ok) {
        return json(502, { ok: false, error: saved.error ?? "db_error" });
      }
      await logEvent(row.id, bookingId, "owner", "entry_secret_set", { reclean_date: recleanDate ?? "" });
      log("set_access_secret", { booking: bookingId });
      return json(200, { ok: true, entry_saved: true, expires_at: saved.row?.expires_at ?? null });
    }

    if (action === "charge_fee") {
      // Cancellation fee as its OWN durable obligation (RA, N08):
      // own pinned amount, own state, own intent, own recovery.
      // It never shares the cleaning payment's idempotency key, its
      // journal events, or gh_last_payment — writing a fee intent id
      // into gh_last_payment was exactly how the timer sync once
      // marked an unpaid cleaning "paid" from another booking's fee.
      // A card decline or an unknown outcome is never "fixed" by
      // blindly creating a new fee payment: decline is an established
      // failure (fee_failed, retry allowed), unknown keeps the claim
      // (fee_pending) and the next attempt reconciles first.
      const cancelled = row ? row.status === "cancelled" : state === "cancelled";
      if (!cancelled) {
        return json(409, { ok: false, error: "not_cancelled" });
      }
      if (!row) {
        // No row, no durable fee record: shared metadata alone never
        // authorizes a fee charge (same rule as the cleaning charge).
        return json(409, { ok: false, error: "no_fee_record" });
      }
      const journal = await loadCancellationJournal(row.id);
      if (!journal.ok) return json(502, { ok: false, error: "db_unreadable" });
      if (freeCancellation(row.checklist, journal.rows, row.id)) return json(409, { ok: false, error: "no_fee_due" });
      const cancelEv = latestEvent(journal.rows, "visit_cancelled");
      const feeCents = typeof cancelEv?.detail?.["fee_cents"] === "number"
        ? (cancelEv.detail["fee_cents"] as number)
        : NaN;
      if (!Number.isFinite(feeCents) || feeCents <= 0) {
        return json(409, { ok: false, error: "no_fee_due" });
      }
      // LB-05 (DA-37): the fee is 0 (no fee) or exactly $25 — the
      // cancelFeeCents rule. Any other journal amount is corrupt
      // (or from another rule) and must never be charged.
      if (feeCents !== 2500) {
        await logEvent(row.id, bookingId, "system", "fee_basis_mismatch", {
          journal_cents: feeCents, reason: "fee_not_in_allowlist",
        });
        return json(409, {
          ok: false, error: "fee_basis_mismatch", reason: "fee_not_in_allowlist",
          fee_cents: feeCents,
        });
      }
      // G3: verifyIntentForObligation is the CLEANING obligation's
      // verifier — it returns "wrong_kind" for ANY intent whose gh_kind
      // is cancellation_fee, so using it here made every genuine fee
      // intent "mismatch": the intent was silently dropped and
      // charge_fee created a fresh one on top of it (a succeeded fee
      // intent was ignored and charged twice; a processing one was
      // doubled too). A fee intent is verified as a fee: kind must BE
      // cancellation_fee, and amount, currency, customer and booking
      // must match this fee obligation. Any mismatch refuses (409)
      // instead of charging the wrong amount.
      const feeIntentMismatch = (
        intent: FoundIntent,
        obligation: { amountCents: number; currency: string; customerId: string; bookingId: string },
      ): string | null => {
        if (intent.metadata?.["gh_kind"] !== "cancellation_fee") return "wrong_kind";
        if (intent.amount !== obligation.amountCents) return "amount_mismatch";
        if (intent.currency && intent.currency !== obligation.currency) return "currency_mismatch";
        if (intent.customer && intent.customer !== obligation.customerId) return "customer_mismatch";
        const bound = intent.metadata?.["gh_booking_id"];
        if (!bound || bound !== obligation.bookingId) return "booking_mismatch";
        return null;
      };
      const feeRowRes = await dbSelectStrict<{ fee_status: string | null; fee_intent_id: string | null; fee_amount_cents: number | null }>(
        "gh_visits",
        `id=eq.${row.id}&limit=1`,
      );
      if (!feeRowRes.ok) return json(502, { ok: false, error: "db_error" });
      const feeRow = feeRowRes.rows[0] ?? null;
      if (feeRow?.fee_status === "fee_paid"
        || journal.rows.some((e) => e.event === "fee_charged" || e.event === "cancellation_fee_paid")) {
        return json(200, { ok: true, already: true, fee_cents: feeCents });
      }
      // Old owner cancellations did not distinguish a client's request from
      // an operational cancellation. They cannot authorize a new charge.
      if (cancelEv?.actor !== "client" && !(cancelEv?.actor === "owner" && cancelEv.detail?.["requested_by"] === "client")) {
        return json(409, { ok: false, error: "no_fee_due" });
      }
      // Older cancellations have no eligibility snapshot. Only the schedule
      // that existed at cancellation can authorize collecting their recorded fee.
      const snapshot = cancelEv?.detail?.["confirmed_at_cancellation"];
      const eligible = typeof snapshot === "boolean" ? snapshot : Boolean(cancelEv && activeVisitConfirmation(
        journal.rows.filter((e) => e.created_at < cancelEv.created_at),
      ));
      if (!eligible) return json(409, { ok: false, error: "no_fee_due" });
      // G3: verify the fee amount against the basis before charging.
      // The journal's visit_cancelled event is the basis; the amount a
      // previous charge_fee claim pinned on the row must agree with it
      // — a pinned amount that differs means the basis moved under a
      // live fee (or the row is corrupt), and charging either number
      // would charge the wrong amount. (The shared Stripe mirror
      // gh_cancel_fee_cents is deliberately NOT a hard check here: it
      // lives on the per-email customer, so it can describe another
      // booking of the same email that cancelled last.)
      const pinnedCents = feeRow?.fee_amount_cents ?? null;
      if (pinnedCents !== null && pinnedCents !== feeCents) {
        await logEvent(row.id, bookingId, "system", "fee_basis_mismatch", {
          journal_cents: feeCents, pinned_cents: pinnedCents,
        });
        return json(409, {
          ok: false, error: "fee_basis_mismatch", reason: "pinned_amount_mismatch",
          journal_cents: feeCents, pinned_cents: pinnedCents,
        });
      }
      // The fee is THIS booking's obligation: charge THIS booking's
      // card — its card_confirmed journal event (the client's explicit
      // choice for this booking, same as chargeVisit). The shared
      // customer's gh_payment_method is overwritten by the most recent
      // card save of ANY booking of the same email, so charging it
      // could take the fee from another booking's card. When this
      // booking never confirmed a card there is no card to charge:
      // stop and tell the owner why instead of charging a card that
      // is not this booking's.
      const pm = confirmedPaymentMethodId(events) ?? "";
      if (!pm) {
        await logEvent(row.id, bookingId, "system", "fee_no_card_for_booking", { fee_cents: feeCents });
        return json(409, {
          ok: false,
          error: "no_card_for_booking",
          detail: "This booking has no confirmed card. The fee cannot be charged to another booking's card — ask the client to confirm a card for this booking (their visit link), then retry.",
        });
      }
      // Claim the fee obligation: only an unpaid or previously-failed
      // fee can be claimed; a pending fee is someone else's in-flight
      // attempt and must not be double-claimed.
      const claimed = await dbUpdateCount(
        "gh_visits",
        `id=eq.${row.id}&or=(fee_status.is.null,fee_status.eq.fee_failed)`,
        { fee_status: "fee_pending", fee_amount_cents: feeCents },
      );
      if (claimed === 0) {
        const fresh = await dbSelectStrict<{ fee_status: string | null }>(
          "gh_visits", `id=eq.${row.id}&limit=1`,
        );
        if (fresh.ok && fresh.rows[0]?.fee_status === "fee_paid") {
          return json(200, { ok: true, already: true, fee_cents: feeCents });
        }
        return json(409, { ok: false, error: "fee_processing" });
      }
      if (claimed < 0) return json(502, { ok: false, error: "db_error" });
      const markFeePaid = async (piId: string): Promise<boolean> => {
        const n = await dbUpdateCount(
          "gh_visits",
          `id=eq.${row.id}&fee_status=eq.fee_pending`,
          { fee_status: "fee_paid", fee_intent_id: piId },
        );
        if (n === 1) return true;
        const fresh = await dbSelectStrict<{ fee_status: string | null; fee_intent_id: string | null }>(
          "gh_visits", `id=eq.${row.id}&limit=1`,
        );
        return Boolean(fresh.ok && fresh.rows[0]?.fee_status === "fee_paid" && fresh.rows[0]?.fee_intent_id === piId);
      };
      const markFeeFailed = async (): Promise<void> => {
        await dbUpdate("gh_visits", `id=eq.${row.id}`, { fee_status: "fee_failed" });
      };
      // Reconcile the fee obligation first: a known fee intent, or a
      // search for fee intents of this booking, decides everything.
      // Any failed read is UNKNOWN — the claim stays pending.
      let feeIntent: { id: string; status: string; amount: number } | null = null;
      let feeUnknown = false;
      const knownFeeId = feeRow?.fee_intent_id ?? null;
      if (knownFeeId) {
        const got = await getIntent(STRIPE_SECRET_KEY, knownFeeId);
        if (got.status === "error") {
          feeUnknown = true;
        } else if (got.intent.status === "canceled") {
          // A cancelled intent is dead: it proves nothing about the fee
          // and must not block a retry — fall through to search/create.
          // (It is not adopted, and its amount is not verified: a dead
          // intent can never charge.)
        } else {
          const mismatch = feeIntentMismatch(got.intent, {
            amountCents: feeCents, currency: "usd", customerId: customer.id, bookingId,
          });
          if (mismatch) {
            // The fee row points at an intent that is not THIS fee
            // (wrong amount, customer, booking, or not a fee intent at
            // all): refuse, do not adopt it as the fee, and do not
            // create a second intent on top of it.
            await markFeeFailed();
            return json(409, { ok: false, error: "payment_intent_mismatch", reason: mismatch });
          }
          feeIntent = got.intent;
        }
      }
      if (!feeIntent && !feeUnknown) {
        const searched = await searchIntents(STRIPE_SECRET_KEY, bookingId);
        if (searched.status === "error") {
          feeUnknown = true;
        } else {
          // MB-02: walk ALL fee intents newest-first, not just the
          // newest — a canceled newest intent must not hide an older
          // live one (which the old [0]-only search then ignored
          // while create replayed the dead intent below).
          const fee = searched.intents
            .filter((pi) => pi.metadata?.["gh_kind"] === "cancellation_fee")
            .sort((a, b) => b.created - a.created)
            .find((pi) => pi.status !== "canceled") ?? null;
          if (fee) {
            const mismatch = feeIntentMismatch(fee, {
              amountCents: feeCents, currency: "usd", customerId: customer.id, bookingId,
            });
            if (mismatch) {
              // A live fee intent for a DIFFERENT amount (or customer /
              // booking) already exists: creating another one on top of
              // it would charge twice or charge the wrong amount.
              // Refuse with the mismatch reason instead.
              await markFeeFailed();
              return json(409, { ok: false, error: "payment_intent_mismatch", reason: mismatch });
            }
            feeIntent = fee;
          }
        }
      }
      if (feeUnknown) {
        return json(502, { ok: false, error: "payment_unknown" });
      }
      if (feeIntent?.status === "succeeded") {
        if (await markFeePaid(feeIntent.id)) {
          await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
            "metadata[gh_fee_charged]": "1",
          });
          await logEvent(row.id, bookingId, "system", "fee_charged", {
            fee_cents: feeCents, payment_intent: feeIntent.id, adopted: true,
          });
          try {
            await sendFeeReceiptEmailOnce(
              STRIPE_SECRET_KEY, customer.id, bookingId, feeIntent.id, feeCents,
            );
          } catch { /* best-effort */ }
          return json(200, { ok: true, fee_cents: feeCents, payment_intent: feeIntent.id, adopted: true });
        }
        return json(502, { ok: false, error: "payment_unconfirmed" });
      }
      if (feeIntent && feeIntent.status === "processing") {
        return json(409, { ok: false, error: "fee_processing" });
      }
      let piId = feeIntent?.id ?? "";
      let piStatus = "";
      let piOk = false;
      if (feeIntent && ["requires_payment_method", "requires_confirmation", "requires_action"].includes(feeIntent.status)) {
        // Confirm the live fee intent with the CURRENT card. The key
        // is bound to (booking, intent, card): a card change is a new
        // attempt, the same card replays the unknown outcome.
        const methodHash = createHash("sha256").update(pm).digest("hex").slice(0, 12);
        const feeConfirmKey = `fee_${bookingId}_confirm_${feeIntent.id}_${methodHash}`;
        await logEvent(row.id, bookingId, "system", "fee_confirm_started", {
          payment_intent: feeIntent.id, key: feeConfirmKey,
        });
        let res: { ok: boolean; status: number; data: Record<string, unknown> };
        try {
          res = await confirmIntent(STRIPE_SECRET_KEY, feeIntent.id, pm, feeConfirmKey);
        } catch {
          await logEvent(row.id, bookingId, "system", "fee_confirm_attempt", {
            payment_intent: feeIntent.id, outcome: "unknown",
          });
          return json(502, { ok: false, error: "payment_unknown" });
        }
        piOk = res.ok;
        piStatus = String(res.data["status"] ?? "");
        piId = feeIntent.id;
        await logEvent(row.id, bookingId, "system", "fee_confirm_attempt", {
          payment_intent: feeIntent.id, outcome: piOk ? piStatus : "failed",
        });
      } else if (!feeIntent) {
        // No fee intent yet: create exactly one, under the fee's own
        // idempotency key. A retry after an unknown create finds the
        // intent by search above instead of creating a second one.
        // MB-02: the key is bound to (booking, amount, card) like the
        // cleaning key — the old bare `fee_<bid>` replayed a canceled
        // intent on every retry, so a dead intent made the $25
        // uncollectable. A new card is a new attempt (new key); the
        // same card replays the same key (no double charge).
        const createMethodHash = createHash("sha256").update(pm).digest("hex").slice(0, 12);
        const feeCreateKey = `fee_${bookingId}_${feeCents}_${createMethodHash}`;
        let pi: { ok: boolean; status: number; data: Record<string, unknown> };
        try {
          pi = await stripePost(
            STRIPE_SECRET_KEY,
            "/payment_intents",
            {
              amount: String(feeCents),
              currency: "usd",
              customer: customer.id,
              payment_method: pm,
              off_session: "true",
              confirm: "true",
              description: `Gatehouse late-cancellation fee — booking ${bookingId}`,
              "metadata[gh_booking_id]": bookingId,
              "metadata[gh_kind]": "cancellation_fee",
            },
            feeCreateKey,
          );
        } catch {
          await logEvent(row.id, bookingId, "system", "fee_create_unknown", { key: feeCreateKey });
          return json(502, { ok: false, error: "payment_unknown" });
        }
        piOk = pi.ok;
        piStatus = String(pi.data["status"] ?? "");
        piId = String(pi.data["id"] ?? "");
        if (piId) {
          await dbUpdate("gh_visits", `id=eq.${row.id}`, { fee_intent_id: piId });
        }
      }
      if (piOk && piStatus === "succeeded" && piId) {
        if (await markFeePaid(piId)) {
          await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
            "metadata[gh_fee_charged]": "1",
          });
          await logEvent(row.id, bookingId, "system", "fee_charged", {
            fee_cents: feeCents, payment_intent: piId,
          });
          try {
            await sendFeeReceiptEmailOnce(
              STRIPE_SECRET_KEY, customer.id, bookingId, piId, feeCents,
            );
          } catch { /* best-effort */ }
          log("charge_fee", { booking: bookingId, feeCents });
          return json(200, { ok: true, fee_cents: feeCents, payment_intent: piId });
        }
        return json(502, { ok: false, error: "payment_unconfirmed" });
      }
      const errMsg = piStatus || "fee charge failed";
      await markFeeFailed();
      await logEvent(row.id, bookingId, "system", "fee_failed", { detail: errMsg.slice(0, 200) });
      logErr("charge_fee", errMsg);
      return json(402, {
        ok: false,
        error: piStatus === "requires_action" ? "payment_requires_action" : "fee_charge_failed",
        detail: errMsg,
      });
    }

    if (action === "delete_card") {
      // Remove the saved card (e.g. the client cancelled and asked for
      // the card to be deleted). Detach at Stripe and clear our pointer.
      // P10: the card to detach is THIS booking's card — its own
      // card_confirmed journal event — never the shared customer's
      // metadata pointer, which may describe another booking's card.
      // Detaching the wrong card would unbind a card that belongs to a
      // different visit.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      // Card activity must not fall out of the general 60-event window.
      const cardEvents = await dbSelectStrict<BookingEvent>("gh_events",
        `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.card_confirmed&order=created_at.desc,id.desc&limit=1`);
      if (!cardEvents.ok) return json(502, { ok: false, error: "db_unreadable" });
      const pm = confirmedPaymentMethodId(cardEvents.rows) ?? "";
      if (!pm) {
        return json(409, { ok: false, error: "no_card_for_booking" });
      }
      const removals = await dbSelectStrict<BookingEvent>("gh_events",
        `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.card_removed&detail->>payment_method_id=eq.${encodeURIComponent(pm)}&created_at=gte.${encodeURIComponent(cardEvents.rows[0].created_at)}&limit=1`);
      if (!removals.ok) return json(502, { ok: false, error: "db_unreadable" });
      if (removals.rows.length > 0) return json(200, { ok: true, card_deleted: true, already: true });
      {
        const det = await stripePost(STRIPE_SECRET_KEY, `/payment_methods/${pm}/detach`, {}, `gh-detach-${bookingId}-${pm}`);
        if (!det.ok) {
          // Recover a successful detach whose journal write failed, even
          // after Stripe's idempotency retention window has elapsed.
          const current = await stripeGet(STRIPE_SECRET_KEY, `/payment_methods/${pm}`);
          if (!current.ok || current.data["id"] !== pm || current.data["customer"] !== null) {
            logErr("delete_card", `stripe ${det.status}`);
            return json(502, { ok: false, error: "stripe_error" });
          }
        }
      }
      const recorded = await logEventStrict(row.id, bookingId, "owner", "card_removed", { payment_method_id: pm });
      if (!recorded) return json(503, { ok: false, card_deleted: true, error: "card_removal_not_recorded" });
      // C6: with the card gone, "card_ready" would be a lie the panel
      // keeps showing — drop that state back to awaiting_card. Any
      // other state (approved, paid, ...) is left alone: detaching a
      // card must never silently erase an approval or a payment.
      // The shared pointer is cleared only when it names THIS card —
      // another booking's pointer must survive untouched.
      await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
        ...(meta["gh_payment_method"] === pm ? { "metadata[gh_payment_method]": "" } : {}),
        ...(state === "card_ready" ? { "metadata[gh_state]": "awaiting_card" } : {}),
      });
      log("delete_card", { booking: bookingId });
      return json(200, { ok: true, card_deleted: true });
    }

    if (action === "client_link") {
      // Owner copy of the client's cabinet link: mint a fresh bt token for
      // this booking (same v2 construction the quote flow uses) so the
      // owner can send the cabinet link personally instead of relying on
      // the auto-emails. The visit row carries no email (VisitRowLite has
      // no email field), so the address comes from the Stripe customer
      // record, exactly like cleaner_link's create path does.
      const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
      const email = custRes.ok && typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : null;
      const name = custRes.ok && typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : null;
      if (!email) return json(502, { ok: false, error: "no_client_email" });
      const token = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
        bid: bookingId,
        email,
        name: name ?? "",
        ts: Math.floor(Date.now() / 1000),
      });
      await logEvent(null, bookingId, "owner", "client_link_issued");
      return json(200, {
        ok: true,
        url: `${gatehouseSiteOrigin()}/visit?bt=${encodeURIComponent(token)}`,
      });
    }

    if (action === "return_report") {
      // Owner sends the cleaner's report back with a note. The cleaner
      // sees the note when they reopen their link; nothing reaches the
      // client and no clock or charge state changes.
      // O1: a PUBLISHED report can also be returned — but only while a
      // customer issue is open. That is exactly the fix flow: the charge
      // is already blocked by the open issue, the published report stays
      // visible to the client (report_sent_at is kept), and the cleaner
      // fixes + resubmits; the owner's resend (optionally with
      // resolve_issue) supersedes it. Returning a sent report with no
      // open issue is refused: the 24h clock would keep running mid-fix.
      if (!dbConfigured()) {
        return json(501, { ok: false, error: "db_not_configured" });
      }
      const visit = await latestVisit(bookingId);
      if (!visit) return json(404, { ok: false, error: "visit_not_found" });
      const issueIsOpen = row
        ? issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null).open
        : false;
      const returnable = visit.report_status === "submitted"
        || (visit.report_status === "sent" && issueIsOpen);
      if (!returnable) {
        return json(409, { ok: false, error: "report_not_submitted", report_status: visit.report_status });
      }
      // P7: returning the report must not race a charge in flight — a
      // stuck intent adopted as paid after the return would charge for
      // a report the owner just sent back. Refuse while a charge is in
      // flight; the owner retries once the charge settles.
      if (visit.status === "payment_pending") {
        return json(409, { ok: false, error: "payment_in_flight" });
      }
      const noteText = (parsed.data.note ?? "").trim();
      const room = parsed.data.correction_room?.trim();
      if (room && (!visit.checklist?.rooms?.some((r) => r.name === room) || !noteText)) return json(400, { ok: false, error: "correction_details_required" });
      if (visit.checklist?.rooms?.some((r) => r.result) && (!room || !noteText)) return json(400, { ok: false, error: "correction_details_required" });
      let corrected = visit.checklist;
      if (visit.checklist?.rooms && (room || visit.report_status === "sent")) {
        let previous = visit.checklist.previous_report;
        if (visit.report_status === "sent") {
          const snapshot = await dbSelectStrict<{ storage_path: string }>("gh_photos", `visit_id=eq.${visit.id}&kind=neq.client&limit=200`);
          if (!snapshot.ok) return json(502, { ok: false, error: "db_unavailable" });
          previous = { rooms: customerRooms(visit.checklist.rooms), paths: snapshot.rows.map((p) => p.storage_path) };
        }
        corrected = { ...visit.checklist, previous_report: previous, delivery: undefined, correction_note: undefined,
          ...(room ? { correction: { room, task: noteText } } : {}),
          rooms: visit.checklist.rooms.map((r) => r.name === room ? { ...r, result: undefined, client_requested_skip: undefined } : r) };
      }
      // An unpublished team correction reopens only the responsible
      // cleaner. The other submission stays frozen, including on retries.
      if (corrected && room && visit.report_status === "submitted" && !corrected.previous_report &&
          activePartner(visit) && corrected.lead_done && corrected.partner_done) {
        const role = partnerRoomNames(corrected.rooms).has(room) ? "partner" : "lead";
        corrected.team_correction = true;
        delete corrected.submitted_at;
        if (role === "partner") delete corrected.partner_done;
        else delete corrected.lead_done;
        corrected.team_revisions = { ...corrected.team_revisions, [role]: randomBytes(16).toString("hex") };
      }
      // L1: claim the report state this return was decided on — a
      // concurrent return, or a return racing a cleaner re-publish,
      // must not silently overwrite. The claim matches the
      // report_status the returnable check above just read (submitted,
      // or sent with an open issue): if another write moved the row
      // first, the claim loses and the caller gets the current state
      // instead of a success for a return that never landed.
      const returned = await dbUpdateCount("gh_visits", `id=eq.${visit.id}&report_status=eq.${visit.report_status}`, { report_status: "returned", ...(corrected ? { checklist: corrected } : {}) });
      if (returned === 0) {
        const fresh = await latestVisit(bookingId);
        return json(409, {
          ok: false, error: "report_state_changed",
          report_status: fresh?.report_status ?? visit.report_status,
          hint: "The report moved to a different state before this return landed. Reload the visit and try again.",
        });
      }
      if (returned < 0) return json(502, { ok: false, error: "db_error" });
      await logEvent(visit.id, bookingId, "owner", "report_returned", { note: noteText });
      log("return_report", { booking: bookingId });
      return json(200, { ok: true, report_status: "returned" });
    }

    if (action === "preview_link") {
      // Fresh personal links so the owner can preview exactly what the
      // customer sees (report + visit pages) before publishing.
      // P0-4: these tokens carry preview: true — /visit, /report,
      // /api/card-status and /api/create-checkout-session refuse every
      // visit change for them, so the preview is read-only server-side.
      const email = row?.client_email || (typeof customer.email === "string" ? customer.email : "");
      const name = typeof customer.name === "string" ? customer.name : "";
      if (!email) return json(400, { ok: false, error: "no_client_email" });
      const token = encryptBookingPayload(bookingLinkSecret(STRIPE_SECRET_KEY), {
        bid: bookingId, email, name, ts: Math.floor(Date.now() / 1000), preview: true,
      });
      return json(200, {
        ok: true,
        report_url: `${gatehouseSiteOrigin()}/report?bt=${token}`,
        visit_url: `${gatehouseSiteOrigin()}/visit?bt=${token}`,
      });
    }

    if (action === "owner_photo_sign" || action === "owner_photo_register" || action === "owner_photo_delete") {
      // Owner fallback: photos the cleaner sent another way (text/email)
      // can be uploaded into the same visit by the owner.
      if (!row) return json(404, { ok: false, error: "visit_not_found" });
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (action === "owner_photo_sign") {
        const room = typeof body["room"] === "string" ? (body["room"] as string).slice(0, 60) : "";
        if (!room) return json(400, { ok: false, error: "invalid_room" });
        // MB-18 (DA-32): the room is validated against the stored
        // work scope — the same rule as the cleaner path
        // (api/cleaner.ts photo_sign) — not just non-empty.
        const scopeRooms = ownerScopeRooms(row as unknown as { checklist?: unknown; service?: string | null });
        if (!scopeRooms.includes(room) && room !== "Other areas") {
          return json(400, { ok: false, error: "invalid_room" });
        }
        if (roomPhotosBlocked(row.checklist, row.no_photo_zones, room)) return json(403, { ok: false, error: "photo_not_allowed" });
        const slug = room.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "room";
        const objectPath = `visits/${row.id}/${slug}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.jpg`;
        const signed = await storageSignUpload(objectPath);
        if (!signed) return json(502, { ok: false, error: "storage_error" });
        return json(200, { ok: true, upload_url: signed.signedUrl, storage_path: objectPath });
      }
      if (action === "owner_photo_register") {
        const room = typeof body["room"] === "string" ? (body["room"] as string).slice(0, 60) : "";
        const kind = body["kind"] === "before" ? "before" : "after";
        const storagePath = typeof body["storage_path"] === "string" ? (body["storage_path"] as string) : "";
        if (!room || !storagePath.startsWith(`visits/${row.id}/`)) {
          return json(400, { ok: false, error: "invalid_photo" });
        }
        // MB-18 (DA-32): the room is validated against the stored
        // work scope — the same rule as the cleaner path
        // (api/cleaner.ts photo_register) — a photo for an invented
        // room never registers.
        const scopeRooms = ownerScopeRooms(row as unknown as { checklist?: unknown; service?: string | null });
        if (!scopeRooms.includes(room) && room !== "Other areas") {
          return json(400, { ok: false, error: "invalid_room" });
        }
        if (roomPhotosBlocked(row.checklist, row.no_photo_zones, room)) return json(403, { ok: false, error: "photo_not_allowed" });
        const info = await storageObjectInfo(storagePath);
        if (!info) return json(502, { ok: false, error: "storage_error" });
        if (!ALLOWED_PHOTO_TYPES.includes(info.contentType) || info.size <= 0 || info.size > MAX_PHOTO_BYTES) {
          await storageRemove(storagePath);
          return json(400, { ok: false, error: "invalid_photo_file" });
        }
        const listPhotos = async () =>
          dbSelect<{ id: string; room: string; storage_path: string; kind: string }>(
            "gh_photos",
            `visit_id=eq.${row.id}&order=created_at.asc&limit=200`,
          );
        const existing = await listPhotos();
        if (existing.some((p) => p.storage_path === storagePath)) {
          return json(200, { ok: true, already: true });
        }
        // MB-21 (DA-21, owner part): the same cap 60 as the cleaner
        // path (api/cleaner.ts) — the client report only shows 60
        // photos, so a 61st owner photo would be silently invisible.
        if (existing.length >= 60) return json(400, { ok: false, error: "too_many_photos" });
        const newRow = {
          visit_id: row.id, room, storage_path: storagePath, kind, note: "Added by the owner",
        };
        // MB-18: the cleaner path's upsert + retry — a conditional
        // upsert on the photo's unique key (storage_path, migration
        // 20261113_photo_storage_path_unique) collapses concurrent
        // retries into one row; the upsert returns null while the
        // unique index does not exist yet, so fall back to the plain
        // insert instead of failing a valid registration — and
        // re-read after each failure, so a row that appeared
        // meanwhile means the register already landed.
        for (let attempt = 0; attempt < 3; attempt++) {
          const claimed = await dbUpsert<{ id: string }>("gh_photos", newRow, "storage_path");
          if (claimed) {
            await logEvent(row.id, bookingId, "owner", "owner_photo_added", { room, kind });
            return json(200, { ok: true, photo_id: claimed.id });
          }
          if ((await listPhotos()).some((p) => p.storage_path === storagePath)) {
            return json(200, { ok: true, already: true });
          }
          const inserted = await dbInsert<{ id: string }>("gh_photos", newRow);
          if (inserted) {
            await logEvent(row.id, bookingId, "owner", "owner_photo_added", { room, kind });
            return json(200, { ok: true, photo_id: inserted.id });
          }
          if ((await listPhotos()).some((p) => p.storage_path === storagePath)) {
            return json(200, { ok: true, already: true });
          }
          if (attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 250 : 700));
        }
        return json(502, { ok: false, error: "db_error" });
      }
      const photoId = typeof body["photo_id"] === "string" ? (body["photo_id"] as string) : "";
      const photos = await dbSelect<{ id: string; storage_path: string }>(
        "gh_photos", `visit_id=eq.${row.id}&id=eq.${encodeURIComponent(photoId)}&limit=1`,
      );
      const target = photos[0];
      if (!target) return json(404, { ok: false, error: "photo_not_found" });
      if (row.report_status !== "sent" && row.checklist?.previous_report?.paths.includes(target.storage_path)) return json(409, { ok: false, error: "published_photo" });
      await dbDelete("gh_photos", `id=eq.${target.id}&visit_id=eq.${row.id}`);
      await storageRemove(target.storage_path);
      await logEvent(row.id, bookingId, "owner", "owner_photo_deleted", {});
      return json(200, { ok: true });
    }

    return json(400, { ok: false, error: "invalid_request" });
  } catch (error: unknown) {
    console.error(JSON.stringify({
      requestId, step: "unexpected",
      error: error instanceof Error ? error.message : String(error),
    }));
    return res.status(500).json({ requestId, ok: false, error: "server_error" });
  }
}
