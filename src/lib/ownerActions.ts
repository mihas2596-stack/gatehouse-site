import { atlantaArrivalMs, todayInNewYork } from "../../api/_visit_date";
import { parseArrivalWindow } from "./arrivalWindow";

// Owner task rules — the single source of truth for "what's next".
// The Needs-attention queue, the list rows, and the detail card all
// derive from these functions, so a visit can never show "No action
// needed" in one place and "Confirm the date" in another.
//
// Server transition guards (api/booking-action.ts) reject approve,
// assign, and confirm for cancelled/paid visits with 409 — these
// functions are the display side of the same rule, never a replacement
// for the server check.

export type FocusBlock = "summary" | "cleaner" | "schedule" | "report" | "payment";

export type CleanerDispatch = {
  version: string;
  answer: "accepted" | "declined" | null;
  access: "confirmed" | "unreachable" | "cancel_requested" | null;
  late: boolean;
  today: boolean;
};

export type AttentionVisit = {
  dispatch?: CleanerDispatch | null;
  status: string;
  same_cleaner_requested_at?: string | null;
  same_cleaner_reviewed_at?: string | null;
  visit_confirmed?: boolean;
  request_approved?: boolean;
  cleaner_name?: string | null;
  cleaner_link_issued?: boolean;
  cleaner_link_active?: boolean;
  cleaner_link_reusable?: boolean;
  cleaner_link_opened_at?: string | null;
  report_status?: string;
  payment_failed?: boolean;
  payment_requires_action?: boolean;
  issue_open?: boolean;
  issue_reason?: string | null;
  issue_ever?: boolean;
  charge_waived?: boolean;
  can_charge?: boolean;
  sms_notices?: readonly unknown[];
  owner_notification?: string | null;
  confirmation_email?: string | null;
  cleaner_concern_open?: boolean;
  team_attention?: boolean;
  entry_agreed?: boolean;
  visit_date?: string | null;
  window?: string | null;
  checklist?: { free_cancellation?: boolean; started_at?: string } | null;
  report_bounced?: boolean;
  proposed_pending?: boolean;
};

export type AttentionItem = { label: string; focus: FocusBlock };

export const isClosedVisit = (v: Pick<AttentionVisit, "status">): boolean =>
  ["cancelled", "paid", "refunded"].includes(v.status);

export const pendingSameCleaner = (v: AttentionVisit): boolean =>
  Boolean(v.same_cleaner_requested_at && !v.same_cleaner_reviewed_at);

const needsEntry = (v: AttentionVisit): boolean => {
  if (!v.visit_confirmed || isClosedVisit(v) || v.entry_agreed || v.dispatch?.access === "confirmed" || v.checklist?.started_at || !v.visit_date) return false;
  if (v.report_status === "submitted" || v.report_status === "sent") return false;
  const days = (Date.parse(`${v.visit_date}T12:00:00Z`) - Date.now()) / (24 * 3600 * 1000);
  return days >= -1 && days <= 2;
};

// Compare calendar dates in the service area's timezone. A past request
// needs a review, not a misleading instruction to dispatch immediately.
export const isPastUnfinishedVisit = (v: AttentionVisit, now = new Date(Date.now())): boolean => {
  if (!v.visit_date || isClosedVisit(v)) return false;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return v.visit_date.slice(0, 10) < today;
};

// Plain-words visit status for badges and headers — the owner should
// never have to translate internal row statuses.
export const visitLabel = (s: string): string => {
  switch (s) {
    case "requested": return "Requested";
    case "confirmed": return "Confirmed";
    case "report_sent": return "Report sent";
    case "report_submitted": return "Report ready for review";
    case "approved": return "Approved";
    case "paid": return "Paid";
    // Fix round 2: a refunded visit is its own status — the payment
    // was returned, so it must not read as Paid (or as an upcoming
    // visit) anywhere in the panel.
    case "refunded": return "Refunded";
    case "cancelled": return "Cancelled";
    case "issue_open": return "Issue open";
    default: return s || "—";
  }
};

// C7: the visit badge must reflect the report, not just the row
// status — a "confirmed" row with a sent report is a visit whose
// report is already with the client. Terminal rows keep their own
// label: a paid visit is Paid, not "Report sent".
export const visitBadgeLabel = (status: string, reportStatus?: string): string => {
  if (reportStatus === "sent" && !isClosedVisit({ status })) return "Report sent";
  return visitLabel(status);
};

export const reportLabel = (s: string): string => {
  switch (s) {
    case "none": return "Waiting for cleaner’s report";
    case "draft": return "Cleaner is working on the report";
    case "returned": return "Report returned to cleaner";
    case "submitted": return "Report ready for review";
    case "sent": return "Report sent to the client";
    default: return s || "—";
  }
};

// Plain-words Stripe-side state (the /api/booking-action "status" action
// returns machine values like awaiting_card) for the detail card.
export const stripeLabel = (s: string): string => {
  switch (s) {
    case "requested": return "Requested";
    case "awaiting_card": return "Waiting for card";
    case "card_ready": return "Card ready";
    case "approved": return "Report approved · Awaiting payment";
    case "payment_failed": return "Payment failed";
    case "payment_requires_action": return "Customer verification needed";
    case "payment_unknown": return "Payment unconfirmed · Check Stripe";
    case "refunded": return "Refunded";
    case "report_sent": return "Report sent";
    case "issue_open": return "Issue open";
    case "payment_pending": return "Payment pending";
    case "paid": return "Paid";
    case "cancelled": return "Cancelled";
    default:
      if (!s) return "—";
      return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
};

// Copying is not delivery. Only an opening of the current link clears
// the reminder. An opening alone does not establish job acceptance.
export const checkCleanerLink = (v: AttentionVisit): boolean => Boolean(
  v.status === "confirmed" && v.visit_confirmed && v.cleaner_name &&
  (!v.report_status || v.report_status === "none") && !isPastUnfinishedVisit(v) &&
  v.cleaner_link_issued && v.cleaner_link_active && v.cleaner_link_reusable && !v.cleaner_link_opened_at
);

// A missing check-in is a reason to ask, not evidence of a no-show.
// Older visits have no Start button. A draft there already indicates activity.
export function needsArrivalCheck(v: AttentionVisit, now = Date.now()): boolean {
  if (!v.visit_confirmed || v.status !== "confirmed" || !v.cleaner_name || !v.visit_date ||
      !v.window || v.checklist?.started_at || !["", "none", "draft"].includes(v.report_status || "")) return false;
  if (!v.checklist?.free_cancellation && v.report_status === "draft") return false;
  const date = v.visit_date.slice(0, 10);
  if (date !== todayInNewYork(now)) return false;
  const range = parseArrivalWindow(v.window);
  if (!range) return false;
  const [hour, minute] = range.end.split(":").map(Number);
  return now >= atlantaArrivalMs(date, hour * 60 + minute);
}

// Keep the first actionable exception the same in the queue and the visit.
export type QueueAction = { order: number; label: string; reason: string; focus: FocusBlock };
export function activeDispatch(v: AttentionVisit) {
  if (!v.dispatch || isClosedVisit(v) || v.checklist?.started_at || !["", "none", "draft"].includes(v.report_status ?? "")) return null;
  return v.dispatch;
}

function dispatchAlert(v: AttentionVisit): (QueueAction & { next: string }) | null {
  const d = activeDispatch(v);
  if (!d) return null;
  if (d.access === "cancel_requested") return {
    order: 1, label: "Review cancellation", focus: "summary",
    reason: "The cleaner reported a cancellation request. The visit is still scheduled.",
    next: "Verify the cancellation with the client. Tell the cleaner to stay home.",
  };
  if (d.answer === "declined") return {
    order: 1, label: "Find a replacement", focus: "cleaner",
    reason: "The cleaner declined. No replacement has been assigned.",
    next: "Check with another cleaner before changing the assignment.",
  };
  if (d.access === "unreachable") return {
    order: 1, label: "Check entry", focus: "summary",
    reason: "The cleaner couldn’t reach the client to confirm entry.",
    next: "Contact the client. The cleaner should stay home until entry is confirmed.",
  };
  if (d.late) return {
    order: 1, label: "Check arrival time", focus: "summary",
    reason: "The cleaner is running late. The arrival window hasn’t changed.",
    next: "Ask the cleaner for an arrival time and update the client.",
  };
  return null;
}

// Arrival windows are only a partial view of availability. Never infer
// that a cleaner is free from a paged list or an unrecognized window.
type Scheduled = Pick<AttentionVisit, "visit_date" | "window" | "status" | "visit_confirmed" | "dispatch"> & {
  id: string; cleaner_id?: string | null; is_test?: boolean;
};
export function cleanerOverlap(visits: readonly Scheduled[], current: Scheduled, cleanerId: string,
  date = current.visit_date, window = current.window): boolean {
  const range = parseArrivalWindow(window);
  if (!cleanerId || !date || !range) return false;
  return visits.some(other => {
    if (other.id === current.id || other.cleaner_id !== cleanerId || Boolean(other.is_test) !== Boolean(current.is_test)
      || other.visit_date !== date || isClosedVisit(other) || other.dispatch?.answer === "declined"
      || !(other.visit_confirmed || other.status === "confirmed" || other.dispatch?.answer === "accepted")) return false;
    const booked = parseArrivalWindow(other.window);
    return !!booked && booked.start < range.end && range.start < booked.end;
  });
}

export const ownerAlert = (v: AttentionVisit, paymentFailed = v.payment_failed): (QueueAction & { next: string }) | null => {
  if (v.issue_open) return {
    order: 0, label: "Review customer issue", reason: v.issue_reason || "A customer reported a problem.",
    focus: "summary", next: "Resolve the customer issue",
  };
  const dispatch = dispatchAlert(v);
  if (dispatch) return dispatch;
  if (!v.cleaner_concern_open && needsArrivalCheck(v)) return {
    order: 1, label: "Check arrival", focus: "summary",
    reason: v.checklist?.free_cancellation
      ? "The arrival window has ended. The cleaner hasn’t marked the visit as started."
      : "The arrival window has ended. This older visit has no start check-in.",
    next: "Contact the cleaner to confirm arrival",
  };
  if (pendingSameCleaner(v)) return {
    order: 5, label: "Check cleaner availability", reason: "The customer requested the same cleaner for another visit.",
    focus: "summary", next: "Check cleaner availability and reply to the customer",
  };
  if (v.sms_notices?.length) return {
    order: 2, label: "Review customer texts", reason: "A customer text needs follow-up.",
    focus: "summary", next: "Review customer texts",
  };
  if (isClosedVisit(v)) return null;
  if (v.report_bounced) return {
    order: 1, label: "Check report delivery", reason: "The customer’s report email did not arrive.",
    focus: "report", next: "Resend the report",
  };
  if (v.status === "requested" && v.owner_notification === "failed") return {
    order: 1, label: "Check request email", reason: "The owner notification could not be sent.",
    focus: "summary", next: "Check your request notification email",
  };
  if (v.visit_confirmed && v.confirmation_email === "failed") return {
    order: 1, label: "Check confirmation email", reason: "The visit was confirmed, but the email could not be sent.",
    focus: "schedule", next: "Check the customer’s email and resend the confirmation",
  };
  if (v.cleaner_concern_open) return {
    order: 2, label: "Review cleaner concern", reason: "Your cleaner needs an answer before finishing.",
    focus: "report", next: "Respond to the cleaner",
  };
  if (v.team_attention) return {
    order: 2, label: "Check team reports", focus: "cleaner",
    reason: "Check entry, incomplete work or missing photos.", next: "Check each cleaner’s report",
  };
  if (paymentFailed && !v.charge_waived) return {
    order: 2, label: "Review payment", focus: "payment",
    reason: v.payment_requires_action ? "The customer needs to confirm their card on the report page." : "A payment attempt failed.",
    next: v.payment_requires_action ? "Ask the customer to confirm their card" : "Ask the customer to check their card and retry from the report",
  };
  return null;
};

// One action line for a list row and the detail card summary.
// Confirmation proof is the visit_confirmed event, never the row status:
// after a report is published the row moves to report_sent, and deriving
// "Confirm the date" from the status would contradict the client page.
export const nextActionFor = (v: AttentionVisit, paymentFailed: boolean): string => {
  const alert = ownerAlert(v, paymentFailed);
  if (alert) return alert.next;
  if (isClosedVisit(v)) return "No action needed";
  if (v.proposed_pending) return "Review the customer’s date request";
  if (isPastUnfinishedVisit(v) && (!v.report_status || ["none", "draft", "returned"].includes(v.report_status))) return "Review the past visit date";
  if (!v.visit_confirmed) {
    if (v.report_status === "sent" || v.report_status === "submitted") return "Review the visit record";
    if (v.status === "requested" && !v.request_approved) return "Accept request for scheduling";
    if (!v.cleaner_name) return "Assign a cleaner";
    return "Confirm the date";
  }
  if (v.report_status === "submitted") return "Review the report";
  if (v.charge_waived) return "No payment due";
  if (v.report_status === "sent" && v.issue_ever && !v.can_charge && v.status !== "approved") return "Waiting for the customer to approve payment";
  if (needsEntry(v)) return "Arrange entry with the client";
  if (checkCleanerLink(v)) return "Send the cleaner link if you haven’t already";
  if (v.report_status === "sent") return "Waiting for the customer’s review";
  if (v.report_status === "none" || v.report_status === "draft" || v.report_status === "returned") return "Waiting for the cleaner’s report";
  return "No action needed";
};

// Needs-attention items: one button per open task, each opening the
// visit at the block that needs it. Buttons only OPEN the visit — they
// do not perform the action, so labels must say so.
export const attentionItems = (v: AttentionVisit): AttentionItem[] => {
  // Closed visits can still have a customer complaint or an unresolved request.
  if (isClosedVisit(v)) {
    if (v.issue_open) return [{ label: "Open to resolve the issue", focus: "report" }];
    return pendingSameCleaner(v) ? [{ label: "Check cleaner availability", focus: "summary" }] : [];
  }
  const items: AttentionItem[] = [];
  if (v.team_attention) items.push({ label: "Check team reports", focus: "cleaner" });
  if (v.cleaner_concern_open) items.push({ label: "Open the cleaner’s concern", focus: "report" });
  if (v.issue_open) items.push({ label: "Open to resolve the issue", focus: "report" });
  const dispatch = dispatchAlert(v);
  if (dispatch) items.push({ label: dispatch.label, focus: dispatch.focus });
  else if (needsArrivalCheck(v)) items.push({ label: "Check arrival", focus: "summary" });
  if (v.proposed_pending) items.push({ label: "Open the customer’s date request", focus: "schedule" });
  if (isPastUnfinishedVisit(v) && (!v.report_status || ["none", "draft", "returned"].includes(v.report_status))) {
    items.push({ label: "Open to review the past visit date", focus: "schedule" });
    return items;
  }
  // A submitted (or sent) report without a confirmation event is an
  // inconsistent record: work happened without an agreed visit. It
  // needs an explicit review-and-repair confirmation, not a routine
  // date confirmation.
  const needsReview = !v.visit_confirmed && (v.report_status === "submitted" || v.report_status === "sent");
  if (v.status === "requested" && !v.request_approved) items.push({ label: "Open to accept request for scheduling", focus: "summary" });
  if (!v.cleaner_name) items.push({ label: "Open to assign a cleaner", focus: "schedule" });
  else if (needsReview) items.push({ label: "Open: needs review", focus: "schedule" });
  else if (!v.visit_confirmed) items.push({ label: "Open to confirm the date", focus: "schedule" });
  if (v.report_status === "submitted") items.push({ label: "Open to review the report", focus: "report" });
  if (v.report_bounced) items.push({ label: "Open: report delivery failed", focus: "report" });
  if (v.payment_failed) items.push({ label: "Open: payment failed", focus: "payment" });
  // Entry signal: a confirmed visit within 2 days whose entry method is
  // not agreed yet — the owner sees it here, and the cron sends the
  // client one reminder (deduped by journal event).
  if (needsEntry(v)) items.push({ label: "Open: entry not agreed", focus: "summary" });
  return items;
};
