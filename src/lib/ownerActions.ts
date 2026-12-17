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

export type AttentionVisit = {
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
  cleaner_concern_open?: boolean;
  entry_agreed?: boolean;
  visit_date?: string | null;
  report_bounced?: boolean;
  proposed_pending?: boolean;
};

export type AttentionItem = { label: string; focus: FocusBlock };

export const isClosedVisit = (v: Pick<AttentionVisit, "status">): boolean =>
  ["cancelled", "paid", "refunded"].includes(v.status);

export const pendingSameCleaner = (v: AttentionVisit): boolean =>
  Boolean(v.same_cleaner_requested_at && !v.same_cleaner_reviewed_at);

const needsEntry = (v: AttentionVisit): boolean => {
  if (!v.visit_confirmed || isClosedVisit(v) || v.entry_agreed || !v.visit_date) return false;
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

// One action line for a list row and the detail card summary.
// Confirmation proof is the visit_confirmed event, never the row status:
// after a report is published the row moves to report_sent, and deriving
// "Confirm the date" from the status would contradict the client page.
export const nextActionFor = (v: AttentionVisit, paymentFailed: boolean): string => {
  if (isClosedVisit(v)) {
    // An open complaint takes priority over a repeat request.
    if (v.issue_open) return "Resolve the customer issue";
    return pendingSameCleaner(v) ? "Check cleaner availability and reply to the customer" : "No action needed";
  }
  if (v.cleaner_concern_open) return "Respond to the cleaner";
  if (v.issue_open) return "Resolve the customer issue";
  if (v.proposed_pending) return "Review the customer’s date request";
  if (isPastUnfinishedVisit(v) && (!v.report_status || ["none", "draft", "returned"].includes(v.report_status))) return "Review the past visit date";
  if (!v.visit_confirmed) {
    if (v.report_status === "sent" || v.report_status === "submitted") return "Review the visit record";
    if (v.status === "requested" && !v.request_approved) return "Accept request for scheduling";
    if (!v.cleaner_name) return "Assign a cleaner";
    return "Confirm the date";
  }
  if (v.report_status === "submitted") return "Review the report";
  if (paymentFailed) return v.payment_requires_action ? "Ask the customer to confirm their card" : "Retry the payment";
  if (v.issue_open) return "Resolve the customer issue";
  // A bounced report never reached the client: "waiting for review"
  // would be a lie — the next step is a re-send, not patience.
  if (v.report_bounced) return "Resend the report";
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
  if (v.cleaner_concern_open) items.push({ label: "Open the cleaner’s concern", focus: "report" });
  if (v.issue_open) items.push({ label: "Open to resolve the issue", focus: "report" });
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
