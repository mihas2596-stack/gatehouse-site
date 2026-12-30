import { priorityNames, type VisitPriority } from "../../api/_visit_priority";
import { photoBlocked, unrecognizedZone, zoneParts } from "@/lib/photoPolicy";
import { SameCleanerRequest } from "@/components/SameCleanerRequest";
import { PaidVisitActions } from "@/components/PaidVisitActions";
import { PENDING_VISIT_EMAIL, pendingVisitUpdate } from "@/lib/pending-visit";
import { trackFunnel } from "@/lib/measurement";
import { formatArrivalWindow } from "@/lib/utils";
import { fmtPrice } from "@/config/calculator";
import { priceWithFrequency } from "@/lib/bookingFrequency";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { AlertTriangle, CalendarDays, CheckCircle2, Clock3, Loader2, RefreshCw, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import SEO from "@/components/SEO";
import JourneySteps from "@/components/JourneySteps";
import { ApprovalDateNotice, ReviewNotice, ReportContent, ZoomablePhoto, type ApprovalDateBlock, type ReportChecklistData } from "@/components/ReportContent";
import { IssueForm, IssueContact, draftHelp, damageHelp, paidHelp, ReceiptStatus, support } from "@/components/IssueForm";
import { PhotoPrivacyNote } from "@/components/PhotoPrivacyNote";
import { ISSUE_PHOTO_SAVE_FAILED } from "@/config/photo-privacy";
import { fmtDateUS } from "@/lib/formatDate";
import { readCustomerPage, resolveLinkToken } from "@/lib/tokenStrip";
import { CLIENT_CALL, CLIENT_WAIT, ENTRY_REMINDER, ENTRY_WAIT, toVisitMethod, entrySummaryLabel, entryChoiceSettled, type EntryMethodChoice, type EntryDetailChoice } from "@/config/entry";

type VisitStateName =
  | "invalid_link"
  | "transient_error"
  | "card_needed"
  | "card_failed"
  | "awaiting_confirmation"
  | "confirmed"
  | "date_declined"
  | "report_sent"
  | "issue_open"
  | "approved"
  | "paid"
  | "payment_issue"
  | "payment_unknown"
  | "waived"
  | "refunded"
  | "date_passed"
  | "cancelled";

type VisitData = {
  notification_email_sent?: boolean;
  ok: boolean;
  state: VisitStateName;
  // P0-4: a preview token (minted by the owner's preview link) is
  // read-only — the page shows a banner and hides every action button.
  preview?: boolean;
  booking?: {
    service?: string;
    first_service?: string;
    frequency?: string | null;
    requested_date?: string;
    confirmed_date?: string;
    window?: string;
    first?: string;
    recurring?: string | null;
  };
  cleaner?: { name: string; photo: string; phone?: string; lead_name?: string } | null;
  email_only?: boolean;
  email_access_confirmed?: boolean;
  email_access_can_confirm?: boolean;
  entry_ready?: boolean;
  entry_revision?: string;
  team_note?: string;
  team_note_version?: string;
  entry_changed_after_start?: boolean;
  // The rooms this visit covers — the same list the cleaner checklist
  // and the owner report show (from the stored work scope).
  rooms?: string[];
  visit_priority?: VisitPriority;
  alt_dates?: string[];
  proposed_date?: string;
  proposed_pending?: boolean;
  charge_timer_blocked?: boolean;
  charge_timer_block_reason?: string | null;
  cancel_fee_cents?: number;
  cancel_fee?: string;
  cancelled_scope?: string;
  cancelled_by_gatehouse?: boolean;
  access_notes?: string;
  entry?: { available: boolean; method: string | null; note: string; has_secret: boolean; expires_at: string | null } | null;
  entry_available?: boolean;
  entry_date?: string | null;
  lockup_requested?: boolean;
  locked_on?: string | null;
  entry_choice?: { method: EntryMethodChoice | null; detail: EntryDetailChoice | null; notes: string | null } | null;
  no_photo_zones?: string;
  has_card?: boolean;
  card_brand?: string;
  card_last4?: string;
  card_confirmed?: boolean;
  report_preparing?: boolean;
  schedule_locked?: boolean;
  cleaning_started?: boolean;
  scope_review_needed?: boolean;
  confirm_by?: string;
  error?: string;
};

// JourneySteps has 5 steps (0–4): a current past the last index marks
// every step done, none current — used for a paid visit, whose journey
// is finished.
const STEPS_DONE = 5;

const STATE_HEADLINE: Record<string, string> = {
  card_needed: "Requested — not confirmed yet",
  card_failed: "Your card couldn't be saved",
  awaiting_confirmation: "Requested — not confirmed yet",
  confirmed: "Visit confirmed",
  date_declined: "That date doesn't work — pick another",
  report_sent: "Report ready",
  issue_open: "We're sorting out your issue",
  approved: "Visit approved",
  paid: "Paid — all done",
  refunded: "Refunded",
  payment_issue: "Your payment needs attention",
  // H1: an unknown charge outcome is never "Visit approved" — the
  // payment may or may not have gone through.
  payment_unknown: "We couldn't confirm your payment",
  // A waived visit is closed without a charge — never show it as
  // "approved" or as a pending charge.
  waived: "No charge for this visit",
  // B6: the requested/confirmed date is already past — nothing is booked
  // for that day, and the client must pick a new date or cancel.
  date_passed: "That date has passed — pick a new one",
  cancelled: "Cancelled",
};

type ReportPhoto = { url: string | null; thumb_url?: string | null; room?: string; note?: string; kind?: string; unavailable?: boolean };
type ReportData = {
  is_test?: boolean;
  paid?: boolean;
  booking?: { service?: string; frequency?: string | null };
  ok: boolean;
  state: string;
  // P0-4: a preview token (minted by the owner's preview link) is
  // read-only — the page shows a banner and hides every action button.
  preview?: boolean;
  photo_items?: ReportPhoto[];
  photos_expired?: boolean;
  photo_save_failed?: boolean;
  checklist?: ReportChecklistData | null;
  amount?: string | null;
  deadline?: string | null;
  report_window_ends?: string | null;
  approval_date_block?: ApprovalDateBlock | null;
  report_visit_id?: string | null;
  publication_id?: string | null;
  delivery_failed?: boolean;
  charge_timer_blocked?: boolean;
  charge_timer_block_reason?: string | null;
  receipt_sent?: boolean;
  postpay_issue?: boolean;
  issue_window_closed?: boolean;
  review_elapsed?: boolean;
  payment_in_flight?: boolean;
  already?: boolean;
  followup_recorded?: boolean;
  issue_replayed?: boolean;
  issue_reason?: string;
  // C10: "client" = the client's own words; "operator" (or missing) =
  // an operator note — operator notes are NEVER shown to the client:
  // only the client's own words render (as "You told us").
  issue_source?: string;
  issue_room?: string;
  // Cabinets audit (fix 1): photos the client attached to the
  // complaint. Null = unknown — the page shows no attachment line
  // rather than a possibly-wrong "none".
  issue_photo_count?: number | null;
  // The owner's latest decision on the issue (payment_requested /
  // reclean / waived, with its text) and the resolution record
  // (resolved_at + reclean_date) — same payload as /report.
  issue_decision?: { decision: string; resolution: string; decided_at: string } | null;
  resolution?: { resolved_at: string; reclean_date: string } | null;
  // Task 4: the live re-clean (date + cleaner) — visible while the
  // issue is still open, not only after it is resolved.
  reclean_date?: string;
  reclean_cleaner_name?: string;
  no_photo_zones?: string[];
  error?: string;
  // 3DS (DA-03, mirrored from /report): when the saved card needs
  // cardholder authentication the server answers approve with 402
  // payment_requires_action and these fields — the PaymentIntent's
  // client_secret and the account's publishable key — so the client
  // can complete the challenge with Stripe.js and then re-approve.
  // Absent on every other response.
  client_secret?: string;
  confirmation_method_id?: string;
  publishable_key?: string;
  payment_intent?: string;
};


// §11: the report lives INSIDE the client cabinet — same booking, same
// page, anchored at #report (the report email links straight here).
function ReportSection({ bt, visitPreview, emailOnly, cleanerName, cleanerPhoto, visitDate, visitWindow, cardLabel, refreshVersion, onChanged }: { bt: string; visitPreview: boolean; emailOnly?: boolean; refreshVersion: number; cleanerName?: string | null; cleanerPhoto?: string | null; visitDate?: string | null; visitWindow?: string | null; cardLabel?: string | null; onChanged: () => void }) {
  const [rep, setRep] = useState<ReportData | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [issuePhotoWarning, setIssuePhotoWarning] = useState("");
  // MB-16: whether the report fetch itself failed before any good
  // report loaded — the not_ready branch then offers a retry instead
  // of the (false) "will appear after your cleaning" text.
  const [loadFailed, setLoadFailed] = useState(false);
  const repRef = useRef<ReportData | null>(null);
  // A delayed refresh cannot replace a newer report or an acknowledged action.
  const reportRead = useRef(0);
  useEffect(() => { repRef.current = rep; }, [rep]);
  // S13: Approve refused with card_confirmation_required — several
  // cards on file, none confirmed for this booking. The link below
  // leads to the existing confirm_card flow (/save-card).
  const [needsCardChoice, setNeedsCardChoice] = useState(false);
  const [issueText, setIssueText] = useState("");
  const [issueRoom, setIssueRoom] = useState("");
  const [showIssue, setShowIssue] = useState(false);
  const issueRequest = useRef<{ fingerprint: string; id: string } | null>(null);

  // M7: the report fetch, refetchable — an unavailable photo tile
  // offers "Try again" (same as /report) instead of a dead end.
  // MB-16 (mirroring /report G6): a failed refetch never wipes a
  // loaded report — the last good version stays, with a note; only a
  // fetch that fails before anything loaded shows not_ready, and then
  // with a retry button.
  const reload = useCallback(() => {
    const read = ++reportRead.current;
    return readCustomerPage("report", bt)
      .then(async (r) => {
        const j = (await r.json()) as ReportData;
        if (read !== reportRead.current) return;
        if (!r.ok || j.ok === false) throw new Error("bad");
        setRep(j);
        setLoadFailed(false);
      })
      .catch(() => {
        if (read !== reportRead.current) return;
        setLoadFailed(true);
        if (!repRef.current) setRep({ ok: false, state: "not_ready" });
      });
  }, [bt]);

  useEffect(() => {
    reload();
  }, [reload, refreshVersion]);

  // 3DS (DA-03, mirrored from /report): complete the cardholder
  // authentication for a PaymentIntent the server already confirmed
  // and left in requires_action. Returns true when the challenge
  // finished without error; the caller then re-approves once so the
  // server reconciles the (now succeeded) intent and marks the visit
  // paid. Returns false (and sets the message) when the challenge
  // cannot start or the cardholder fails or cancels it — no charge is
  // made and nothing retries on its own. Stripe.js is loaded lazily,
  // only when a 3DS challenge is actually needed.
  const complete3DS = async (clientSecret: string, publishableKey: string, methodId?: string): Promise<boolean> => {
    if (!publishableKey) {
      setErr("Your card needs extra verification to complete this payment, and we couldn't start it — please email hello@gatehousehomecleaning.com and we'll help you pay. No charge was made.");
      return false;
    }
    let stripe: Awaited<ReturnType<typeof import("@stripe/stripe-js").loadStripe>>;
    try {
      const { loadStripe } = await import("@stripe/stripe-js");
      stripe = await loadStripe(publishableKey);
    } catch {
      setErr("We couldn't load the card verification — please try again, or email hello@gatehousehomecleaning.com and we'll help you pay. No charge was made.");
      return false;
    }
    if (!stripe) {
      setErr("We couldn't load the card verification — please try again, or email hello@gatehousehomecleaning.com and we'll help you pay. No charge was made.");
      return false;
    }
    const { error } = methodId
      ? await stripe.confirmCardPayment(clientSecret, { payment_method: methodId })
      : await stripe.handleCardAction(clientSecret);
    if (error) {
      setErr(error.message || "The card verification didn't complete — please try again, or email hello@gatehousehomecleaning.com and we'll help you pay. No charge was made.");
      return false;
    }
    return true;
  };

  const act = async (payload: Record<string, unknown>, issuePhoto = "") => {
    if (visitPreview || rep?.preview || busy || (payload.action === "approve" && (showIssue || rep?.state === "payment_unknown"))) return;
    if (payload.action === "issue") {
      const fingerprint = JSON.stringify([payload.reason ?? "", payload.room ?? "", issuePhoto]);
      if (issueRequest.current?.fingerprint !== fingerprint) {
        issueRequest.current = { fingerprint, id: crypto.randomUUID?.() ?? `issue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` };
      }
    }
    reportRead.current++;
    setBusy(true);
    setErr("");
    setIssuePhotoWarning("");
    setNeedsCardChoice(false);
    try {
      const postReport = async (): Promise<ReportData & { ok: boolean }> => {
        const r = await fetch("/api/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bt,
            ...payload,
            // RA08: pay only for the publication this tab actually
            // showed; a stale tab gets report_changed, not a charge.
            ...(payload.action === "approve" ? { seen_publication_id: rep?.publication_id ?? undefined } : {}),
            // The issue photo travels with the complaint (Terms §7).
            ...(payload.action === "issue" ? { issue_request_id: issueRequest.current?.id } : {}),
            ...(payload.action === "issue" && issuePhoto ? { photo: issuePhoto } : {}),
          }),
        });
        return (await r.json()) as ReportData & { ok: boolean };
      };
      let j = await postReport();
      // 3DS (DA-03, mirrored from /report): the saved card needs the
      // cardholder's authentication. Complete the challenge in this
      // browser, then approve once more so the server reconciles the
      // same intent — the create key is bound to booking + version +
      // card, so the re-approve cannot mint a second charge. Done at
      // most once per tap: if the re-approve still needs action, the
      // message below (not a loop) tells the client to try again or
      // email us.
      if (payload.action === "approve" && j && j.error === "payment_requires_action" && j.client_secret) {
        const done = await complete3DS(j.client_secret, j.publishable_key ?? "", j.confirmation_method_id);
        if (!done) {
          setBusy(false);
          return;
        }
        j = await postReport();
      }
      // Date and window errors carry no report state. Keep the loaded report.
      if (j?.error === "report_too_early") {
        if (j.approval_date_block) {
          setRep((current) => current ? { ...current, approval_date_block: j.approval_date_block } : current);
        } else {
          setErr("You can approve the report after your scheduled visit.");
        }
      } else if (j?.error === "issue_window_expired" || j?.error === "claim_window_expired") {
        setRep((current) => current ? { ...current, issue_window_closed: true } : current);
        setErr("Your message wasn’t sent. You can copy it below and email us.");
      } else if (j && j.state && j.state !== "invalid_link") {
        reportRead.current++;
        setRep(j);
        setLoadFailed(false);
        if (payload.action === "issue" && j.photo_save_failed) setIssuePhotoWarning(ISSUE_PHOTO_SAVE_FAILED);
        onChanged();
        // A sent issue clears the form (including the photo).
        if (payload.action === "issue") {
          if (j.ok !== false && !j.error && (!j.already || j.followup_recorded || j.issue_replayed)) {
            issueRequest.current = null;
            setShowIssue(false);
            setIssueText("");
            setIssueRoom("");
          } else {
            setErr("We couldn't save your note. Your existing issue stays open. Please try again or email hello@gatehousehomecleaning.com.");
          }
        }
        // S13: several cards on file, none confirmed for this booking —
        // the server refuses to guess. Lead to the existing confirm_card
        // flow instead of leaving a dead Approve button; no charge made.
        if (j.error === "card_confirmation_required") {
          setNeedsCardChoice(true);
          setErr("We found more than one card on file and can't tell which one is for this visit — no charge was made. Please choose which card to use for this booking.");
        }
        if (j.error === "report_changed") {
          setErr("This report was updated since you opened it — please review the latest version before approving. No charge was made.");
        }
        if (j.error === "payment_processing") {
          setErr("Processing payment — a charge for this visit is already in progress. Please wait a moment and refresh; you won't be charged twice.");
        }
        // 3DS (DA-03): the challenge did not finish the payment —
        // either the first answer carried no client_secret, or the
        // re-approve after the challenge still needs action. Say so
        // plainly and do not loop: the client tries again or emails
        // us. No charge was made.
        if (j.error === "payment_requires_action") {
          setErr("Your card needs extra verification to complete this payment — please try again, or email hello@gatehousehomecleaning.com and we'll help you pay. No charge was made.");
        }
        // H1: the charge outcome is unknown — the payment may or may
        // not have gone through. Never show this as approved; the
        // retry re-checks the payment status first.
        if (j.error === "payment_unknown" || j.error === "payment_unconfirmed") {
          setErr("We haven’t confirmed the payment yet. Check its status before taking any other action.");
        }
      } else {
        setErr(payload.action === "issue" ? "We couldn’t confirm your message was received. Keep this page open and retry, or email hello@gatehousehomecleaning.com." : "Something went wrong — please try again, or email hello@gatehousehomecleaning.com.");
      }
    } catch {
      setErr(payload.action === "issue" ? "We couldn’t confirm your message was received. Keep this page open and retry, or email hello@gatehousehomecleaning.com." : "Something went wrong — please try again, or email hello@gatehousehomecleaning.com.");
    }
    setBusy(false);
  };

  if (!rep) {
    return (
      <div className="rounded-xl border border-border bg-card p-4 mb-6 text-left">
        <p className="text-sm text-muted-foreground">Loading your report…</p>
      </div>
    );
  }
  if (rep.state === "not_ready" || !rep.ok) {
    // V3: same conditions as /report — a bounced report means the
    // 24-hour window has not started; say so instead of the generic
    // "will appear" note.
    return (
      <div className="rounded-xl border border-border bg-card p-4 mb-6 text-left">
        <h2 className="font-heading text-lg font-bold mb-2">Cleaning report</h2>
        {rep.delivery_failed ? (
          <p className="text-sm text-foreground">
            We tried to email your photo report, but it couldn&apos;t be delivered — so the
            24-hour window has <strong>not</strong> started and no charge will happen until the
            report reaches you. Email hello@gatehousehomecleaning.com and we&apos;ll resend it
            another way.
          </p>
        ) : loadFailed ? (
          <>
            <p className="text-sm text-foreground mb-3">
              We couldn&apos;t load your report — check your connection and try again. Your link is fine.
            </p>
            <Button variant="outline" onClick={() => reload()}>
              Try again
            </Button>
          </>
        ) : (
          <p className="text-sm text-foreground">Your photos and checklist will appear here after your cleaning.</p>
        )}
      </div>
    );
  }
  // Unknown payments can only be checked, never retried from this state.
  // P0-4: preview mode is read-only — the server refuses every action
  // for preview tokens; the buttons hide here too.
  const isPreview = visitPreview || rep?.preview === true;
  const canAct = !isPreview && (rep.state === "awaiting" || rep.state === "payment_issue" || rep.state === "payment_unknown");
  const approvalDateBlock = rep.approval_date_block;
  const futureApprovalDate = approvalDateBlock?.date ?? visitDate;
  const isFutureVisit = Boolean(approvalDateBlock) || (() => {
    const d = visitDate;
    if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    return d > today;
  })();
  const cardActionable = !isPreview && !showIssue && (rep.state === "awaiting" || rep.state === "issue_open" || rep.state === "payment_issue");
  // A waived visit is closed without a charge: no card line, no
  // "Change card", no Approve — the banner below says so plainly.
  const isWaived = rep.state === "waived";
  // Rooms that appear in the report, for the issue-form room picker —
  // only real rooms, plus "Other / not listed" (shared IssueForm).
  const paid = rep.state === "paid";
  const uncertain = rep.state === "payment_unknown" || rep.payment_in_flight;
  const issueAction = isPreview || showIssue ? null
    : paid && rep.postpay_issue ? <p role="status">Your issue has been received. We’ll reply by email within one business day.</p>
    : rep.issue_window_closed ? <IssueContact />
    : <Button variant={paid ? "link" : "outline"} disabled={busy} onClick={() => setShowIssue(true)}>Report an issue</Button>;
  const reportRooms = Array.from(new Set([...(rep.checklist?.rooms ?? []).map((r) => r.name), ...(rep.photo_items ?? []).flatMap((p) => p.room ? [p.room] : [])]));
  // H17: "before" photos may be absent (e.g. QA-era reports) — say so
  // instead of letting the client compare a "before" that isn't there.
  const hasAfterPhotos = (rep.photo_items ?? []).some((p) => p.kind === "after");
  const hasBeforePhotos = (rep.photo_items ?? []).some((p) => p.kind === "before");
  return (
    <div className="rounded-xl border border-border bg-card p-4 mb-6 text-left">
      <h2 className="font-heading text-lg font-bold mb-2">Cleaning report</h2>
      {loadFailed && <p className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950" role="alert">Couldn't refresh your report — showing the last loaded version. Try again in a moment.</p>}
      {isPreview && !visitPreview && (
        <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4" role="status">
          <p className="font-semibold">Preview — actions are disabled</p>
          <p className="text-sm text-muted-foreground">This is how the client page looks. Nothing you do here changes the visit: Approve, Report an issue and card actions are turned off in preview.</p>
        </div>
      )}
      {/* Cabinets audit (fix 1): the dispute status comes FIRST, above
          the card details — the client must see at a glance that the
          payment is paused, what they reported, and when we reply,
          before any "Card we'll charge" line. */}
      {rep.state === "issue_open" && (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4" role="status">
          <p className="font-semibold mb-1">{rep.payment_in_flight
            ? "Issue received. A payment was already in progress and may still complete."
            : "Issue received. Automatic payment is paused for this visit."}</p>
          {rep.payment_in_flight && <p className="text-sm">We’ll review your concern either way. Refresh to check the payment result; no further automatic charge will be started.</p>}
          {rep.issue_room && <p className="text-sm">Room: {rep.issue_room}</p>}
          {rep.issue_reason && rep.issue_source === "client" && (
            <p className="text-sm">You told us: “{rep.issue_reason}”.</p>
          )}
          {typeof rep.issue_photo_count === "number" && (
            <p className="text-sm">
              {rep.issue_photo_count === 0
                ? "No photos are currently available with your message."
                : rep.issue_photo_count === 1
                  ? "1 photo is available with your message."
                  : `${rep.issue_photo_count} photos are available with your message.`}
            </p>
          )}
          {!rep.issue_decision && <p className="text-sm mt-1">We&apos;ll confirm by email and reply within one business day.</p>}
          <p className="text-sm">Questions? Email {support}{!emailOnly && <> or call <a className="underline" href="tel:+17705258599">(770) 525-8599</a></>}.</p>
        </div>
      )}
      <div className="rounded-xl border border-border bg-background p-4 mb-4">
        <dl className="space-y-1.5">
          {visitDate && (
            <div className="flex justify-between gap-4 text-sm">
              <dt className="text-muted-foreground">Visit date</dt>
              <dd className="font-semibold text-right">{fmtDateUS(visitDate)}</dd>
            </div>
          )}
          {visitWindow && (
            <div className="flex justify-between gap-4 text-sm">
              <dt className="text-muted-foreground">Arrival window (Atlanta time)</dt>
              <dd className="font-semibold text-right">{formatArrivalWindow(visitWindow)}</dd>
            </div>
          )}
          {rep.amount && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-y border-border py-2 text-base">
              <dt className="text-muted-foreground">This visit</dt>
              <dd className="text-right text-xl font-bold text-sage-foreground">{priceWithFrequency(rep.amount, rep.booking?.frequency)}</dd>
            </div>
          )}
          {cleanerName && (
            <div className="flex justify-between gap-4 text-sm">
              <dt className="text-muted-foreground">Cleaned by</dt>
              {/* A5: the cleaner's photo next to the name — a generic
                  User icon when the roster has no photo (Danielle
                  Littles has none stored), so the client always sees
                  who cleaned, with or without a picture. */}
              <dd className="font-semibold text-right flex items-center gap-2">
                {cleanerPhoto ? (
                  <img src={cleanerPhoto} alt="" className="w-6 h-6 rounded-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                ) : (
                  <span className="w-6 h-6 rounded-full bg-muted flex items-center justify-center" aria-hidden="true"><User className="w-4 h-4 text-muted-foreground" /></span>
                )}
                {cleanerName}
              </dd>
            </div>
          )}
          {cardLabel && !isWaived && rep.state !== "refunded" && rep.state !== "cancelled" && (
            <div className="flex justify-between gap-4 text-sm">
              {/* Cabinets audit (fix 1): while a dispute is open the
                  card is on file, not "to be charged" — the top block
                  already says the payment is paused. */}
              <dt className="text-muted-foreground">{rep.state === "paid" ? "Card charged" : rep.state === "issue_open" || rep.state === "payment_unknown" || rep.charge_timer_blocked || rep.charge_timer_block_reason ? "Card on file" : "Card we'll charge"}</dt>
              <dd className="font-semibold text-right">
                {cardLabel}
                {cardActionable && (
                  <> · <Link to={`/save-card?bt=${encodeURIComponent(bt)}&mode=change`} className="underline inline-flex min-h-[44px] items-center">Change card</Link></>
                )}
              </dd>
            </div>
          )}
        </dl>
      </div>
      {rep.amount && (
        <p className="text-sm text-muted-foreground">Price confirmed for this visit.</p>
      )}
      {canAct && !showIssue && rep.state !== "awaiting" && (
        <div className="mb-4 rounded-xl border border-primary/40 bg-primary/5 p-4">
          {rep.state === "payment_issue" ? (
            <>
              <p className="font-semibold mb-1">Your payment didn&apos;t go through.</p>
              <p className="text-sm mb-3">
                Your bank declined the charge{rep.amount ? ` of ${rep.amount}` : ""}, or asks for an extra confirmation.
                Your cleaning is done — only the payment is outstanding. Try the same card again, or change it.
              </p>
              <div className="flex flex-wrap gap-2">
                {/* B: no retry charge for a future visit. */}
                {!isFutureVisit && (
                <Button variant="hero" disabled={busy} onClick={() => void act({ action: "approve" })}>
                  {busy ? "Processing payment…" : rep.amount ? `Try charging ${rep.amount} again` : "Try the charge again"}
                </Button>
                )}
                <Button variant="outline" asChild>
                  <Link to={`/save-card?bt=${encodeURIComponent(bt)}&mode=change`}>Change card</Link>
                </Button>
                {issueAction}
              </div>
            </>
          ) : (
            <>
              <p className="text-sm mb-3">Checking the status won’t charge your card. If it stays unconfirmed, contact {support}.</p>
              <Button variant="hero" disabled={busy} onClick={async () => {
                setBusy(true);
                setErr("");
                try { await reload(); onChanged(); } finally { setBusy(false); }
              }}>
                {busy ? "Checking payment…" : "Check payment status"}
              </Button>
              {issueAction}
            </>
          )}
        </div>
      )}
      {isWaived && (
        <p className="mb-3 rounded-lg bg-sage/20 border border-sage/40 p-3 text-sm font-semibold">
          No charge for this visit — we&apos;ve reviewed your concern and closed this visit without charging your card. Nothing will be charged for this visit.
          {rep.issue_decision?.resolution ? (
            <> Our response: “{rep.issue_decision.resolution}”</>
          ) : null}
        </p>
      )}
      {rep.state === "issue_open" && !rep.issue_decision && (
        <div className="mb-3 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm">
          {!rep.payment_in_flight && <p>Your card is charged only if you approve the report.</p>}
          {!isPreview && (
            <Link to={`/report?bt=${encodeURIComponent(bt)}`} className="inline-flex min-h-[44px] items-center font-semibold underline">
              View report and issue
            </Link>
          )}
        </div>
      )}
      {rep.state === "issue_open" && rep.issue_decision && !rep.payment_in_flight && (
        <div className="mb-3 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm">
          {rep.issue_decision.decision === "payment_requested" ? (
            <p className="font-semibold mb-1">We&apos;ve reviewed your concern. Please review our response and approve the report when you&apos;re ready to pay.</p>
          ) : rep.issue_decision.decision === "reclean" ? (
            <p className="font-semibold mb-1">We&apos;ve reviewed your concern. We&apos;ll send you an updated report after the re-clean. Nothing will be charged unless you approve the report.</p>
          ) : (
            <p className="font-semibold mb-1">We&apos;ve reviewed your concern.</p>
          )}
          {rep.issue_decision.resolution ? (
            <p className="mb-1">Our response: “{rep.issue_decision.resolution}”</p>
          ) : null}
          {rep.issue_decision.decision === "reclean" && (rep.reclean_date || rep.resolution?.reclean_date) ? (
            <p className="mb-2">Re-clean agreed for <strong>{fmtDateUS(rep.reclean_date || rep.resolution?.reclean_date || "")}</strong>{rep.reclean_cleaner_name ? <> — {rep.reclean_cleaner_name}</> : null}.</p>
          ) : null}
          <p className="mb-3">Nothing will be charged until you approve — the automatic charge stays blocked for this visit.</p>
          {isFutureVisit ? (
            <ApprovalDateNotice date={futureApprovalDate} reclean={approvalDateBlock?.reclean} />
          ) : isPreview ? null : (
            <>
              <p id="issue-payment-effect" className="mb-2 text-sm">Approving closes your concern and charges your saved card.</p>
              <Button variant="hero" aria-describedby="issue-payment-effect" disabled={busy} onClick={() => void act({ action: "approve", resolve_issue: true })}>
                {busy ? "Processing payment…" : rep.issue_decision.decision === "payment_requested" && rep.amount ? `Approve & Pay ${rep.amount}` : rep.amount ? `Resolve issue & pay ${rep.amount}` : "Everything is fine now — approve"}
              </Button>
            </>
          )}
          {!isPreview && (
            <Link to={`/report?bt=${encodeURIComponent(bt)}`} className="mt-2 flex min-h-11 items-center font-semibold underline underline-offset-4">
              View report or add more details
            </Link>
          )}
        </div>
      )}
      {rep.state === "approved" && (
        <p className="mb-3 rounded-lg bg-sage/20 border border-sage/40 p-3 text-sm font-semibold">
          Approved — your payment is being completed{rep.amount ? ` — ${rep.amount} for this visit` : ""}. The receipt comes by email.
        </p>
      )}
      {rep.state === "paid" && (
        <p className="mb-3 rounded-lg bg-sage/20 border border-sage/40 p-3 text-sm font-semibold">
          Paid — thank you. <ReceiptStatus report={rep} />
        </p>
      )}
      {rep.state === "cancelled" && (
        <p className="mb-3 rounded-lg bg-muted border border-border p-3 text-sm font-semibold">
          This visit is cancelled. No cleaning payment will be taken from this report. Check your visit page for any cancellation fee.
        </p>
      )}
      {rep.state === "refunded" && (
        <p className="mb-3 rounded-lg bg-muted border border-border p-3 text-sm font-semibold">
          Refunded — no charge stands for this visit. If you have any questions, reply to your receipt email or contact us.
        </p>
      )}
      {rep.state === "awaiting" && (
        <ReviewNotice report={rep}>
          If we receive your issue before the deadline, automatic payment stops for this visit. Otherwise, if you haven’t paid, your card may be charged at the next scheduled billing time, not at the review deadline.
        </ReviewNotice>
      )}
      {rep.review_elapsed && !rep.issue_window_closed && !showIssue && (paid || canAct) && <p className="mb-3 text-sm">{damageHelp} Contact {support}.</p>}
      <ReportContent
        photoItems={rep.photo_items ?? []}
        checklist={rep.checklist}
        excludedRooms={rep.no_photo_zones ?? []}
        photosExpired={rep.photos_expired}
        renderPhoto={(p, _i, ctx) =>
          // M7: a null-url photo (the server could not sign it) renders
          // an honest placeholder — same wording as /report — instead
          // of a broken <img src="null">. The tile keeps its place in
          // the report, so the client sees what is missing, not a gap.
          !p.url ? (
            <div className="w-full rounded-lg border border-border bg-muted flex flex-col items-center justify-center gap-2 px-3 py-6 text-center">
              <p className="text-xs text-muted-foreground">
                This photo couldn&apos;t be loaded. The rest of the report is complete — email
                hello@gatehousehomecleaning.com and we&apos;ll resend it.
              </p>
              <button
                type="button"
                className="text-xs underline"
                onClick={() => reload()}
              >
                Try again
              </button>
            </div>
          ) : (
          <ZoomablePhoto
            src={p.url}
            alt={`${p.room ?? "Your home"} — ${p.kind === "before" ? "before" : "after"} cleaning`}
            photos={ctx.photos}
            index={ctx.index}
          >
            <figure>
              {/* Cabinets audit (fix 6): the grid loads the small
                  variant; the full size is requested only for zoom. */}
              <img src={p.thumb_url ?? p.url} alt={`${p.room ?? "Your home"} — ${p.kind === "before" ? "before" : "after"} cleaning`} className="max-h-80 w-full rounded-lg object-contain aspect-[4/3] bg-muted" loading="lazy" onError={(e) => { if (p.thumb_url && e.currentTarget.src !== p.url) e.currentTarget.src = p.url; }} />
              <figcaption className="mt-1 text-xs text-muted-foreground">
                {ctx.frameLabel}{p.note ? ` — ${p.note}` : ""}
              </figcaption>
            </figure>
          </ZoomablePhoto>
          )
        }
      />
      {rep?.report_visit_id && rep.publication_id && !isPreview && rep.charge_timer_block_reason !== "issue_open" &&
        <SameCleanerRequest token={bt} visitId={rep.report_visit_id} publication={rep.publication_id} paid={rep.state === "paid"} />}
      {hasAfterPhotos && !hasBeforePhotos && !rep.checklist?.rooms.some((r) => r.result) && (
        <p className="mb-3 text-sm text-muted-foreground">After photos only — no before photos were taken for this visit.</p>
      )}
      <PhotoPrivacyNote />

      {issuePhotoWarning && <p className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm" role="alert">{issuePhotoWarning}</p>}
      {err && <p className="mb-3 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{err}</p>}
      {!isPreview && !showIssue && needsCardChoice && (
        <p className="mb-3 text-sm">
          <Link to={`/save-card?bt=${encodeURIComponent(bt)}`} className="underline font-semibold">Choose a card for this visit</Link>
        </p>
      )}
      {/* B: the visit has not happened yet — a report that exists for a
          future date cannot be approved or paid. The server rejects an
          early Approve; this explains why the button is gone. */}
      {isFutureVisit && canAct && <ApprovalDateNotice date={futureApprovalDate} reclean={approvalDateBlock?.reclean} />}
      {canAct && !showIssue && rep.state === "awaiting" && (
        <div className="grid gap-3 sm:grid-cols-2 [&>button]:min-h-12 [&>button]:text-base">
          {/* B: the Approve button is gone for a future visit (see the
              note above); "Report an issue" stays — the client can
              still flag a problem with the report. */}
          {!isFutureVisit && (
          <Button variant="hero" disabled={busy} onClick={() => void act({ action: "approve" })}>
            {busy ? "Processing payment…" : rep.amount ? `Approve & pay ${rep.amount}` : "Approve & pay"}
          </Button>
          )}
          {issueAction}
        </div>
      )}
      {canAct && !showIssue && !isFutureVisit && rep.state === "awaiting" && (
        <p className="mt-2 text-sm text-muted-foreground">Approving charges your saved card.</p>
      )}
      {paid && issueAction}
      {!isPreview && (canAct || paid) && showIssue && (
        <div className="mt-4">
          <IssueForm
            rooms={reportRooms}
            room={issueRoom}
            onRoom={setIssueRoom}
            text={issueText}
            onText={setIssueText}
            busy={busy}
            closed={rep.issue_window_closed}
            submitLabel={paid || uncertain || rep.review_elapsed ? "Send issue" : "Send issue — pause payment"}
            helper={paid ? paidHelp : uncertain ? "A payment may already be in progress. Sending your issue won’t reverse it." : rep.review_elapsed ? damageHelp : draftHelp}
            onSubmit={(photo) => void act({ action: "issue", reason: issueText.trim(), room: issueRoom.trim() }, photo)}
            onCancel={() => setShowIssue(false)}
          />
        </div>
      )}
      {!isPreview && !showIssue && <PaidVisitActions report={rep} />}
      {/* C: the "Prefer the standalone page?" line is gone — the report
          already lives on this page; the standalone /report link is one
          tap away in the header-free cabinet, not a footer line. */}
    </div>
  );
}

const Visit = () => {
  const measuredStates = useRef(new Set<string>());
  const [searchParams] = useSearchParams();
  const { state } = useLocation();
  // One-time link token: resolved from the URL once, then stripped from
  // the address bar so it never reaches analytics (see tokenStrip.ts).
  const [bt] = useState<string>(() => searchParams.has("bt") || typeof state?.smsBookingToken !== "string"
    ? resolveLinkToken("bt", "gh_visit_bt", searchParams.toString()) : state.smsBookingToken);

  const [data, setData] = useState<VisitData | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const focusReport = useCallback((element: HTMLElement | null) => {
    if (element && window.location.hash === "#report") {
      element.scrollIntoView({ block: "start" });
    }
  }, []);
  const focusDateOptions = useCallback((element: HTMLElement | null) => {
    if (element && window.location.hash === "#choose-date") {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "start" });
    }
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  // G6: a failed refetch must not wipe a loaded visit, and a network
  // failure must never be labeled an invalid link.
  const dataRef = useRef<VisitData | null>(null);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);
  const [proposed, setProposed] = useState("");
  const [cancelScope, setCancelScope] = useState<"once" | "stop">("once");
  const [reviewedCancelFee, setReviewedCancelFee] = useState<number | null>(null);
  const [zones, setZones] = useState("");
  const [accessSaved, setAccessSaved] = useState(false);
  const [entryMethod, setEntryMethod] = useState<string | null>(null);
  const [entryNote, setEntryNote] = useState("");
  const [teamDraft, setTeamDraft] = useState<{ text: string; version: string; entry?: string } | null>(null);
  const [teamNotice, setTeamNotice] = useState("");
  const [noteSaved, setNoteSaved] = useState(false);
  const [entrySecret, setEntrySecret] = useState("");
  const [lockupDate, setLockupDate] = useState<string | null>(null);
  const [entryRemoved, setEntryRemoved] = useState(false);
  const [entryError, setEntryError] = useState("");
  const [entryEditorOpen, setEntryEditorOpen] = useState(false);
  const entryHeadingRef = useRef<HTMLHeadingElement>(null);

  const [confirmingCard, setConfirmingCard] = useState(false);
  const visitRead = useRef(0);
  const activeVisitRead = useRef<number | null>(null);
  const load = useCallback(async (refreshReport = true, background = false) => {
    // A slow response must have a chance to finish before the next timer read.
    if (background && activeVisitRead.current === visitRead.current) return;
    const read = ++visitRead.current;
    if (!bt) {
      setData({ ok: false, state: "invalid_link" });
      setLoading(false);
      return;
    }
    // G6: loading, transient error, and invalid link are three distinct
    // states. A bad HTTP status or an unparsable body is a transient
    // failure (with Retry), never an "invalid link"; a failed refetch
    // keeps the last loaded visit and only notes the refresh failure.
    // A refetch never flashes the loading screen over loaded content.
    activeVisitRead.current = read;
    if (!dataRef.current) setLoading(true);
    try {
      const r = await readCustomerPage("visit", bt);
      let j: VisitData;
      try {
        j = (await r.json()) as VisitData;
      } catch {
        throw new Error("unparsable");
      }
      if (read !== visitRead.current) return;
      if (!r.ok || j.ok === false) {
        if (j.state === "invalid_link") {
          setData({ ok: false, state: "invalid_link" });
        } else {
          throw new Error("transient");
        }
      } else {
        setData(j);
        setRefreshFailed(false);
        if (refreshReport) setRefreshVersion((version) => version + 1);
        // A confirmation can arrive while the customer is typing.
        // Refresh untouched fields only. Never refill a private code.
        // An unsaved code must never follow a new team, time or entry revision.
        const previous = background ? dataRef.current : null;
        const entryChanged = previous && previous.entry_revision !== j.entry_revision;
        const method = (v: VisitData) => v.entry?.method ?? toVisitMethod(v.entry_choice?.method ?? null);
        const note = (v: VisitData) => v.entry?.note ?? v.entry_choice?.notes ?? "";
        setZones(value => previous && value !== (previous.no_photo_zones ?? "") ? value : j.no_photo_zones ?? "");
        setLockupDate(value => previous && !entryChanged && previous.entry_date === j.entry_date &&
          value !== (previous.lockup_requested ? previous.entry_date : null)
          ? value : j.lockup_requested ? j.entry_date ?? null : null);
        setEntryMethod(value => previous && !entryChanged && value !== method(previous) ? value : method(j));
        setEntryNote(value => previous && !entryChanged && value !== note(previous) ? value : note(j));
        if (!previous || entryChanged || previous.state !== j.state) setEntrySecret("");
        if (!previous || entryChanged) {
          setEntryRemoved(false);
          setNoteSaved(false);
          setEntryError("");
          setEntryEditorOpen(false);
        }
      }
    } catch {
      if (read !== visitRead.current) return;
      const prev = dataRef.current;
      if (background && prev?.state === "awaiting_confirmation") return;
      if (prev && prev.state !== "invalid_link" && prev.state !== "transient_error") {
        setRefreshFailed(true);
      } else {
        setData({ ok: false, state: "transient_error" });
      }
    } finally {
      if (activeVisitRead.current === read) activeVisitRead.current = null;
    }
    setLoading(false);
  }, [bt]);

  useEffect(() => {
    void load();
  }, [load]);

  // The date is local to the service area. Keep the open visit current through
  // arrival and report preparation, then stop before the payment screen.
  const todayET = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const serviceDay = data?.state === "confirmed" && (data.cleaning_started || data.report_preparing ||
    data.booking?.confirmed_date === todayET);
  const emailEntryDate = data?.email_only && data.entry_available ? data.entry_date : null;
  useEffect(() => {
    if (busy || confirmingCard) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void load(true, true);
    };
    // A page left open overnight still needs today's server-side eligibility.
    // Before the visit, check the local day without polling the server.
    const poll = data?.state === "awaiting_confirmation" || serviceDay || emailEntryDate === todayET;
    const timer = (poll || emailEntryDate) && !data?.preview
      ? window.setInterval(() => {
          if (poll || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }) !== todayET) onVisible();
        }, 45_000) : undefined;
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [load, data?.state, data?.preview, emailEntryDate, todayET, serviceDay, busy, confirmingCard]);

  // V7: returns whether the write actually landed, so callers never
  // show a success note after a failed save.
  const post = async (payload: Record<string, unknown>): Promise<boolean> => {
    const entryAction = ["confirm_access", "save_entry", "delete_entry", "set_entry_choice"].includes(String(payload.action))
      || (payload.action === "update_access" && "notes" in payload);
    visitRead.current++; // A late GET must not undo a successful write.
    setBusy(true);
    setError("");
    setEntryError("");
    try {
      const r = await fetch("/api/visit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bt, ...payload, entry_revision: entryAction || payload.action === "save_team_note" ? data?.entry_revision : undefined }),
        redirect: "error",
      });
      const j = (await r.json()) as VisitData & { ok: boolean; error?: string };
      if (payload.action === "save_team_note" && (!r.ok || j.ok === false)) {
        if (j.error === "team_note_changed") await load(false, true);
        setTeamNotice(j.error === "private_team_note"
          ? "Keep codes, keys and entry instructions out of this field. Use Home entry for access."
          : j.error === "team_note_changed"
            ? "Visit details changed. Check the latest visit before saving again."
            : "Couldn’t save. Please try again or email Gatehouse.");
        return false;
      }
      if (payload.action === "cancel" && r.status === 409 && j.error === "cancellation_fee_changed") {
        setReviewedCancelFee(null);
        if (typeof j.cancel_fee_cents === "number") {
          setData((current) => current && { ...current, cancel_fee_cents: j.cancel_fee_cents });
        }
        await load();
        setError("Your visit is still active. The cancellation fee has changed. Open Cancel options to review it.");
        return false;
      }
      if (r.ok && j && j.ok !== false && j.state && j.state !== "invalid_link") {
        setData(j);
        setRefreshFailed(false);
        if (["save_entry", "delete_entry", "set_entry_choice"].includes(String(payload.action))) {
          setLockupDate(j.lockup_requested ? j.entry_date ?? null : null);
          setEntryMethod(j.entry?.method ?? toVisitMethod(j.entry_choice?.method));
          setEntryNote(j.entry?.note ?? j.entry_choice?.notes ?? "");
          setNoteSaved(false);
          setEntrySecret("");
          setEntryRemoved(payload.action === "delete_entry");
          setEntryEditorOpen(false);
          entryHeadingRef.current?.focus();
        }
        if (payload.action === "update_access" && "notes" in payload) setEntryNote(j.entry?.note ?? "");
        setReviewedCancelFee(null);
        return true;
      }
      if (entryAction && j.error === "secret_in_note") {
        setEntryError("Keep codes out of notes. Use the private Entry details field instead.");
        return false;
      }
      if (entryAction && ["entry_changed", "entry_not_ready", "entry_not_available", "entry_date_changed", "entry_sync_failed"].includes(j.error ?? "")) {
        await load(false);
        setEntryError("Your entry settings may have changed. Review the latest details before trying again.");
        return false;
      }
      if (j.error === "cleaning_started") {
        await load();
        setReviewedCancelFee(null);
        setError("Cleaning has started. No changes were made. Contact Gatehouse for help.");
        return false;
      }
      if (j.error === "report_locked") {
        await load();
        setError("The cleaner already submitted the report. No changes were made.");
        return false;
      }
      if (j.error === "already_cancelled") {
        await load();
        return payload.action === "cancel";
      }
      if (j.error === "date_in_past" || j.error === "bad_date" || j.error === "date_not_offered") {
        setError(j.error === "date_not_offered"
          ? "That date is no longer available. Refresh your visit or request a different date."
          : "Please choose a valid future date. That date is no longer available.");
      } else if (j.error === "proposal_not_saved") {
        setError("We couldn't save your date request. Your current date has not changed. Please try again.");
      } else {
        (entryAction ? setEntryError : setError)("Something went wrong — please try again, or email hello@gatehousehomecleaning.com.");
      }
      return false;
    } catch {
      if (payload.action === "save_team_note") {
        setTeamNotice("Connection lost. Refresh to check whether your instructions were saved.");
      } else if (entryAction) {
        await load(false, true);
        setEntryError("We lost the connection. Check the latest entry status before trying again.");
      } else {
        setError("Something went wrong — please try again, or email hello@gatehousehomecleaning.com.");
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const confirmCard = async () => {
    if (!bt || confirmingCard) return;
    visitRead.current++;
    setConfirmingCard(true);
    setError("");
    try {
      const r = await fetch("/api/card-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bt, action: "confirm_card" }),
      });
      const j = (await r.json()) as { ok?: boolean };
      if (r.ok && j.ok) {
        await load();
      } else {
        setError("We couldn't confirm that card. Please try again, or add a different card.");
      }
    } catch {
      setError("We couldn't confirm that card. Please try again, or add a different card.");
    }
    setConfirmingCard(false);
  };

  useEffect(() => {
    if (!data || measuredStates.current.has(data.state)) return;
    const event = ({ confirmed: "gh_visit_confirmed_view", report_sent: "gh_report_view", paid: "gh_payment_success_view", issue_open: "gh_issue_status_view" } as const)[data.state as "confirmed" | "report_sent" | "paid" | "issue_open"];
    if (event && trackFunnel(event)) measuredStates.current.add(data.state);
  }, [data?.state]);

  const b = data?.booking ?? {};
  const fee = data?.cancel_fee_cents ?? 0;
  const photoRooms = data?.rooms ?? [];
  const excluded = photoRooms.filter(name => photoBlocked(zones, name, photoRooms));
  const changeZones = (next: string) => { setAccessSaved(false); setZones(next); };
  // P0-4: preview mode is read-only — the server refuses every action
  // for preview tokens; the action sections hide here too.
  const isPreview = data?.preview === true;
  const scheduleLocked = data?.schedule_locked || data?.report_preparing;
  const manageable = !scheduleLocked &&
    !isPreview && data && ["awaiting_confirmation", "confirmed", "date_declined"].includes(data.state);
  // B6: a passed date is reschedulable/cancellable like a pending one —
  // but entry and no-photo zones only apply to a live visit.
  const canReschedule = !scheduleLocked &&
    !isPreview && data && ["awaiting_confirmation", "confirmed", "date_declined", "date_passed"].includes(data.state);
  const canCancel = canReschedule || (!scheduleLocked && !isPreview && (data?.state === "card_needed" || data?.state === "card_failed"));
  // A parking-only note or an "add later" preference does not tell the cleaner how to get in.
  const entryReady = data?.entry_ready ?? (data?.entry?.method === "home" || data?.entry?.method === "someone"
    || (data?.entry?.method === "arrange" && (data.entry.has_secret
      || (data.entry_choice?.detail === "other" && Boolean(data.entry.note.trim()))))
    || (!data?.entry?.method && entryChoiceSettled(data?.entry_choice?.method)));
  const cardChoiceNeeded = !isPreview && Boolean(data?.has_card && !data.card_confirmed
    && (data.state === "awaiting_confirmation" || data.state === "confirmed"));
  const savedEntryMethod = data?.entry?.method ?? toVisitMethod(data?.entry_choice?.method);
  const entryEdits = entryMethod !== savedEntryMethod || !!entrySecret.trim() ||
    entryNote !== (data?.entry?.note ?? data?.entry_choice?.notes ?? "") ||
    lockupDate !== (data?.lockup_requested ? data.entry_date : null);
  const teamChanged = teamDraft && (teamDraft.version !== data?.team_note_version || teamDraft.entry !== data?.entry_revision);
  const entryOpen = !isPreview && data?.entry_available && !data.report_preparing &&
    (data.state === "confirmed" || data.state === "issue_open");
  const entryDate = data?.entry_date || (data?.state === "confirmed" ? b.confirmed_date : null);
  const entryWindow = data?.state === "confirmed" ? b.window : null;
  const canConfirmAccess = data?.email_access_can_confirm && data.entry_revision && entryReady &&
    entryDate && (entryWindow || data.state === "issue_open");
  const entryNeeded = !isPreview && data?.entry_available && !data.email_access_confirmed && !entryReady && !data.cleaning_started && !data.report_preparing;
  const paymentNote = data?.state === "confirmed" && !cardChoiceNeeded && !data.report_preparing &&
    !data.charge_timer_blocked && !data.charge_timer_block_reason && (
      <p className="my-3 rounded-xl bg-sage/30 px-3 py-2 text-left text-sm leading-relaxed text-sage-foreground">
        <strong>No payment due now.</strong> Once we send your report, you’ll have 24 hours to approve payment or report a problem before automatic payment can start.
      </p>
    );
  const pendingChange = canReschedule && data?.proposed_pending && data.proposed_date && (
    <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-left text-amber-950" role="status">
      Requested change: <strong>{fmtDateUS(data.proposed_date)}</strong>. We’re checking availability.
      <span className="mt-1 block text-sm">
        {data.state === "confirmed" && b.confirmed_date
          ? <>Current visit: <strong>{fmtDateUS(b.confirmed_date)}</strong>. This stays scheduled until we confirm the change.</>
          : <>{b.confirmed_date && <>Previous date: <strong>{fmtDateUS(b.confirmed_date)}</strong>. </>}The new date isn’t booked yet. We’ll email you when it’s confirmed.</>}
      </span>
    </p>
  );
  // MB-29: a past date can never be confirmed (the server refuses it
  // later) — say so now instead of a generic error after the round trip.
  const tomorrowET = new Date(Date.parse(`${todayET}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const requestProposedDate = () => {
    if (proposed && proposed <= todayET) {
      setError("Please choose tomorrow or a later date.");
      return;
    }
    void post({ action: "propose_date", date: proposed });
  };
  const isCleaningDay = data?.state === "confirmed" && b.confirmed_date === todayET;
  // H16: after a detach, has_card is false but the card_confirmed
  // journal event (and its last4) survives. The paid receipt line
  // ("Card charged") is a historical fact and still shows; a future
  // charge ("Card we'll charge") needs a card actually on file.
  const cardBrandLabel = data?.card_brand ? data.card_brand.replace(/\b\w/g, (c) => c.toUpperCase()) : "Card";
  const cardLabel = data?.card_last4 && (data?.state === "paid" ? data.card_confirmed : data.has_card)
    ? `${cardBrandLabel} ••••${data.card_last4}`
    : null;

  const availableAltDates = (data?.alt_dates ?? []).filter((date) => date >= todayET);
  const rows: Array<[string, string]> = [];
  if (b.service) rows.push(["Service", b.service + (b.first_service === "deep" ? " · First visit: Deep clean" : "")]);
  // The rooms this visit covers — the same list the cleaner checklist
  // and the owner report show. A visit booked before the work scope
  // was stored has none, so the row is omitted.
  if (data?.rooms?.length) rows.push(["Rooms we'll clean", data.rooms.join(", ")]);
  if (data?.visit_priority) rows.push(["Your priority", priorityNames[data.visit_priority]]);
  // The confirmed schedule is prominent above preparation, with no
  // duplicate date/window in the lower service and payment details.
  if (data?.state !== "confirmed") {
    if (b.confirmed_date) rows.push(["Visit date (confirmed)", fmtDateUS(b.confirmed_date)]);
    else if (b.requested_date) rows.push([data?.state === "date_passed" ? "Requested date (already passed)" : "Requested date", fmtDateUS(b.requested_date)]);
    if (b.window) rows.push(["Arrival window (Atlanta time)", formatArrivalWindow(b.window)]);
  }
  if (b.first) rows.push(["This visit", priceWithFrequency(b.first, b.frequency)]);
  if (b.recurring) rows.push(["Then, per visit", priceWithFrequency(b.recurring, b.frequency)]);
  // Payment-method status without full details: brand + last 4 only,
  // shown once the card is confirmed for this booking. report_sent has
  // its own "Card we'll charge" line below, so it is excluded here to
  // avoid showing the card twice. A detached card is not "on file"
  // even though the card_confirmed journal event survives the detach
  // — has_card is the live gate for this prospective claim.
  if (data?.has_card && data.card_confirmed && data.card_last4 && data.state !== "cancelled" && data.state !== "report_sent") {
    rows.push(["Payment method", `${data.card_brand ? data.card_brand.replace(/\b\w/g, (c) => c.toUpperCase()) : "Card"} on file ••••${data.card_last4}`]);
  }

  const bookingDetails = rows.length > 0 && (
    <dl className={data?.state === "confirmed" ? "mt-3 space-y-2 border-t border-border pt-3" : "space-y-2"}>
      {rows.map(([label, value]) => (
        <div key={label} className={label === "This visit"
          ? "flex flex-wrap items-baseline justify-between gap-2 border-t border-border pt-2 text-base"
          : "flex justify-between gap-3 text-sm"}>
          <dt className="max-w-[48%] shrink-0 text-muted-foreground">{label}</dt>
          <dd className={label === "This visit" ? "min-w-0 text-right text-xl font-bold text-sage-foreground" : "min-w-0 text-right font-semibold"}>{value}</dd>
        </div>
      ))}
    </dl>
  );

  const emailGatehouse = <a className="underline font-semibold" href="mailto:hello@gatehousehomecleaning.com">email Gatehouse</a>;
  const cleanerProfile = data?.cleaner ? (
    <div className="flex items-center gap-4">
      <span className="relative w-16 h-16 rounded-full bg-sage flex items-center justify-center shrink-0 overflow-hidden">
        <User className="w-8 h-8 text-sage-foreground" aria-hidden="true" />
        {data.cleaner.photo && (
          <img src={data.cleaner.photo} alt="" className="absolute inset-0 w-16 h-16 rounded-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
        )}
      </span>
      <div className="min-w-0 text-left">
        <p className="text-sm uppercase tracking-wide text-muted-foreground">{data.cleaner.lead_name ? "Your cleaning team" : "Your cleaner"}</p>
        <p className="font-heading text-xl font-bold break-words">{data.cleaner.name}</p>
        {data.cleaner.lead_name && <p className="text-sm">{data.cleaner.lead_name} will take care of entry and lock-up if needed.{data.email_only && " Gatehouse coordinates access."}</p>}
        {!data.email_only && data.cleaner.phone && (
          <p className="text-sm">
            <a className="inline-flex min-h-11 items-center font-medium underline underline-offset-4" href={`tel:${data.cleaner.phone.replace(/\D/g, "")}`}>Call cleaner {data.cleaner.lead_name || data.cleaner.name}</a> · {data.cleaner.phone}
          </p>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="page-shell min-h-[80vh] bg-background">
      <SEO
        url="https://www.gatehousehomecleaning.com/visit"
        title="Manage Your Visit | Gatehouse Home Cleaning"
        description="Check your visit status and your cleaner, and reschedule or cancel your date without filling out the form again."
        noindex
      />
      <div className="container max-w-2xl pt-5 pb-10 [overflow-wrap:anywhere]">
        {!loading && data?.preview === true && (
          <div className="mb-6 rounded-xl border border-amber-300 bg-amber-50 p-4 text-left" role="status">
            <p className="font-semibold">Preview — actions are disabled</p>
            <p className="text-sm text-muted-foreground">This is how the client page looks. Nothing you do here changes the visit: date changes, entry details, cancel and card actions are turned off in preview.</p>
          </div>
        )}
        {loading && (
          <div className="text-center">
            <Loader2 className="w-16 h-16 text-sage-foreground mx-auto mb-6 animate-spin" aria-hidden="true" />
            <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-4">Loading your visit…</h1>
          </div>
        )}

        {!loading && data?.state === "invalid_link" && (
          <div className="text-center">
            <AlertTriangle className="w-16 h-16 text-destructive mx-auto mb-6" strokeWidth={1.5} aria-hidden="true" />
            <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-4">This link isn&apos;t valid</h1>
            <p className="text-lg text-foreground mb-6">
              The link may have expired or been copied incompletely. Email{" "}
              <a href="mailto:hello@gatehousehomecleaning.com" className="underline">hello@gatehousehomecleaning.com</a>{" "}
              and we&apos;ll send you a fresh one.
            </p>
          </div>
        )}

        {data?.notification_email_sent === false && <p role="status" className="rounded-xl border border-border bg-card p-4 mb-6">Your change is saved, but its email confirmation could not be sent. Your current status is shown here — you do not need to repeat the change.</p>}
        {!loading && data?.state === "transient_error" && (
          <div className="text-center">
            <AlertTriangle className="w-16 h-16 text-destructive mx-auto mb-6" strokeWidth={1.5} aria-hidden="true" />
            <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-4">Couldn&apos;t load your visit</h1>
            <p className="text-lg text-foreground mb-6">
              Something went wrong on our side or with your connection. Your link is fine — please try again.
            </p>
            <Button variant="hero" size="lg" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}

        {!loading && data && data.state !== "invalid_link" && data.state !== "transient_error" && (
          <div>
              <Button variant="ghost" size="sm" disabled={busy} className="float-right ml-2 min-h-11 px-2" onClick={() => void load()}>
                <RefreshCw aria-hidden="true" className="mr-1 h-4 w-4" /> Refresh
              </Button>
              <h1 className="mb-3 min-h-11 pt-1 text-left font-heading text-3xl font-bold text-sage-foreground md:text-4xl" aria-live="polite">
                {data.cleaning_started ? "Cleaning in progress" : data.report_preparing && data.state !== "issue_open" ? "Your report is being prepared"
                  : pendingChange && ["date_passed", "date_declined"].includes(data.state) ? "New date requested"
                  : STATE_HEADLINE[data.state] ?? "Your visit"}
              </h1>
            {refreshFailed && <p role="alert" className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950">Couldn't refresh your visit — showing the last loaded version. Try again in a moment.</p>}
            {entryError && !entryOpen && <p role="alert" className="mb-3 text-destructive">{entryError}</p>}
            {pendingChange}
            {data.cleaning_started && <p className="mb-4">We’ll email your report after cleaning. For help now, {data.email_only ? emailGatehouse : <a className="underline" href="tel:+17705258599">call Gatehouse</a>}.</p>}
        {data.state === "confirmed" && (
              <section aria-label="Confirmed visit details" className="mb-3 rounded-2xl border border-border bg-card p-3 text-left sm:p-5">
                <dl className="mb-3 grid gap-2 border-b border-border pb-3 min-[430px]:grid-cols-2">
                  <div>
                    <dt className="flex items-center gap-1.5 text-sm text-muted-foreground"><CalendarDays aria-hidden="true" size={16} className="shrink-0" />Visit date (confirmed)</dt>
                    <dd className="font-heading text-xl font-bold">{b.confirmed_date ? fmtDateUS(b.confirmed_date) : "To be confirmed"}</dd>
                  </div>
                  <div>
                    <dt className="flex items-center gap-1.5 text-sm text-muted-foreground"><Clock3 aria-hidden="true" size={16} className="shrink-0" />Arrival window (Atlanta time)</dt>
                    <dd className="font-heading text-xl font-bold">{formatArrivalWindow(b.window)}</dd>
                  </div>
                </dl>
                {data.cleaner?.name?.trim() ? cleanerProfile : (
                  <div>
                    <p className="font-semibold">Cleaner assignment pending</p>
                    <p className="text-sm text-foreground">We’ll email you when your cleaner is assigned. If your visit is approaching and no cleaner is shown here, <a className="underline" href="mailto:hello@gatehousehomecleaning.com">contact Gatehouse</a>.</p>
                  </div>
                )}
                {bookingDetails}
                {!entryNeeded && paymentNote}
                {!isPreview && !data.cleaning_started && !data.report_preparing && isCleaningDay && (
                  <details className="mt-2 border-t border-border">
                    <summary className="cursor-pointer py-3 font-semibold">Cleaner hasn’t arrived?</summary>
                    <p>If the arrival window has passed, {data.email_only ? emailGatehouse : "call us"} before cancelling. We’ll check with your cleaner. If they can’t come, we’ll offer a new date or cancel at no charge.</p>
                    {!data.email_only && <a className="inline-flex min-h-11 items-center py-2 font-semibold underline" href="tel:+17705258599">Call Gatehouse (770) 525-8599</a>}
                  </details>
                )}
              </section>
            )}
            {cardChoiceNeeded && (
              <div className="rounded-xl border border-amber-500/60 bg-amber-50 p-4 mb-6 text-left">
                <p className="font-semibold mb-1">Use your card on file for this booking?</p>
                <p className="text-sm text-foreground mb-3">
                  We found a card on file for your email
                  {data.card_last4 ? <> — <strong>{data.card_brand ? data.card_brand.replace(/\b\w/g, (c) => c.toUpperCase()) : "Card"} ending in ••••{data.card_last4}</strong></> : null}.
                  A card saved earlier is never used for a new booking without your say-so. Nothing is charged today.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="hero" disabled={confirmingCard || busy} onClick={() => void confirmCard()}>
                    {confirmingCard ? "Confirming…" : "Use this card for this booking"}
                  </Button>
                  <Button variant="outline" asChild>
                    <Link to={`/save-card?bt=${encodeURIComponent(bt)}&mode=change`}>Add a different card</Link>
                  </Button>
                </div>
                {error && <p className="mt-2 text-sm text-destructive">{error}</p>}
              </div>
            )}
            {!isPreview && data.locked_on && (
              <p role="status" className="mb-5 rounded-xl bg-sage p-4 text-sage-foreground">
                Your cleaner confirmed they locked up and left your home on {fmtDateUS(data.locked_on)}.
              </p>
            )}
            {entryOpen && (
              <section className={entryReady ? "mb-4 rounded-2xl border border-border bg-card p-4 text-left" : "mb-4 rounded-2xl border border-primary/40 bg-card p-4 text-left"} aria-labelledby="visit-entry-heading">
                <h2 id="visit-entry-heading" ref={entryHeadingRef} tabIndex={-1} className="flex items-center gap-2 font-heading text-lg font-bold">
                  {entryReady && (!data.email_only || data.email_access_confirmed) && <CheckCircle2 size={19} className="text-sage-foreground" aria-hidden="true" />}Home entry
                </h2>
                {entryError && <p role="alert" className="mt-2 text-destructive">{entryError}</p>}
                {entryRemoved && <p role="status" className="mt-2">Entry instructions removed. If you used a code, disable it on your lock, too.</p>}
                {data.state === "issue_open" && <p className="mt-1 text-sm">Add entry instructions for your re-clean. Previous entry codes were removed after the original visit.</p>}
                <p className="mt-1 text-sm text-muted-foreground" role="status">
                  {data.cleaning_started ? (data.entry_changed_after_start
                    ? "Entry changed during cleaning. Gatehouse can see the update. If you shared a code, disable it on your lock when it’s no longer needed."
                    : "Changing entry details now won’t stop the cleaning. Disable any old code on your lock, too.")
                    : entryReady ? <><span className="font-semibold text-sage-foreground">Entry instructions saved.</span>{" "}
                    {savedEntryMethod === "home" ? "You’ll be home to let your cleaner in."
                      : savedEntryMethod === "someone" ? "Someone will meet your cleaner."
                      : data.entry_choice?.detail === "lockbox" ? "Your cleaner will use the lockbox."
                      : data.entry_choice?.detail === "door_code" ? "Your cleaner will use the door code."
                      : data.entry?.has_secret ? "Your cleaner will use your private entry details." : "Your cleaner will follow your entry instructions."}</>
                    : data.email_access_confirmed ? "You can add private entry instructions here if needed."
                    : data.entry?.has_secret ? "The saved entry details aren’t available. Please replace them before the visit."
                    : data.entry?.method === "arrange" ? "Entry preference saved. We still need to confirm how your cleaner will get in."
                    : "Tell your cleaner how to get in before the visit."}
                </p>
                {entryReady && !data.cleaning_started && !refreshFailed && !data.email_access_confirmed && (
                  <p className="mt-2 text-sm">Saving instructions doesn’t authorize entry. {data.email_only ? "Confirm access separately on the day of your visit." : "Confirm access when your cleaner calls."}</p>
                )}
                {data.email_only && !data.cleaning_started && !refreshFailed && (
                  <div className="mt-3 space-y-2 rounded-xl bg-sage/30 p-3">
                    {data.email_access_confirmed ? (
                      <p role="status"><strong>Access confirmed for today.</strong> If you change the entry instructions, you’ll need to confirm again.</p>
                    ) : <>
                      {canConfirmAccess ? (
                        entryEditorOpen || entryEdits ? <p>{entryEdits ? "Save your changes or refresh to discard them before confirming access." : "Close entry settings to confirm access."}</p> : <>
                          <p className="font-semibold">{fmtDateUS(entryDate)}{entryWindow && ` · ${formatArrivalWindow(entryWindow)}`}</p>
                          <p id="entry-permission">You’re allowing your cleaning team to enter today as arranged above. This does not authorize payment.</p>
                          <Button variant="hero" className="min-h-12 w-full px-3" disabled={busy}
                            aria-describedby="entry-permission" onClick={() => void post({ action: "confirm_access" })}>
                            Confirm access for today
                          </Button>
                        </>
                      ) : <p>{entryDate === todayET
                        ? entryReady ? "Access is on hold. Please check with Gatehouse before the team leaves." : "Save your entry details first, then confirm access here."
                        : "Come back here on your visit day to confirm access."}</p>}
                      <p className="text-sm">You can also {emailGatehouse} to confirm. Never email a code. Without confirmation, we’ll cancel at no charge.</p>
                    </>}
                  </div>
                )}
                {!data.cleaning_started && !entryEditorOpen && !data.lockup_requested && data.entry_date && entryMethod === "arrange" &&
                  <p className="mt-2">Will the home be empty? You can request a lock-up confirmation in your entry instructions.</p>}
                {data.lockup_requested && !entryEditorOpen &&
                  <p className="mt-2">We’ll include your cleaner’s lock-up confirmation in your report email once they’ve checked the door.</p>}
                <Button
                  disabled={busy} className="mt-3 w-full min-h-12 sm:w-auto" variant={entryReady || data.email_access_confirmed ? "outline" : "hero"}
                  aria-expanded={entryEditorOpen} aria-controls="visit-entry-editor"
                  onClick={() => setEntryEditorOpen((open) => !open)}
                >
                  {entryEditorOpen ? "Hide entry settings" : entryReady ? "Edit entry instructions" : "Add entry instructions"}
                </Button>
                {!data.email_only && !data.cleaning_started && !data.report_preparing && (data.state === "confirmed" || data.entry_date) && <p className="mt-2 text-base">{CLIENT_CALL}</p>}
                <div id="visit-entry-editor" hidden={!entryEditorOpen} className="mt-4">
                <h3 className="font-semibold mb-3">How would you like to arrange entry?</h3>
                {!entryChoiceSettled(data.entry_choice?.method as EntryMethodChoice | null) && !data.entry?.method && (
                  <p className="mb-3 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm" role="status">
                    You can choose an entry option or ask us to contact you.
                  </p>
                )}
                {data.entry_choice?.method && (
                  <p className="text-sm text-foreground mb-3">{`Your booking entry choice: ${entrySummaryLabel(data.entry_choice.method as EntryMethodChoice, data.entry_choice.detail as EntryDetailChoice | null).replace(/\.$/, "")}. You can change it below.`}</p>
                )}
                <div role="radiogroup" aria-label="How would you like to arrange entry?" className="space-y-2 mb-4">
                  {[
                    { key: "home", label: "I’ll be home to let the cleaner in." },
                    { key: "someone", label: "Someone else will meet the cleaner." },
                    { key: "arrange", label: "I’ll arrange entry before the visit." },
                  ].map((o) => (
                    <label key={o.key} className="flex min-h-[44px] items-center gap-2 text-sm">
                      <input type="radio" name="entry-method" value={o.key} checked={entryMethod === o.key} disabled={busy} onChange={() => { if (o.key !== "arrange" && entrySecret.trim() && !window.confirm("Discard the entry details you just typed?")) return; if (o.key !== "arrange") setEntrySecret(""); setEntryMethod(o.key); if (o.key !== "arrange") setLockupDate(null); setEntryRemoved(false); }} className="h-5 w-5" />
                      {o.label}
                    </label>
                  ))}
                </div>
                {(entryMethod === "home" || entryMethod === "someone") && (
                  <p className="text-sm text-foreground mb-3">No codes or keys are needed for this choice. You can add an optional note below.</p>
                )}
                {entryMethod === "arrange" && (
                  <>
                    {data.entry_date && (
                      <label className="mb-3 flex min-h-12 items-start gap-3 rounded-xl border p-3">
                        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" disabled={busy}
                          checked={lockupDate === data.entry_date}
                          onChange={e => { setLockupDate(e.target.checked ? data.entry_date ?? null : null); setEntryRemoved(false); }} />
                        <span>No one will be home. Please lock up and confirm in my report email.</span>
                      </label>
                    )}
                    <label htmlFor="v-entry-secret" className="block text-sm font-medium mb-1.5">Entry details (private)</label>
                    <input type="password" autoComplete="off" spellCheck={false}
                      id="v-entry-secret" disabled={busy} value={entrySecret} onChange={(e) => setEntrySecret(e.target.value)} maxLength={1000}
                      className="w-full rounded-xl border border-border bg-background p-3 text-base mb-3"
                      placeholder="Door or lockbox code"
                    />
                    <p className="text-sm text-muted-foreground mb-3">If possible, use a temporary guest code that works only during this visit. Never share your main alarm code.</p>
                  </>
                )}
                <div className="flex flex-wrap gap-3">
                  <Button
                    variant="hero" disabled={busy || !entryMethod}
                    onClick={() => {
                      setEntryRemoved(false);
                      const arrange = entryMethod === "arrange";
                      const details = arrange && entrySecret.trim() ? entrySecret : "";
                      void post({ action: "save_entry", method: entryMethod, lockup_on: arrange ? lockupDate ?? undefined : undefined, note: entryNote, secret: details, secret_action: arrange ? (details ? "replace" : "keep") : undefined });
                    }}
                  >
                    {entryMethod !== "arrange" ? "Save entry choice" : entrySecret.trim() ? "Save entry details" : data.entry?.has_secret ? "Keep saved details" : "Add later"}
                  </Button>
                  {data.entry?.method && (
                    <Button
                      variant="outline" disabled={busy}
                      onClick={() => {
                        setEntryRemoved(false);
                        if (entrySecret.trim() && !window.confirm("Discard the entry details you just typed?")) return;
                        void post({ action: "delete_entry" });
                      }}
                    >
                      Remove entry arrangement
                    </Button>
                  )}
                  {!data.cleaning_started && <Button
                    variant="outline" disabled={busy}
                    onClick={() => {
                      setEntryRemoved(false);
                      if (entrySecret.trim() && !window.confirm("Discard the entry details you just typed?")) return;
                      void post({ action: "set_entry_choice", method: "decide_later" });
                    }}
                  >
                    I’ll decide later — please contact me
                  </Button>}
                </div>
                {data.entry?.has_secret && <p className="mt-3 text-sm text-foreground">Entry details are saved for this visit.</p>}
                <details className="mt-3 text-sm text-muted-foreground">
                  <summary className="cursor-pointer font-medium">Who can see entry details?</summary>
                  <p className="mt-2">Your code is encrypted. Only the cleaner assigned to handle entry can see it on the day of the visit, after access is confirmed. Access ends when the visit is finished or canceled.</p>
                  <p className="mt-2">If your cleaner changes, check your entry settings. Removing a code here won’t disable it on your lock.</p>
                </details>
                </div>
                {data.team_note_version && <details className="mt-3 border-t border-border">
                  <summary className="min-h-11 cursor-pointer pt-3 pb-2 font-semibold">Cleaning instructions for both cleaners</summary>
                  <label htmlFor="team-note" className="block text-sm font-medium">Room locations, pets or cleaning order</label>
                  <p id="team-note-help" className="mb-2 text-sm text-muted-foreground">Gatehouse and both assigned cleaners can read this. Use Home entry for access details and Photo preferences for photo restrictions.</p>
                  <textarea id="team-note" aria-describedby="team-note-help" className="mb-2 w-full rounded-xl border bg-background p-3 text-base" rows={3}
                    disabled={busy} maxLength={500} value={teamDraft?.text ?? data.team_note ?? ""}
                    placeholder="Bedroom 1 is upstairs on the left. Please clean it last."
                    onChange={e => {
                      setTeamDraft({ text: e.target.value, version: teamDraft?.version ?? data.team_note_version!, entry: teamDraft ? teamDraft.entry : data.entry_revision });
                      setTeamNotice("");
                    }} />
                  {teamChanged ? <div role="alert">
                    <p>Details changed. Your draft was not sent. Copy anything you need before loading the saved instructions.</p>
                    <Button variant="outline" disabled={busy} onClick={() => { setTeamDraft(null); setTeamNotice(""); }}>Load saved instructions</Button>
                  </div> : <Button variant="outline" disabled={busy || !teamDraft} onClick={async () => {
                    if (!teamDraft) return;
                    setTeamNotice("");
                    if (await post({ action: "save_team_note", team_note: teamDraft.text, team_note_version: teamDraft.version })) {
                      setTeamDraft(null);
                      setTeamNotice(teamDraft.text.trim() ? "Instructions saved for both cleaners." : "Shared instructions removed.");
                    }
                  }}>Save team instructions</Button>}
                  {teamNotice && <p role="status" className="mt-2 text-sm">{teamNotice}</p>}
                </details>}
                <details className="mt-3 border-t border-border">
                  <summary className="cursor-pointer pt-3 pb-2 font-medium">{entryNote.trim() ? "Your note for the cleaner" : "Add a note for your cleaner"}</summary>
                  <label htmlFor="v-entry-note" className="block text-sm font-medium mb-1.5">{data.team_note_version ? "Anything your entry contact should know?" : "Anything we should know about access, pets, or rooms to clean last?"}</label>
                  <p id="v-entry-note-help" className="text-sm text-muted-foreground mb-2">{data.cleaner?.lead_name ? "Only the cleaner assigned to handle entry sees this note on the team." : "Gatehouse and your cleaner can see this note."} Put codes in encrypted Entry details only.</p>
                  <textarea
                    id="v-entry-note" disabled={busy} value={entryNote} onChange={(e) => { setEntryNote(e.target.value); setNoteSaved(false); }} maxLength={500} rows={2}
                    aria-describedby="v-entry-note-help"
                    className="w-full rounded-xl border border-border bg-background p-3 text-base mb-2"
                    placeholder={data.team_note_version ? "Please use the front entrance." : "e.g. The dog will be in the yard. Please clean the office last."}
                  />
                  <Button variant="outline" disabled={busy} onClick={() => {
                    setNoteSaved(false);
                    void post({ action: "update_access", notes: entryNote }).then((ok) => setNoteSaved(ok));
                  }}>Save note</Button>
                  {noteSaved && <p className="mt-2 text-sm text-sage-foreground" role="status">Your note is saved for this visit.</p>}
                </details>
              </section>
            )}
            {entryNeeded && paymentNote}
            {data.state === "card_needed" && (
              <p className="text-lg text-foreground mb-6 text-center">
                We have your request. Nothing is booked or charged yet — the next step is saving
                your card ($0 today). {PENDING_VISIT_EMAIL}
              </p>
            )}
            {!scheduleLocked && data.state === "date_passed" && (!pendingChange || b.confirmed_date) && (
              <p className="text-lg text-foreground mb-6 text-center">
                {b.confirmed_date ? <>This visit date has passed. If your cleaner didn’t arrive or couldn’t get in, {data.email_only ? emailGatehouse : <a className="font-semibold underline" href="tel:+17705258599">call Gatehouse at (770) 525-8599</a>} before choosing a new date or cancelling.</> : <>
                  The date for this visit has already passed, so nothing is booked for that day and
                  no card is needed. Pick a new date below or review your cancellation options.
                  If you have any questions, email us and we&apos;ll reply within one business day.
                </>}
              </p>
            )}
            {data.state === "card_failed" && (
              <p className="text-lg text-foreground mb-6 text-center">
                The card couldn&apos;t be saved, so nothing is booked yet. You can try again — your
                request details are kept.
              </p>
            )}
            {!scheduleLocked && !pendingChange && data.state === "date_declined" && (
              <p className="text-lg text-foreground mb-6 text-center">
                The date you picked doesn&apos;t work on our side. Pick one of the alternatives, or
                suggest your own — your request and your saved card stay exactly as they are, and
                nothing is charged.
              </p>
            )}
            {data.state === "cancelled" && (
              <p className="text-lg text-foreground mb-6 text-center">
                {data.cancelled_scope === "stop"
                  ? "This visit is cancelled. Your request to stop repeat visits is recorded. Gatehouse will confirm changes to any other separately confirmed visits."
                  : data.cancelled_by_gatehouse
                    ? "Gatehouse cancelled this visit. You owe nothing for it."
                    : "This visit is cancelled. Any other confirmed visits are unchanged."}{" "}
                {data.has_card && "Your saved card stays on file for future bookings. Email us any time to have it removed."}
              </p>
            )}
            {data.state === "awaiting_confirmation" && !cardChoiceNeeded && (
              <div className="rounded-xl bg-sage/50 p-4 mb-3 text-left">
                <p className="text-foreground font-semibold mb-1">Next step is ours.</p>
                <p className="mb-2">{pendingVisitUpdate(data.confirm_by)}</p>
                <p className="text-sm text-muted-foreground">
                  Your card is saved — $0 charged today.
                </p>
                {data.scope_review_needed && (
                  <p className="text-sm text-muted-foreground mt-2">
                    We may check a couple of details with you before confirming. Your agreed
                    price won&apos;t change unless you agree to a change.
                  </p>
                )}
              </div>
            )}
            {data.report_preparing && !["issue_open", "report_sent", "cancelled", "waived", "paid", "refunded"].includes(data.state) && (
              <div ref={focusReport} id="report" className="scroll-mt-28 rounded-xl border border-border bg-card p-4 mb-6 text-left">
                <p className="text-foreground font-semibold mb-1">We received your cleaner’s report.</p>
                <p className="text-sm text-muted-foreground">
                  We’ll email you when it’s ready. Your 24-hour review period starts when we send your report. No action is needed now.
                </p>
              </div>
            )}
            {(data.state === "card_needed" || data.state === "card_failed") && (
              <div className="text-center mb-8">
                <Button variant="hero" size="lg" asChild>
                  <Link to={`/save-card?bt=${encodeURIComponent(bt)}&mode=change`}>Save card — $0 today</Link>
                </Button>
              </div>
            )}

            {(data.state === "report_sent" || data.state === "issue_open" || data.state === "approved" || data.state === "paid" || data.state === "payment_issue" || data.state === "payment_unknown" || data.state === "waived" || data.state === "refunded") && (
              <section ref={focusReport} id="report" className="scroll-mt-28">
                <ReportSection bt={bt} visitPreview={isPreview} emailOnly={data.email_only} refreshVersion={refreshVersion} cleanerName={data.cleaner?.name ?? null} cleanerPhoto={data.cleaner?.photo ?? null} visitDate={b.confirmed_date || b.requested_date} visitWindow={b.window} cardLabel={cardLabel} onChanged={() => void load(false)} />
              </section>
            )}


            {rows.length > 0 && !["confirmed", "report_sent", "issue_open", "approved", "paid", "payment_issue", "payment_unknown", "waived", "refunded"].includes(data.state) && (
              <div className="rounded-xl border border-border bg-card p-4 text-left mb-4">
                {bookingDetails}
              </div>
            )}


            {data.cleaner && data.state === "awaiting_confirmation" && (
              <div className="mb-4">
                {cleanerProfile}
              </div>
            )}

            {canReschedule && (
              <section id="choose-date" aria-label="Choose a new date" tabIndex={-1} ref={focusDateOptions} className="scroll-mt-28">
                {data.state === "date_declined" && availableAltDates.length > 0 && (
                  <div className="rounded-xl border border-border bg-card p-4 mb-6 text-left">
                    <h2 className="font-heading text-lg font-bold mb-3">Pick one of these dates instead</h2>
                    <div className="flex flex-wrap gap-2">
                      {availableAltDates.map((d) => (
                        <Button key={d} variant="hero" disabled={busy} onClick={() => void post({ action: "accept_alt_date", date: d })}>
                          {fmtDateUS(d)}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
                <details className="border-t border-border pb-1 text-left open:rounded-xl open:border open:bg-card open:px-4 open:mb-4" open={(!pendingChange && (data.state === "date_passed" || data.state === "date_declined")) || window.location.hash === "#choose-date"}>
                  <summary className="cursor-pointer font-semibold py-3">Need a different date?</summary>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <input
                      type="date"
                      value={proposed}
                      min={tomorrowET}
                      onChange={(e) => setProposed(e.target.value)}
                      className="w-full min-w-0 rounded-xl border border-border bg-background p-3 text-base sm:flex-1"
                      aria-label="Propose a new date"
                    />
                    <Button variant="outline" disabled={busy || !proposed} onClick={() => requestProposedDate()}>
                      Request this date
                    </Button>
                  </div>
                  <p className="text-base text-muted-foreground mt-2 mb-4">
                    {data.state === "date_passed"
                      ? "Your old date has already passed — pick any future date and we'll confirm it within one business day."
                      : "We confirm or offer the closest alternative within one business day. Your old date stays until the new one is confirmed."}
                  </p>
                </details>
              </section>
            )}

            {!data.cleaning_started && !data.report_preparing && (data.state === "confirmed" || data.state === "awaiting_confirmation") && (
              <details className="border-t border-border pb-1 text-left">
                <summary className="cursor-pointer py-3 font-semibold">Before your visit</summary>
                <ul className="mt-3 list-disc pl-5 space-y-1 text-sm text-foreground">
                  <li>Tidy surfaces so the visit goes to cleaning, not sorting.</li>
                  <li>Secure pets, or add a note in Home entry about where they&apos;ll be.</li>
                  <li>You&apos;re welcome to meet your cleaner on your first visit. If someone will be there to let them in, no entry codes are needed.</li>
                  <li>If anything about the arrival changes, we email you the same day.</li>
                </ul>
                <p className="text-sm text-muted-foreground mt-3">
                  {ENTRY_REMINDER} {data.email_only ? <>
                    {data.state === "awaiting_confirmation" && "Once booked, confirm access here or by email on your visit day before the team leaves. "}
                    If the team can’t get in, we’ll email you. The team may leave if you don’t reply within {ENTRY_WAIT} of that email.
                  </> : <>{(isPreview || !data.entry_available || data.state !== "confirmed") && CLIENT_CALL} {CLIENT_WAIT}</>}
                </p>
              </details>
            )}

            {manageable && (data.state !== "confirmed" || !data.entry_available) && (
              <details open={data.entry_choice?.method === "decide_later"} className="border-t border-border pb-1 text-left">
                <summary className="cursor-pointer py-3 font-semibold">Entry</summary>
                {data.state === "confirmed" ? (
                  <p className="text-sm text-foreground">You&apos;ll arrange entry here once your cleaner is assigned. You don&apos;t need to share any entry details before then.</p>
                ) : (
                  <p className="text-sm text-foreground">You will arrange entry here after your visit is confirmed and your cleaner is assigned. You don&apos;t need to share any entry details before then.</p>
                )}
                {data.entry_choice?.method === "decide_later" && (
                  <p className="mt-2 text-sm text-foreground">You chose to decide later — we will email you to help arrange entry before your visit.</p>
                )}
              </details>
            )}
            {manageable && (
              <details className="border-t border-border pb-1 text-left">
                <summary className="cursor-pointer font-semibold py-3">Photo preferences</summary>
                <fieldset disabled={busy} className="mb-2">
                  <legend className="font-semibold">Which rooms should we leave out of photos?</legend>
                  <p className="text-sm">We’ll still clean them. Confirm room numbers with your cleaner before the visit.</p>
                  {photoRooms.map(name => (
                    <label key={name} className="flex min-h-11 items-center gap-3">
                      <input type="checkbox" className="h-5 w-5" checked={zoneParts(zones).includes(name)}
                        onChange={event => changeZones((event.target.checked ? [...zoneParts(zones), name] : zoneParts(zones).filter(value => value !== name)).join(", "))} />
                      {name}
                    </label>
                  ))}
                  <button type="button" className="min-h-11 font-semibold underline" onClick={() => changeZones("No photos")}>Skip all photos</button>
                </fieldset>
                <label htmlFor="v-zones" className="block text-sm font-medium mb-1.5">Rooms you’d like us to skip in photos (separate with commas)</label>
                <input
                  id="v-zones"
                  value={zones}
                  disabled={busy}
                  onChange={(e) => changeZones(e.target.value)}
                  maxLength={200}
                  className="w-full rounded-xl border border-border bg-background p-3 text-sm mb-3"
                  placeholder="e.g. Bedroom 2"
                />
                {zones.trim() && <p role="status" className="mb-3 text-sm">
                  {unrecognizedZone(zones, photoRooms) || !photoRooms.length
                    ? "We can’t match every name. We’ll skip all photos for privacy. Clear the field and choose specific rooms to narrow this down."
                    : "No photos in: " + excluded.join(", ") + "."}
                </p>}
                {zones.length > 200 && <p role="alert">This list is too long. Shorten it or choose Skip all photos.</p>}
                <Button
                  variant="outline"
                  disabled={busy || zones.length > 200}
                  onClick={() => {
                    setAccessSaved(false);
                    void post({ action: "update_access", no_photo_zones: zones }).then((ok) => setAccessSaved(ok));
                  }}
                >
                  Save
                </Button>
                {accessSaved && <span className="ml-3 text-sm text-sage-foreground">Saved.</span>}
              </details>
            )}

            {canCancel && (
              <div className="mb-2 border-t border-border pt-1 text-left">
                {reviewedCancelFee === null ? (
                  <Button variant="link" className="px-1" disabled={busy} onClick={() => { setReviewedCancelFee(fee); setError(""); }}>
                    Cancel options…
                  </Button>
                ) : (
                  <div>
                    {reviewedCancelFee > 0 && data.state === "confirmed" && !data.report_preparing && (
                      <p className="mb-3">Cleaner can’t come? {data.email_only ? <>Please {emailGatehouse}</> : <a className="font-semibold underline" href="tel:+17705258599">Call Gatehouse at (770) 525-8599</a>} so we can reschedule or cancel at no charge.</p>
                    )}
                    <div className="space-y-2 mb-3 text-sm">
                      <label className="flex gap-2 items-start">
                        <input type="radio" name="scope" checked={cancelScope === "once"} onChange={() => setCancelScope("once")} className="mt-1" />
                        <span><strong>Cancel this visit only.</strong> Any other confirmed visits stay unchanged.</span>
                      </label>
                      <label className="flex gap-2 items-start">
                        <input type="radio" name="scope" checked={cancelScope === "stop"} onChange={() => setCancelScope("stop")} className="mt-1" />
                        <span><strong>Cancel this visit and request no more repeat visits.</strong></span>
                      </label>
                    </div>
                    <p className="text-sm mb-3">
                      {reviewedCancelFee > 0 ? (
                        <>A <strong>{fmtPrice(reviewedCancelFee / 100)} cancellation fee</strong> applies to this confirmed visit.</>
                      ) : (
                        <>You can cancel this visit for <strong>free</strong>.</>
                      )}
                    </p>
                    <div className="flex flex-col sm:flex-row gap-3">
                      <Button variant="hero" disabled={busy} onClick={() => void post({ action: "cancel", scope: cancelScope, expected_fee_cents: reviewedCancelFee })}>
                        {busy ? "Working…" : reviewedCancelFee > 0 ? `Yes, cancel — ${fmtPrice(reviewedCancelFee / 100)} fee applies` : "Yes, cancel — no fee"}
                      </Button>
                      <Button variant="outline" disabled={busy} onClick={() => setReviewedCancelFee(null)}>
                        Keep my visit
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {canReschedule && !data.report_preparing && (
              <section ref={focusReport} id="report" className="scroll-mt-28 border-t border-border py-3 text-left">
                <h2 className="font-semibold">Cleaning report</h2>
                <p className="text-base text-muted-foreground">Your photos and checklist will appear here after your cleaning.</p>
              </section>
            )}
            {error && <p className="text-sm text-destructive mb-4 text-center" role="alert">{error}</p>}
            {data.state !== "cancelled" && (
              <details className="mt-3 border-t border-border text-left">
                <summary className="py-3 cursor-pointer font-medium">Visit progress</summary>
              <JourneySteps
                current={
                  ["paid", "waived", "refunded"].includes(data.state) ? STEPS_DONE
                  : data.report_preparing ? 3
                  : data.cleaning_started ? 2
                  : ["card_needed", "card_failed", "awaiting_confirmation", "date_passed", "date_declined"].includes(data.state) ? 0
                  : data.state === "confirmed" ? 1
                  : 4
                }
              />
              </details>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default Visit;
