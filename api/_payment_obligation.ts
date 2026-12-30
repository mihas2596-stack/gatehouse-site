import { teamApprovalOnly, allRoomsSkipped, type Checklist } from "./_room_report.js";
// Shared charge flow (RA01–RA13): ONE implementation for the three
// payment paths — client Approve, owner charge, 24h timer cron.
//
// The obligation is per VISIT (one cleaning payment), never per
// publication and never from shared customer metadata:
//   - amount: the visit row's pinned amount_cents only;
//   - publication: the row's report_sent_at + the journal's latest
//     report_sent version (consent binding, not money);
//   - basis: the client's own fresh approval of the current report, or
//     the 24h timer rule (no issue ever, not bounced, 24h+ elapsed).
//   - claim: an atomic row transition report_sent → payment_pending
//     (CAS on status + report_status + issue_open + publication time)
//     is the boundary an issue/cancel must beat. An issue landing
//     before the claim blocks the charge; one landing after the claim
//     but before the intent is created is caught by a fresh re-check
//     just before the create (C11, 09.11.2026) and blocks it too,
//     releasing the claim. Only an issue landing after the Stripe
//     create call has started can still complete — and it stays open
//     (never silently cleared), and the issue response must say so
//     honestly.
//   - reconciliation runs BEFORE any create: known intent ids are read
//     directly from Stripe, then search (paginated, fail-closed). Any
//     unknown outcome refuses a new charge.
//   - the paid write is verified by changed-row count; an unverified
//     write surfaces as payment_unconfirmed, never as success.

import {
  applyEarlierDispute, dbSelectStrict, dbUpdateCount, logEvent, logEventStrict,
} from "./_db.js";
import {
  paymentBasis, issueStateFrom, clientApprovedEvent, everWaivedDecision,
} from "./_payment_basis.js";
import {
  confirmedDateOf, effectiveVisitDate, isFutureVisitDate,
} from "./_visit_date.js";
import {
  reconcileIntent, confirmIntent, confirmAttemptKey, createChargeKey, type FoundIntent,
} from "./_payment_intent.js";

export type ObligationRow = {
  checklist?: Checklist | null;
  id: string;
  booking_id: string;
  status: string | null;
  report_status: string | null;
  amount_cents: number | null;
  client_email: string | null;
  report_sent_at: string | null;
  issue_open: boolean | null;
  issue_ever: boolean | null;
  report_bounced: boolean | null;
  payment_intent_id: string | null;
  // Payment-date gate (B): the scheduled visit date. loadRow selects
  // all columns, so this is present at runtime; the confirmed date
  // comes from the journal (confirmedDateOf) and wins over it.
  visit_date: string | null;
  // Waive durability (fix round 2): the `charge_waived` column
  // (migration 20261112_charge_waived). Absent (not yet migrated) =
  // undefined at runtime, which reads as "not waived" — the journal
  // check below is the authority until the column exists.
  charge_waived?: boolean | null;
};

export type ObligationEvent = {
  event: string;
  detail: Record<string, unknown> | null;
  created_at: string;
};

export type ChargeDeps = {
  setCustomerMeta: (patch: Record<string, string>) => Promise<void>;
  sendReceipt: (amountCents: number) => Promise<boolean>;
  sendPaymentFailedEmail: (visitId: string | null) => Promise<void>;
};

export type ChargeOutcome =
  | { outcome: "paid"; payment_intent: string; adopted: boolean; receipt_sent: boolean }
  | { outcome: "blocked"; error: string; pinned_cents?: number }
  | { outcome: "processing"; payment_intent?: string }
  // 3DS (H1): a failed charge that needs cardholder authentication
  // carries the PaymentIntent id and its client_secret, so the client
  // can complete the challenge with Stripe.js (handleCardAction) and
  // then re-approve. Without them the card is unpayable: the server
  // cannot do 3DS, and the client has no secret to present.
  | { outcome: "failed"; error: string; detail: string; status?: string; payment_intent?: string; client_secret?: string; confirmation_method_id?: string }
  | { outcome: "unknown"; error: string; payment_intent?: string }
  | { outcome: "mismatch"; error: string; detail: string };

async function loadRow(bookingId: string, visitId?: string): Promise<{ ok: boolean; row: ObligationRow | null }> {
  const r = await dbSelectStrict<ObligationRow>(
    "gh_visits",
    `booking_id=eq.${encodeURIComponent(bookingId)}${visitId ? `&id=eq.${encodeURIComponent(visitId)}` : ""}&order=visit_no.desc&limit=1`,
  );
  if (!r.ok) return { ok: false, row: null };
  return { ok: true, row: r.rows[0] ?? null };
}

function scopedJournalFilter(visitId?: string): string {
  return visitId ? `&or=(visit_id.eq.${encodeURIComponent(visitId)},visit_id.is.null)` : "";
}

async function loadEvents(bookingId: string, visitId?: string): Promise<{ ok: boolean; events: ObligationEvent[] }> {
  const r = await dbSelectStrict<ObligationEvent>(
    "gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}${scopedJournalFilter(visitId)}&order=created_at.desc&limit=60`,
  );
  if (!r.ok) return { ok: false, events: [] };
  return { ok: true, events: r.rows };
}

function latestSent(events: ObligationEvent[]): ObligationEvent | null {
  let best: ObligationEvent | null = null;
  for (const e of events) {
    if (e.event !== "report_sent") continue;
    if (!best || e.created_at > best.created_at) best = e;
  }
  return best;
}

// N07: a publication counts as DELIVERED for the timer only when the
// journal proves the report email went out (email_sent === true).
// A report_sent event with email_sent false — or no event at all —
// is an unproven delivery and can never start the 24h clock, even if
// the row already says "sent" (the exact failure the audit
// reproduced: CAS landed, the bounced-flag write failed, the timer
// charged at +25h for a report the client never received).
function currentDeliveryProven(events: ObligationEvent[], publishedAt: string | null): boolean {
  const sent = latestSent(events);
  if (!publishedAt || sent?.detail?.email_sent !== true ||
      !(Date.parse(sent.created_at) >= Date.parse(publishedAt))) return false;
  // Check this publication's latest required reminder again immediately
  // before creating/confirming a payment. Late callbacks for an older send
  // must not block its replacement. A delay alone is not a hard bounce.
  const reminder = events.find(e => e.event === "reminder_sent" &&
    Date.parse(e.created_at) >= Date.parse(publishedAt));
  const id = reminder?.detail?.email_id;
  if (!id) return true;
  const has = (event: string) => events.some(e => e.event === event && e.detail?.email_id === id);
  return !has("reminder_bounced") && (!has("reminder_delayed") || has("reminder_delivered"));
}

function latestReturnedAfterSent(events: ObligationEvent[]): boolean {
  const sent = latestSent(events);
  if (!sent) return false;
  return events.some((e) => e.event === "report_returned" && e.created_at > sent.created_at);
}

// A declined card or a bank authentication request needs the customer.
// Do not repeat that off-session attempt on every scheduled billing run,
// even if shared Stripe metadata still says report_sent.
function timerNeedsPaymentRetry(events: ObligationEvent[], publishedAt: string | null): boolean {
  return events.some(e =>
    (e.event === "payment_failed" || e.event === "payment_requires_action") &&
    (!publishedAt || e.created_at >= publishedAt),
  );
}

function knownIntentIds(row: ObligationRow | null, events: ObligationEvent[]): string[] {
  const ids = new Set<string>();
  if (row?.payment_intent_id?.startsWith("pi_")) ids.add(row.payment_intent_id);
  for (const e of events) {
    const d = e.detail ?? {};
    const v = d["payment_intent"] ?? d["payment_intent_id"] ?? d["pi"];
    if (typeof v === "string" && v.startsWith("pi_")) ids.add(v);
  }
  return [...ids];
}

type StripePost = (
  path: string, params: Record<string, string>, idemKey?: string,
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;

async function stripePost(secretKey: string, ...args: Parameters<StripePost>): ReturnType<StripePost> {
  const [path, params, idemKey] = args;
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idemKey ? { "Idempotency-Key": idemKey } : {}),
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(15000),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, data };
}

export type ChargeInput = {
  // A scoped customer link may authorize one specific visit within a booking.
  expectedVisitId?: string;
  secretKey: string;
  bookingId: string;
  customerId: string;
  customerEmail?: string | null;
  paymentMethod: string;
  source: "client_approve" | "owner_charge" | "timer_24h";
  allowedBases: Array<"client_approved" | "timer_rule">;
  requestedAmountCents?: number | null;
  seenPublicationId?: string | null;
  nowMs: number;
  deps: ChargeDeps;
};

// MB-07/DA-16: a dispute resolved so the visit could be paid must not
// stay closed when the charge then fails to settle. The old helper
// reopened only on a TERMINAL charge failure; blocked/unknown outcomes
// (basis lost between the resolve and the charge, a mismatched intent,
// a lost Stripe response, a DB read failure) left the same hole: no
// payment, no open issue, no timer — a closed dispute the owner never
// sees again. Reopen on every unsettled outcome: an open issue blocks
// future charges until it is resolved again, and a paid visit with an
// open issue is the honest post-payment state (RA07). Never reopen
// when the visit is paid/cancelled/refunded, when the charge was
// waived (terminal), while a 3DS challenge is still live
// (payment_requires_action — the client completes it and re-approves),
// or while an intent is still processing (the money may still land).
// Reads FRESH journal state: an issue that opened during the charge
// is already open and needs no reopen, and a visit that was never
// disputed has nothing to reopen. Only a RESOLVED dispute reopens:
// an issue_resolved event newer than the latest issue_opened proves
// the dispute was closed for this charge. The row update is verified
// by changed-row count; a lost race (the owner or client reopened it
// first) is a no-op.
export async function reopenIssueAfterUnsettledCharge(
  bookingId: string,
  source: string,
  outcome: ChargeOutcome,
  expectedVisitId?: string,
): Promise<void> {
  if (outcome.outcome === "processing") return;
  if (outcome.outcome === "failed" && outcome.error === "payment_requires_action") return;
  const freshEv = await loadEvents(bookingId, expectedVisitId);
  if (!freshEv.ok) return;
  const freshEvents = freshEv.events;
  const freshRow = await loadRow(bookingId, expectedVisitId);
  if (!freshRow.ok || !freshRow.row) return;
  const row = freshRow.row;
  if (row.status === "paid" || row.status === "cancelled" || row.status === "refunded") return;
  if (everWaivedDecision(freshEvents) || row.charge_waived === true) return;
  const issue = issueStateFrom(
    freshEvents,
    row.issue_open ?? null,
    row.issue_ever ?? null,
  );
  if (!issue.ever || issue.open) return;
  let openedAt = "";
  let resolvedAt = "";
  for (const e of freshEvents) {
    if (e.event === "issue_opened" && e.created_at > openedAt) openedAt = e.created_at;
    if (e.event === "issue_resolved" && e.created_at > resolvedAt) resolvedAt = e.created_at;
  }
  if (!openedAt || !resolvedAt || resolvedAt < openedAt) return;
  const reopened = await dbUpdateCount(
    "gh_visits",
    `id=eq.${row.id}&issue_open=neq.true`,
    { issue_open: true },
  );
  if (reopened === 1) {
    await logEvent(row.id, bookingId, "system", "issue_opened", {
      reason: "charge_unsettled_after_resolve",
      via: source,
      outcome: outcome.outcome,
      ...("error" in outcome && outcome.error ? { error: outcome.error } : {}),
    });
  }
}

export async function chargeVisit(input: ChargeInput): Promise<ChargeOutcome> {
  // MB-07: the charge is the settlement of a resolve-and-pay, so an
  // unsettled outcome reopens the dispute it was meant to settle
  // (see reopenIssueAfterUnsettledCharge). The timer never settles a
  // dispute — its basis already requires "no issue ever" — so a
  // blocked timer attempt must NOT undo an owner's resolution.
  const outcome = await runChargeVisit(input);
  if (outcome.outcome !== "paid" && input.source !== "timer_24h") {
    await reopenIssueAfterUnsettledCharge(input.bookingId, input.source, outcome, input.expectedVisitId);
  }
  return outcome;
}

async function runChargeVisit(input: ChargeInput): Promise<ChargeOutcome> {
  const { secretKey, bookingId, customerId, source, deps, expectedVisitId } = input;
  const rowRes = await loadRow(bookingId, expectedVisitId);
  if (!rowRes.ok) return { outcome: "unknown", error: "db_unreadable" };
  const row = rowRes.row;
  if (!row) return { outcome: "blocked", error: "no_row" };
  const evRes = await loadEvents(bookingId, expectedVisitId);
  if (!evRes.ok) return { outcome: "unknown", error: "db_unreadable" };
  const events = evRes.events;
  // Card choice is per booking, just like its price and consent. Updating
  // the shared customer's default card for visit B must not change A.
  const cardHistory = await dbSelectStrict<ObligationEvent>("gh_events",
    `booking_id=eq.${encodeURIComponent(bookingId)}${scopedJournalFilter(expectedVisitId)}&event=eq.card_confirmed&order=created_at.desc,id.desc&limit=1`);
  if (!cardHistory.ok) return { outcome: "unknown", error: "db_unreadable" };
  const selectedCard = cardHistory.rows.filter((e) => e.event === "card_confirmed")
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.detail?.["payment_method_id"];
  const paymentMethod = typeof selectedCard === "string" && selectedCard.startsWith("pm_")
    ? selectedCard : input.paymentMethod;

  // --- Obligation resolution (row + journal only, RA01/RA05/RA06). ---
  if (row.status === "paid") return { outcome: "blocked", error: "already_paid" };
  if (row.status === "cancelled") return { outcome: "blocked", error: "visit_not_chargeable" };
  const sent = latestSent(events);
  // No publication anywhere (no journal event, row does not say sent):
  // there is nothing payable yet, so the payment basis itself is
  // missing. This outranks the row-status gate: a merely requested or
  // confirmed visit is "no basis", not a stale report.
  if (!sent && row.report_status !== "sent") {
    return { outcome: "blocked", error: "payment_basis_missing" };
  }
  if (row.status !== "report_sent" && row.status !== "payment_pending") {
    return { outcome: "blocked", error: "report_not_current" };
  }
  const version = typeof sent?.detail?.["version"] === "number"
    ? (sent.detail["version"] as number)
    : 1;
  const amountCents = typeof row.amount_cents === "number" && row.amount_cents > 0
    ? row.amount_cents
    : NaN;
  if (!Number.isFinite(amountCents)) return { outcome: "blocked", error: "quote_missing" };
  if (input.requestedAmountCents != null && input.requestedAmountCents !== amountCents) {
    await logEvent(row.id, bookingId, "system", "price_review_flagged", {
      amount_cents: input.requestedAmountCents, pinned_cents: amountCents,
    });
    return { outcome: "blocked", error: "price_review_required", pinned_cents: amountCents };
  }
  // RA08: the client must prove they saw THIS publication. A stale tab
  // (older publication id, or none) never pays for a new report.
  if (input.seenPublicationId !== undefined && input.seenPublicationId !== null) {
    if (!row.report_sent_at || input.seenPublicationId !== row.report_sent_at) {
      return { outcome: "blocked", error: "report_changed" };
    }
  }

  const idemKey = createChargeKey(bookingId, version, paymentMethod);
  let replayingPendingCreate = false;
  const issue = issueStateFrom(events, row.issue_open ?? null, row.issue_ever ?? null);
  const bounced = row.report_bounced === true;
  const effectiveSentMs = Math.max(
    Date.parse(row.report_sent_at ?? "") || 0,
    sent ? Date.parse(sent.created_at) || 0 : 0,
  );

  // G2: the row's client identity must match the customer being
  // charged. A row bound to a different email never pays — a
  // re-bound shared customer must not redirect one visit's charge
  // onto another client's card. Missing emails cannot be verified
  // and do not block; a positive mismatch does.
  if (
    row.client_email && input.customerEmail &&
    row.client_email.toLowerCase() !== input.customerEmail.toLowerCase()
  ) {
    return { outcome: "blocked", error: "identity_mismatch" };
  }

  // Recovery for a claim left behind by an interrupted attempt (RA12):
  // reconcile the known intent BEFORE refusing on payment_pending.
  if (row.status === "payment_pending") {
    const rec = await reconcileIntent(secretKey, bookingId, knownIntentIds(row, events), {
      amountCents, currency: "usd", customerId,
    });
    if (rec.state === "succeeded") {
      return recordPaid(rec.intent.id, true);
    }
    if (rec.state === "live") {
      if ((rec.intent.status === "processing" || rec.intent.status === "requires_capture")) {
        return { outcome: "processing", payment_intent: rec.intent.id };
      }
      return confirmExisting(rec.intent, input.nowMs);
    }
    if (rec.state === "mismatch") {
      return { outcome: "mismatch", error: "payment_intent_mismatch", detail: rec.reason };
    }
    if (rec.state === "unknown") {
      return { outcome: "unknown", error: "payment_unknown" };
    }
    if (rec.state === "none") {
      // Stripe search can lag a successful create. Replay only the original
      // parameters within Stripe's minimum 24-hour key retention window.
      const claim = events.find(e => e.event === "payment_claimed");
      if (!claim || claim.detail?.idem_key !== idemKey ||
          !(input.nowMs - Date.parse(claim.created_at) < 23 * 3600 * 1000)) {
        return { outcome: "unknown", error: "payment_unknown" };
      }
      replayingPendingCreate = true;
    } else {
      // A known cancelled intent can no longer settle.
      const released = await dbUpdateCount("gh_visits",
        `id=eq.${row.id}&status=eq.payment_pending`, { status: "report_sent" });
      if (released < 0) return { outcome: "unknown", error: "db_unreadable" };
      if (released === 0) return { outcome: "processing" };
      row.status = "report_sent";
    }
  }

  // Payment-date gate (B): a visit may be paid on or after its date,
  // never before — on any basis (client Approve, owner charge, 24h
  // timer). The effective date is the confirmed date when set, else
  // the scheduled visit date. This sits AFTER the payment_pending
  // recovery above: money that already moved is still adopted, and a
  // live intent's confirm re-checks the gate in confirmExisting
  // below. A fresh charge for a future-dated visit stops here.
  const effectiveDate = effectiveVisitDate(confirmedDateOf(events), row.visit_date);
  if (isFutureVisitDate(effectiveDate, input.nowMs)) {
    return { outcome: "blocked", error: "report_too_early" };
  }

  // TASK 1 (fix6): a waived charge is terminal. The owner closed the
  // visit without payment, so no fresh charge may be created for it —
  // on any basis, even a client approval logged before the waive. The
  // check sits AFTER the payment_pending recovery above: money that
  // already moved (an in-flight intent that succeeded) is still
  // adopted honestly, but a waived visit never starts a new charge.
  // Waive stickiness (fix round 2): the check is EVER-waived, not
  // latest-decision — a waive followed by a new complaint, a request
  // for payment, an approval and a resolve must still refuse. The
  // durable row flag (charge_waived) is the same fact for visits
  // whose waive fell out of the newest-60 journal window.
  if (everWaivedDecision(events) || row.charge_waived === true) {
    return { outcome: "blocked", error: "charge_waived" };
  }

  // Hard gates for a fresh charge (RA05): only a CURRENT published
  // report pays — none/draft/submitted/returned never do, even with an
  // old approval or old publication date still in the record. (The
  // no-publication-at-all case was already answered above as
  // payment_basis_missing.)
  if (allRoomsSkipped(row.checklist?.rooms)) return { outcome: "blocked", error: "visit_not_chargeable" };
  if (row.report_status !== "sent" || latestReturnedAfterSent(events)) {
    return { outcome: "blocked", error: "report_not_current" };
  }
  if (issue.open) return { outcome: "blocked", error: "issue_open" };
  if (source === "timer_24h" && timerNeedsPaymentRetry(events, row.report_sent_at)) {
    return { outcome: "blocked", error: "payment_retry_required" };
  }
  const basis = paymentBasis(
    {
      reportSentAt: effectiveSentMs ? new Date(effectiveSentMs).toISOString() : null,
      events, issueOpenRow: row.issue_open ?? null, issueEverRow: row.issue_ever ?? null,
      bounced,
      // Payment-date gate (B): the basis itself is date-aware, so a
      // future-dated report never shows a charge basis even if the
      // explicit gate above is ever bypassed.
      visitDate: effectiveDate,
      // Waive durability (fix round 2): the row flag is the durable
      // waive fact; paymentBasis ORs it with the journal.
      chargeWaivedRow: row.charge_waived ?? null,
      // Fix round 2: a refunded visit has no basis.
      status: row.status ?? null,
    },
    input.nowMs,
  );
  if (teamApprovalOnly(row.checklist) && (basis === "timer_rule" || source === "timer_24h")) {
    return { outcome: "blocked", error: "visit_not_chargeable" };
  }
  if (!basis || !input.allowedBases.includes(basis)) {
    return { outcome: "blocked", error: "payment_basis_missing" };
  }
  // N07: the timer basis additionally requires a PROVEN delivery.
  // An explicit client approval is a separate basis (the client
  // demonstrably saw the report) and is unaffected.
  if ((source === "timer_24h" || basis === "timer_rule") && !currentDeliveryProven(events, row.report_sent_at)) {
    return { outcome: "blocked", error: "report_delivery_unconfirmed" };
  }
  // RA06: the timer runs from the CURRENT publication, never an old
  // one. A republication resets the 24h clock even if metadata still
  // shows the old date.
  if (source === "timer_24h" && effectiveSentMs + 24 * 3600 * 1000 > input.nowMs) {
    return { outcome: "blocked", error: "not_due" };
  }

  // --- Atomic claim (RA07): the boundary an issue/cancel must beat. ---
  const claimMatch = [
    `id=eq.${row.id}`,
    `status=eq.report_sent`,
    `report_status=eq.sent`,
    `issue_open=neq.true`,
    // N04: dispute HISTORY is checked inside the atomic timer
    // admission, not only by the earlier read: an issue opened and
    // resolved between the read and the claim must still block the
    // timer forever (issue_ever). Approve paths are unaffected — an
    // explicit new consent after a resolved dispute still pays.
    ...(basis === "timer_rule" ? [`report_bounced=neq.true`, `issue_ever=neq.true`] : []),
    ...(row.report_sent_at
      ? [`report_sent_at=eq.${encodeURIComponent(row.report_sent_at)}`]
      : []),
  ].join("&");
  const claimed = replayingPendingCreate ? 1 : await dbUpdateCount("gh_visits", claimMatch, { status: "payment_pending" });
  if (claimed === 0) {
    const fresh = await loadRow(bookingId, expectedVisitId);
    const freshRow = fresh.ok ? fresh.row : null;
    const freshEv = fresh.ok ? (await loadEvents(bookingId, expectedVisitId)).events : events;
    if (freshRow?.status === "paid") return { outcome: "blocked", error: "already_paid" };
    if (freshRow?.status === "cancelled") return { outcome: "blocked", error: "visit_not_chargeable" };
    if (freshRow?.status === "payment_pending") return { outcome: "processing" };
    if (issueStateFrom(freshEv, freshRow?.issue_open ?? null, freshRow?.issue_ever ?? null).open) {
      return { outcome: "blocked", error: "issue_open" };
    }
    // N04: same gate on the lost-claim path — a resolved dispute
    // between the read and the claim blocks the timer, it does not
    // degrade to "processing" (which the caller would retry).
    if (basis === "timer_rule" && issueStateFrom(freshEv, freshRow?.issue_open ?? null, freshRow?.issue_ever ?? null).ever) {
      return { outcome: "blocked", error: "issue_ever" };
    }
    if (freshRow?.report_status !== "sent") return { outcome: "blocked", error: "report_not_current" };
    return { outcome: "processing" };
  }
  if (claimed < 0) return { outcome: "unknown", error: "db_unreadable" };
  if (!replayingPendingCreate && !await logEventStrict(row.id, bookingId, "system", "payment_claimed", {
    source, publication: row.report_sent_at, version, idem_key: idemKey,
  })) {
    await releaseClaim();
    return { outcome: "unknown", error: "db_unreadable" };
  }

  // --- Reconcile before creating (RA03): adoption first. ---
  const rec = await reconcileIntent(secretKey, bookingId, knownIntentIds(row, events), {
    amountCents, currency: "usd", customerId,
  });
  if (rec.state === "succeeded") return recordPaid(rec.intent.id, true);
  if (rec.state === "mismatch") {
    // Never confirm a wrong-amount/currency/customer/kind intent and
    // never mint a replacement while its outcome is unresolved (RA02).
    await releaseClaim();
    return { outcome: "mismatch", error: "payment_intent_mismatch", detail: rec.reason };
  }
  if (rec.state === "unknown") {
    return { outcome: "unknown", error: "payment_unknown" };
  }
  if (rec.state === "live") {
    if ((rec.intent.status === "processing" || rec.intent.status === "requires_capture")) {
      return { outcome: "processing", payment_intent: rec.intent.id };
    }
    return confirmExisting(rec.intent, input.nowMs);
  }

  // --- C11: re-check the issue on FRESH data immediately before
  // creating the intent. The claim→create window is short but real
  // (reconcile reads Stripe first), and a complaint landing in it
  // must stop the payment instead of racing it. The claim is
  // released so the visit returns to report_sent and the dispute
  // stays open. An issue landing AFTER the create call below has
  // started can still complete (the Stripe call is already in
  // flight) — that residual window is unavoidable, and the dispute
  // stays open. A DB read failure here fails closed WITHOUT
  // releasing the claim (a retry then reconciles it).
  const preCreateRow = await loadRow(bookingId, expectedVisitId);
  if (!preCreateRow.ok) return { outcome: "unknown", error: "db_unreadable" };
  const preRow = preCreateRow.row;
  if (!preRow) {
    await releaseClaim();
    return { outcome: "blocked", error: "no_row" };
  }
  if (preRow.status === "paid") return { outcome: "blocked", error: "already_paid" };
  if (preRow.status === "cancelled") {
    await releaseClaim();
    return { outcome: "blocked", error: "visit_not_chargeable" };
  }
  if (preRow.status !== "payment_pending") return { outcome: "blocked", error: "claim_lost" };
  if (preRow.report_sent_at !== row.report_sent_at) return { outcome: "blocked", error: "report_changed" };
  if (allRoomsSkipped(preRow.checklist?.rooms) ||
      (teamApprovalOnly(preRow.checklist) && (basis === "timer_rule" || source === "timer_24h"))) {
    await releaseClaim();
    return { outcome: "blocked", error: "visit_not_chargeable" };
  }
  if (preRow.report_status !== "sent") {
    await releaseClaim();
    return { outcome: "blocked", error: "report_not_current" };
  }
  const preCreateEv = await loadEvents(bookingId, expectedVisitId);
  if (!preCreateEv.ok) return { outcome: "unknown", error: "db_unreadable" };
  // Payment-date gate (B), same race as the issue/waive re-checks: a
  // reschedule to a future date between the claim and the create must
  // stop the payment too.
  if (isFutureVisitDate(effectiveVisitDate(confirmedDateOf(preCreateEv.events), preRow.visit_date), input.nowMs)) {
    await releaseClaim();
    await logEvent(row.id, bookingId, "system", "payment_blocked_by_date", { source });
    return { outcome: "blocked", error: "report_too_early" };
  }
  if (issueStateFrom(preCreateEv.events, preRow.issue_open ?? null, preRow.issue_ever ?? null).open) {
    await releaseClaim();
    await logEvent(row.id, bookingId, "system", "payment_blocked_by_issue", { source });
    return { outcome: "blocked", error: "issue_open" };
  }
  if (latestReturnedAfterSent(preCreateEv.events)) {
    await releaseClaim();
    return { outcome: "blocked", error: "report_not_current" };
  }
  if (basis === "timer_rule" || source === "timer_24h") {
    if (preRow.issue_ever || issueStateFrom(preCreateEv.events).ever || preRow.report_bounced ||
        !currentDeliveryProven(preCreateEv.events, preRow.report_sent_at)) {
      await releaseClaim();
      return { outcome: "blocked", error: "timer_ineligible" };
    }
  } else if (!clientApprovedEvent(preCreateEv.events)) {
    await releaseClaim();
    return { outcome: "blocked", error: "payment_basis_missing" };
  }
  // TASK 1 (fix6): same race, waived variant — a waive landing
  // between the claim and the create must stop the payment too.
  // Ever-waived (fix round 2), not latest-decision.
  if (everWaivedDecision(preCreateEv.events) || preRow.charge_waived === true) {
    await releaseClaim();
    await logEvent(row.id, bookingId, "system", "payment_blocked_by_waive", { source });
    return { outcome: "blocked", error: "charge_waived" };
  }

  // --- Create (one obligation, one idempotency key). The key is
  // bound to the payment method (fix round 2, createChargeKey): a
  // card change is a real new attempt, while retrying the same card
  // replays Stripe's original result instead of minting a second
  // intent.
  let pi: { ok: boolean; status: number; data: Record<string, unknown> };
  try {
    pi = await stripePost(secretKey, "/payment_intents", {
      amount: String(amountCents),
      currency: "usd",
      customer: customerId,
      payment_method: paymentMethod,
      off_session: "true",
      confirm: "true",
      description: `Gatehouse cleaning — booking ${bookingId}`,
      "metadata[gh_booking_id]": bookingId,
      "metadata[gh_report_version]": String(version),
    }, idemKey);
  } catch {
    await logEvent(row.id, bookingId, "system", "payment_create_unknown", { idem_key: idemKey });
    return { outcome: "unknown", error: "payment_unknown" };
  }
  return handlePiResult(pi, null);

  // --- Helpers (closures over the claimed row). ---
  async function releaseClaim(knownResult = false, piId?: string): Promise<void> {
    if (replayingPendingCreate && !knownResult) return;
    await dbUpdateCount(
      "gh_visits",
      `id=eq.${row.id}&status=eq.payment_pending`,
      { status: "report_sent", ...(piId ? { payment_intent_id: piId } : {}) },
    );
  }

  // P11/RA11: the paid write is verified by changed-row count. An
  // unverified write surfaces as payment_unconfirmed — the claim stays
  // for recovery, and the next attempt adopts this intent.
  async function recordPaid(piId: string, adopted: boolean): Promise<ChargeOutcome> {
    let wrote = false;
    for (let attempt = 0; attempt < 2 && !wrote; attempt++) {
      const n = await dbUpdateCount(
        "gh_visits",
        `id=eq.${row.id}&status=eq.payment_pending`,
        { status: "paid", paid_at: new Date().toISOString(), payment_intent_id: piId },
      );
      wrote = n === 1;
      if (n === 0) break;
    }
    if (!wrote) {
      const fresh = await loadRow(bookingId, expectedVisitId);
      if (fresh.ok && fresh.row?.status === "paid") {
        const receiptSent = await deps.sendReceipt(amountCents).catch(() => false);
        return { outcome: "paid", payment_intent: piId, adopted: true, receipt_sent: receiptSent };
      }
      await logEvent(row.id, bookingId, "system", "payment_unconfirmed", {
        payment_intent: piId, source,
      });
      return { outcome: "unknown", error: "payment_unconfirmed", payment_intent: piId };
    }
    if (!(await applyEarlierDispute(row.id, piId))) {
      await logEvent(row.id, bookingId, "system", "payment_sync_needed", { payment_intent: piId, source });
    }
    try {
      await deps.setCustomerMeta({
        gh_state: "paid", gh_paid_at: new Date().toISOString(), gh_last_payment: piId,
      });
    } catch { /* the paid row is authoritative */ }
    const receiptSent = await deps.sendReceipt(amountCents).catch(() => false);
    await logEvent(row.id, bookingId, "system", "payment_succeeded", {
      payment_intent: piId, via: source, receipt_sent: receiptSent, adopted,
    });
    return { outcome: "paid", payment_intent: piId, adopted, receipt_sent: receiptSent };
  }

  // N02: confirming a LIVE (not yet paid) intent is a NEW money
  // operation, not adoption of an existing success. It must re-pass
  // every live gate on FRESH data: the claim must still be ours, the
  // publication must be unchanged, no issue may be open, no return
  // may have superseded the report, and the payment basis must still
  // hold. A payment_pending row is NOT by itself permission to
  // confirm. Adoption of an already-succeeded intent is a different
  // path (recordPaid via reconcile) and never confirms anything.
  // N06: the attempt's parameters are journaled BEFORE the Stripe
  // call (payment_confirm_started), so an unknown outcome is
  // recoverable; the key is bound to (booking, intent, card).
  // LB-09: the revalidation clock is the charge's threaded nowMs,
  // not Date.now() — the confirm path is testable against fixed
  // hours like the rest of the charge.
  async function confirmExisting(intent: FoundIntent, nowMs: number = input.nowMs, afterLegacyValidationFailure = false): Promise<ChargeOutcome> {
    const piId = intent.id;
    const revalidation = await (async (): Promise<string | null> => {
      const fr = await loadRow(bookingId, expectedVisitId);
      if (!fr.ok) return "db_unreadable";
      const frow = fr.row;
      if (!frow) return "no_row";
      if (frow.status === "paid") return "already_paid";
      if (frow.status === "cancelled") return "visit_not_chargeable";
      if (frow.status !== "payment_pending") return "claim_lost";
      if (allRoomsSkipped(frow.checklist?.rooms) ||
          (teamApprovalOnly(frow.checklist) && (basis === "timer_rule" || source === "timer_24h"))) return "visit_not_chargeable";
      if (frow.report_status !== "sent") return "report_not_current";
      if (frow.report_sent_at !== row.report_sent_at) return "report_changed";
      const fev = await loadEvents(bookingId, expectedVisitId);
      if (!fev.ok) return "db_unreadable";
      const fevents = fev.events;
      if (latestReturnedAfterSent(fevents)) return "report_not_current";
      if (source === "timer_24h" && timerNeedsPaymentRetry(fevents, frow.report_sent_at)) return "payment_retry_required";
      // Payment-date gate (B): confirming a live intent is a NEW money
      // operation — it must not pay for a visit that has not happened
      // yet, even if the claim was made when the date was current.
      if (isFutureVisitDate(effectiveVisitDate(confirmedDateOf(fevents), frow.visit_date), nowMs)) {
        return "report_too_early";
      }
      if (issueStateFrom(fevents, frow.issue_open ?? null, frow.issue_ever ?? null).open) {
        return "issue_open";
      }
      // TASK 1 (fix6): confirming a live intent after a waive would
      // charge a visit the owner closed without payment — never.
      // Ever-waived (fix round 2), not latest-decision.
      if (everWaivedDecision(fevents) || frow.charge_waived === true) {
        return "charge_waived";
      }
      const fbounced = frow.report_bounced === true;
      const fsentMs = Math.max(
        Date.parse(frow.report_sent_at ?? "") || 0,
        (() => {
          const ls = latestSent(fevents);
          return ls ? Date.parse(ls.created_at) || 0 : 0;
        })(),
      );
      const fbasis = paymentBasis(
        {
          reportSentAt: fsentMs ? new Date(fsentMs).toISOString() : null,
          events: fevents, issueOpenRow: frow.issue_open ?? null,
          issueEverRow: frow.issue_ever ?? null, bounced: fbounced,
          // Payment-date gate (B): the basis itself is date-aware.
          visitDate: effectiveVisitDate(confirmedDateOf(fevents), frow.visit_date),
          // Waive durability (fix round 2): the row flag is the
          // durable waive fact; paymentBasis ORs it with the journal.
          chargeWaivedRow: frow.charge_waived ?? null,
          // Fix round 2: a refunded visit has no basis.
          status: frow.status ?? null,
        },
        nowMs,
      );
      if (!fbasis || !input.allowedBases.includes(fbasis)) return "payment_basis_missing";
      if (source === "timer_24h" && (fbounced || issueStateFrom(fevents, frow.issue_open, frow.issue_ever).ever)) {
        return "timer_ineligible";
      }
      if ((source === "timer_24h" || fbasis === "timer_rule") && !currentDeliveryProven(fevents, frow.report_sent_at)) {
        return "report_delivery_unconfirmed";
      }
      if (intent.amount !== amountCents) {
        return "payment_intent_mismatch";
      }
      return null;
    })();
    if (revalidation === "already_paid") return { outcome: "blocked", error: "already_paid" };
    if (revalidation === "db_unreadable") {
      // Claim stays: an unreadable DB must not release a live claim
      // to a retry that could double-confirm.
      return { outcome: "unknown", error: "db_unreadable" };
    }
    if (revalidation) {
      await releaseClaim();
      return { outcome: "blocked", error: revalidation };
    }
    // A cancelled/interrupted browser challenge is still the same payment.
    // Resume it only for the selected card, after the same fresh gates as a
    // charge. A changed card must use the normal existing-intent retry below.
    const needsOnSessionConfirmation = intent.status === "requires_payment_method" && intent.authentication_required === true;
    if (intent.client_secret && intent.payment_method === paymentMethod &&
        (intent.status === "requires_action" || needsOnSessionConfirmation)) {
      return requireAuthentication(piId, intent.status, intent.client_secret, needsOnSessionConfirmation);
    }

    const attempt = confirmAttemptKey(bookingId, piId, paymentMethod, events);
    // Server retries have no browser return URL. Match CREATE's off-session
    // mode, with a distinct key because changing the old key's parameters is
    // an idempotency violation. Recover an unfinished legacy request using
    // its original key/body first; an unknown result must stay unknown.
    const history = events.filter(e => (e.event === "payment_confirm_started" || e.event === "payment_confirm_attempt") &&
      e.detail?.["pi"] === piId && e.detail?.["payment_method"] === paymentMethod)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) ||
        Number(b.detail?.["attempt"] ?? 0) - Number(a.detail?.["attempt"] ?? 0) ||
        Number(b.event === "payment_confirm_attempt") - Number(a.event === "payment_confirm_attempt"));
    const last = history[0];
    const legacyUnsettled = last && (!last.detail?.["key"] || last.detail["key"] === attempt.key) &&
      (last.event === "payment_confirm_started" || last.detail?.["outcome"] === "unknown");
    const offSession = afterLegacyValidationFailure || !legacyUnsettled;
    const confirmKey = offSession ? `${attempt.key}_off_session_v1` : attempt.key;
    await logEvent(row.id, bookingId, "system", "payment_confirm_started", {
      pi: piId, attempt: attempt.attempt, key: confirmKey, payment_method: paymentMethod, off_session: offSession,
    });
    let res: { ok: boolean; status: number; data: Record<string, unknown> };
    try {
      res = await confirmIntent(secretKey, piId, paymentMethod, confirmKey, offSession);
    } catch {
      await logEvent(row.id, bookingId, "system", "payment_confirm_attempt", {
        pi: piId, attempt: attempt.attempt, key: confirmKey, payment_method: paymentMethod, off_session: offSession,
        outcome: "unknown",
      });
      return { outcome: "unknown", error: "payment_unknown", payment_intent: piId };
    }
    const status = String(res.data["status"] ?? "");
    const outcome = res.status >= 500 || res.status === 409 || res.status === 408 ? "unknown"
      : res.ok && status === "succeeded"
      ? "succeeded"
      : res.ok && status === "requires_action"
        ? "requires_action"
        : res.ok
          ? status || "failed"
          : "failed";
    await logEvent(row.id, bookingId, "system", "payment_confirm_attempt", {
      pi: piId, attempt: attempt.attempt, key: confirmKey, payment_method: paymentMethod, off_session: offSession,
      outcome,
    });
    const error = res.data["error"] as { type?: string; param?: string; message?: string } | undefined;
    if (!offSession && res.status === 400 && error?.type === "invalid_request_error" &&
        (error.param === "return_url" || error.message?.includes("return_url"))) {
      // Stripe rejected the legacy request before attempting payment. Retry
      // this same verified intent once under the new protocol and fresh gates.
      return confirmExisting(intent, nowMs, true);
    }
    return handlePiResult(res, piId);
  }

  async function requireAuthentication(piId: string, status: string, clientSecret: string, needsOnSessionConfirmation: boolean): Promise<ChargeOutcome> {
    await releaseClaim(true, piId);
    await logEvent(row.id, bookingId, "system", "payment_requires_action", {
      payment_intent: piId,
      ...(clientSecret ? {} : { missing_client_secret: true }),
    });
    if (source !== "client_approve") {
      await deps.setCustomerMeta({ gh_state: "payment_failed" }).catch(() => {});
      await deps.sendPaymentFailedEmail(row.id).catch(() => {});
    }
    return { outcome: "failed", error: "payment_requires_action", detail: "requires_action", status, payment_intent: piId, client_secret: clientSecret, ...(needsOnSessionConfirmation ? { confirmation_method_id: paymentMethod } : {}) };
  }

  async function handlePiResult(
    res: { ok: boolean; status: number; data: Record<string, unknown> },
    existingPiId: string | null,
  ): Promise<ChargeOutcome> {
    const stripeError = res.data["error"] as { code?: string; decline_code?: string; message?: string;
      payment_intent?: { id?: string; status?: string; client_secret?: string } } | undefined;
    const nestedIntent = res.status === 402 ? stripeError?.payment_intent : undefined;
    const piId = existingPiId ?? String(res.data["id"] ?? nestedIntent?.id ?? "");
    const status = String(res.data["status"] ?? nestedIntent?.status ?? "");
    const knownStatus = ["succeeded", "processing", "requires_action", "requires_payment_method", "canceled"].includes(status);
    if (res.status >= 500 || res.status === 408 || res.status === 409 || (res.ok && (!knownStatus || !piId))) {
      await logEvent(row.id, bookingId, "system", "payment_unknown", { source, payment_intent: piId || undefined });
      return { outcome: "unknown", error: "payment_unknown", payment_intent: piId || undefined };
    }
    if (res.ok && status === "processing") {
      await dbUpdateCount("gh_visits", `id=eq.${row.id}&status=eq.payment_pending`, { payment_intent_id: piId });
      await logEvent(row.id, bookingId, "system", "payment_processing", { source, payment_intent: piId });
      return { outcome: "processing", payment_intent: piId };
    }
    if (res.ok && status === "succeeded" && piId) {
      return recordPaid(piId, false);
    }
    const needsOnSessionConfirmation = status === "requires_payment_method" &&
      (stripeError?.code === "authentication_required" || stripeError?.decline_code === "authentication_required");
    if ((res.ok || nestedIntent) && (status === "requires_action" || needsOnSessionConfirmation)) {
      // 3DS (H1): the card needs the cardholder's authentication, which
      // only the client's browser can do. Return the PaymentIntent id
      // and its client_secret so the caller can hand them to Stripe.js
      // (handleCardAction). The claim is released, so the client can
      // re-approve after the challenge and the server reconciles the
      // same intent (no second charge: createChargeKey is unchanged).
      const clientSecret = String(res.data["client_secret"] ?? nestedIntent?.client_secret ?? "");
      // There is no customer browser in an owner/automatic attempt to
      // display the bank challenge. Send the existing visit-page action
      // email so the customer can finish it on the same intent.
      return requireAuthentication(piId, status, clientSecret, needsOnSessionConfirmation);
    }
    const errMsg =
      ((res.data["error"] as { message?: string } | undefined)?.message ?? `payment ${status || res.status}`);
    await releaseClaim(true, piId);
    // Mirror the failure into shared metadata: the client view and
    // the cron's selection both read gh_state, so a failed charge
    // must not look "report_sent" (and must not be retried by the
    // next cron run as if nothing happened).
    await deps.setCustomerMeta({ gh_state: "payment_failed" });
    await logEvent(row.id, bookingId, "system", "payment_failed", {
      via: source, status, detail: errMsg.slice(0, 200), payment_intent: piId || undefined,
    });
    // H4: resolve-and-pay is not atomic — the owner may have resolved
    // the dispute (closing it) and the charge then fails. The client
    // cannot reopen it: the 24h complaint window runs from
    // report_sent_at and may have expired. MB-07: the dispute is
    // reopened by the chargeVisit wrapper
    // (reopenIssueAfterUnsettledCharge) for every unsettled outcome,
    // not just terminal failures — a blocked or unknown charge leaves
    // the same closed-dispute / no-payment hole. Requires_action is
    // NOT a failure (the client can still complete 3DS and
    // re-approve) and a processing intent is NOT reopened (the money
    // may still land); both are excluded there.
    await deps.sendPaymentFailedEmail(row.id);
    return { outcome: "failed", error: "payment_failed", detail: errMsg, status };
  }
}
