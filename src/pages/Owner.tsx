import { arrivalLabel } from "@/lib/arrivalPreference";
import { OwnerPromoCode } from "@/components/OwnerPromoCode";
import { OwnerQuoteInvite, OwnerEmailAccess } from "@/components/OwnerQuoteInvite";
import { partnerRoomNames } from "@/lib/teamRooms";
import { priorityNames } from "../../api/_visit_priority";
import { ENTRY_CALL_LEAD, ENTRY_WAIT } from "@/config/entry";
import type { QuoNotice } from "../../api/_quo_owner";
import { OwnerPasskey } from "@/components/OwnerPasskey";
import { confirmedWindowValue, parseArrivalWindow } from "@/lib/arrivalWindow";
import VisitGuide from "@/components/VisitGuide";
import { allRoomsSkipped, teamReviewRooms, teamApprovalOnly, roomNeeds, cleaningStarted, reportSubmitted, roomPhotosBlocked, roomResults, type Checklist } from "../../api/_room_report";
import { formatArrivalWindow } from "@/lib/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import { Helmet } from "react-helmet-async";
import { CalendarDays, Copy, Ellipsis, Loader2, MapPin, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { convertToJpeg } from "@/lib/imageConvert";
import { cleanerEmailDraft, cleanerJobMessage } from "@/lib/cleanerMessage";
import ClientContact from "@/components/ClientContact";
import { ZoomablePhoto } from "@/components/ReportContent";
import {
  activeDispatch,
  attentionItems,
  cleanerOverlap,
  type CleanerDispatch,
  pendingSameCleaner,
  checkCleanerLink,
  nextActionFor,
  ownerAlert,
  type QueueAction,
  isClosedVisit,
  isPastUnfinishedVisit,
  reportLabel,
  stripeLabel,
  visitBadgeLabel,
  visitLabel,
  type FocusBlock,
} from "@/lib/ownerActions";

type CleanerProfile = {
  phone?: string | null;
  photo?: string | null;
  lead_name?: string;
  partner?: { id: string; name: string } | null;
};

type Visit = {
  updated_at?: string;
  dispatch?: CleanerDispatch | null;
  id: string;
  booking_id: string;
  client_name: string | null;
  client_email: string | null;
  client_phone?: string | null;
  service: string | null;
  visit_date: string | null;
  window: string | null;
  address: string | null;
  access_notes: string | null;
  no_photo_zones?: string | null;
  amount_cents: number | null;
  status: string;
  report_status: string;
  cleaner_name: string | null;
  cleaner_id?: string | null;
  cleaner_profile?: CleanerProfile | null;
  request_approved?: boolean;
  report_email?: string | null;
  sms_notices?: QuoNotice[];
  sms_latest?: QuoNotice | null;
  sms_status_unavailable?: boolean;
  sms_opt_out_available?: boolean;
  cleaner_link_issued?: boolean;
  cleaner_link_active?: boolean;
  cleaner_link_expires?: string | null;
  cleaner_link_opened_at?: string | null;
  cleaner_link_reusable?: boolean;
  issue_open: boolean;
  issue_ever: boolean;
  charge_waived?: boolean;
  // TASK 1 (fix6): open-issue detail for the "Open issues" block,
  // batched by the list endpoint — see api/owner.ts.
  issue_opened_at?: string | null;
  issue_reason?: string | null;
  issue_room?: string | null;
  issue_decision?: { decision: string; resolution: string; decided_at: string } | null;
  report_bounced: boolean;
  report_sent_at?: string | null;
  // Extension bug #1: the auto-charge deadline, computed server-side
  // by /api/owner (max of visit-date start NY and report_sent_at +
  // 24h) — the same value /api/report returns to the client, so the
  // owner and the client see one deadline.
  auto_charge_deadline?: string | null;
  payment_failed?: boolean;
  payment_requires_action?: boolean;
  // Booking card history (saved minus removals); detail checks live Stripe.
  card_confirmed?: boolean;
  can_charge?: boolean;
  visit_confirmed?: boolean;
  cancel_fee_cents?: number;
  entry_agreed?: boolean;
  entry_ready?: boolean; entry_authorized?: boolean; entry_status_stale?: boolean;
  entry_confirmed_by?: string | null; entry_changed_after_start?: boolean;
  lockup_on?: string | null;
  reclean_date?: string | null;
  reclean_cleaner_name?: string | null;
  reclean_status?: string | null;
  entry_method?: string | null;
  entry_detail?: string | null;
  entry_notes?: string | null;
  entry_choice?: { method: string | null; detail: string | null; notes: string | null } | null;
  entry?: { method: string | null; note: string; has_secret: boolean; assigned_cleaner_id?: string | null; expires_at?: string | null; reminder_sent?: boolean } | null;
  proposed_date?: string;
  proposed_pending?: boolean;
  confirmation_email?: string | null;
  // Extension bug #4: the owner-notification status for a new request
  // ("sent" / "failed" / null) — the owner API derives it from the
  // owner_notification / owner_notification_failed journal events.
  owner_notification?: string | null;
  paid_at: string | null;
  same_cleaner_requested_at?: string | null;
  same_cleaner_reviewed_at?: string | null;
  is_test: boolean;
  checklist: Checklist;
  cleaner_concern_open?: boolean;
  photo_count?: number;
  // Cabinets audit (fix 2): the client's own complaint attachments,
  // counted separately from the report photos (list endpoint).
  issue_photo_count?: number;
};

const topQueueAction = (v: Visit): QueueAction | null => {
  const alert = ownerAlert(v);
  if (alert || isClosedVisit(v)) return alert;
  if (v.proposed_pending && !reportSubmitted(v)) return { order: 2, label: "Review date request", reason: v.visit_confirmed ? "The customer asked to change the date. The current date is still confirmed." : "The customer proposed a date. Review it before confirming.", focus: "schedule" };
  if (isPastUnfinishedVisit(v) && ["none", "draft", "returned", ""].includes(v.report_status || "")) return { order: 3, label: "Review visit date", reason: "The visit date has passed.", focus: "schedule" };
  if (!v.visit_confirmed && (v.report_status === "submitted" || v.report_status === "sent")) return { order: 3, label: "Review visit record", reason: "This report has no recorded visit confirmation.", focus: "schedule" };
  if (v.report_status === "submitted") return { order: 3, label: "Review cleaning report", reason: "The cleaner submitted a report.", focus: "report" };
  if (!v.visit_confirmed && !v.amount_cents && v.status === "requested") return { order: 4, label: "Review requested quote", reason: "No price is on file for this request.", focus: "summary" };
  if (!v.visit_confirmed && v.card_confirmed) {
    return !v.request_approved
      ? { order: 4, label: "Review card-ready request", reason: "Review the request and its scope before scheduling.", focus: "summary" }
      : !v.cleaner_name
        ? { order: 5, label: "Open cleaner assignment", reason: "The request was accepted and still needs a cleaner.", focus: "schedule" }
        : { order: 5, label: "Review schedule", reason: "A cleaner is assigned, but the date is not confirmed.", focus: "schedule" };
  }
  if (attentionItems(v).some((item) => item.label === "Open: entry not agreed")) {
    return { order: 3, label: "Review entry instructions", reason: "The visit is coming up and entry is not settled.", focus: "summary" };
  }
  if (checkCleanerLink(v)) return { order: 5, label: "Check cleaner link", reason: "Link not opened yet. Send it privately if you haven’t already.", focus: "cleaner" };
  return null;
};

// Check the roster IDs the owner actually saw. A stale tab must not
// copy a replacement cleaner’s private link under the previous name.
const leadOnly = (v: Visit) => (v.report_status === "returned" && !v.checklist?.team_correction) || ["scheduled", "submitted", "completed"].includes(v.reclean_status ?? "");
const expectedTeam = (v: Visit) => ({
  expected_cleaner_id: v.cleaner_id ?? "",
  expected_partner_id: v.cleaner_profile?.partner?.id ?? "",
});

type RosterCleaner = { id: string; name: string; phone: string | null; photo_url: string | null; active: boolean };

function CleanerPicker({ roster, lead, partner, onLead, onPartner, changing = false, allowPair = true, declinedId, emailOnly, rooms }: {
  roster: RosterCleaner[];
  lead: string;
  partner: string;
  onLead: (id: string) => void;
  onPartner: (id: string) => void;
  changing?: boolean;
  allowPair?: boolean;
  declinedId?: string | null;
  emailOnly?: boolean;
  rooms: Checklist["rooms"];
}) {
  const active = roster.filter(r => r.active && r.id !== declinedId);
  const candidates = active.filter(r => r.id !== lead);
  const prefix = changing ? "change" : "assign";
  const option = (r: RosterCleaner) => <option key={r.id} value={r.id}>{r.name}{r.phone ? ` · ${r.phone}` : ""}</option>;
  const fields = "min-h-11 w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-base";
  return (
    <>
      <label className="block text-sm font-medium mb-1" htmlFor={prefix + "-cleaner"}>{changing ? "Replacement cleaner" : "Cleaner"}</label>
      <select id={prefix + "-cleaner"} className={fields} value={lead} onChange={e => {
        const id = e.target.value;
        if (!id || id === partner) onPartner("");
        onLead(id);
      }}>
        <option value="">Choose a cleaner…</option>
        {lead && !active.some(c => c.id === lead) && <option disabled value={lead}>Select an available cleaner</option>}
        {active.map(option)}
      </select>
      {allowPair && lead && (partner || candidates.length > 0) && (
        <>
          <label className="block mt-3 mb-1 text-sm font-medium" htmlFor={prefix + "-partner"}>Second cleaner (optional)</label>
          <select id={prefix + "-partner"} className={fields} value={partner} onChange={e => onPartner(e.target.value)}>
            <option value="">One cleaner only</option>
            {partner && !candidates.some(c => c.id === partner) && <option disabled value={partner}>Choose another second cleaner</option>}
            {candidates.map(option)}
          </select>
          {partner && <div className="mt-2 text-sm">
            <p><strong>{active.find(r => r.id === lead)?.name || "The first cleaner"}</strong> handles entry and lock-up. {emailOnly && "You confirm entry by email only if the client replies directly. "}Either cleaner can start once inside. Each submits a separate report.</p>
            {candidates.some(r => r.id === partner) && active.some(r => r.id === lead) &&
              <button type="button" className="min-h-11 underline" onClick={() => { onLead(partner); onPartner(lead); }}>
                Swap entry duty and room assignments
              </button>}
          </div>}
          {partner && rooms.length > 0 && <RoomSplit preview rooms={rooms}
            lead={active.find(r => r.id === lead)?.name ?? "Entry contact"}
            partner={candidates.find(r => r.id === partner)?.name ?? "Second cleaner"} />}
        </>
      )}
    </>
  );
}

function RoomSplit({ rooms, lead, partner, preview = false }: { preview?: boolean; rooms: Checklist["rooms"]; lead: string; partner: string }) {
  const second = partnerRoomNames(rooms);
  return (
    <details className="text-sm">
      <summary className="min-h-11 py-3 font-medium cursor-pointer">{preview ? "Preview room assignments" : "Room assignments"}</summary>
      {[lead, partner].map((name, i) => (
        <p key={i} className="mb-2 break-words">
          <strong>{name} · </strong>{rooms.filter(r => second.has(r.name) === (i === 1)).map(r => r.name).join(", ")}
        </p>
      ))}
    </details>
  );
}


type Photo = { id: string; room: string; kind: string; note: string | null; url: string | null; thumb_url?: string | null };
function TeamReports({ visit, photos, lead, partner }: { visit: Visit; photos: Photo[]; lead: string; partner: string }) {
  const work = visit.checklist;
  if (!work?.rooms?.length) return null;
  const names = work.rooms.map(r => r.name);
  const second = partnerRoomNames(work.rooms);
  const active = ["draft", "none", "returned", "submitted"].includes(visit.report_status);
  return <section aria-label="Individual reports" className="my-3 space-y-2">
    {([["lead", lead], ["partner", partner]] as const).map(([role, name]) => {
      const rooms = work.rooms.filter(r => second.has(r.name) === (role === "partner"));
      const own = photos.filter(p => p.kind === "after" && rooms.some(r => r.name === p.room));
      const submitted = !!(role === "lead" ? work.lead_done : work.partner_done) ||
        ["submitted", "sent"].includes(visit.report_status);
      const missing = rooms.filter(r => r.result && roomNeeds(r, own, visit.no_photo_zones, names));
      const needsReview = active && (visit.entry_changed_after_start || work.team_access_review ||
        visit.dispatch?.access === "unreachable" || visit.dispatch?.access === "cancel_requested" ||
        missing.length > 0 || rooms.some(r => r.result && (r.result !== "complete" ||
          r.items.some(it => !it.done) || work.team_photo_review?.includes(r.name))) ||
        work.concerns?.some(c => !c.decision && rooms.some(r => r.name === c.room)));
      const started = work.team_started_by === role || !!work.team_revisions?.[role] || own.length || rooms.some(r => r.result || r.items.some(it => it.done));
      const state = needsReview ? "Needs attention" : submitted ? "Report submitted" : started ? "In progress" : "Not started";
      const note = role === "lead" ? work.problem_note : work.partner_note;
      return <details key={role} className="rounded-xl border p-3 break-words">
        <summary className="min-h-11 cursor-pointer">
          <strong>{name}</strong> · <span className={needsReview ? "font-semibold text-amber-900" : "font-medium"}>{state}</span>
          <span className="block text-sm">{needsReview && submitted && "Report submitted · "}{rooms.filter(r => r.result === "complete").length} of {rooms.length} rooms complete · {own.length} after photos</span>
        </summary>
        {note && <p className="mt-2">{note}</p>}
        {rooms.map(room => <div key={room.name} className="mt-3 border-t pt-2">
          <p className="font-semibold">{room.name} · {room.result ? roomResults[room.result] : "Not marked"}</p>
          {room.skip_reason && <p>{room.skip_reason}</p>}
          {active && missing.includes(room) && <p className="font-medium text-amber-900">{roomNeeds(room, own, visit.no_photo_zones, names)}</p>}
          {roomPhotosBlocked(work, visit.no_photo_zones, room.name) && <p>{work.team_photo_review?.includes(room.name) ? "Confirm the client’s photo request." : "No photos requested."}</p>}
          {([true, false] as const).map(done => {
            const items = room.items.filter(item => item.done === done);
            return items.length ? <p key={String(done)} className="text-sm mt-1"><strong>{done ? "Done" : "Not done"} · </strong>{items.map(it => it.label).join(", ")}</p> : null;
          })}
          <div className="mt-2 grid grid-cols-3 gap-2">{own.filter(ph => ph.room === room.name).map(ph =>
            ph.url ? <ZoomablePhoto key={ph.id} src={ph.url} alt={name + " — " + room.name}>
              <img alt={name + " — " + room.name} src={ph.thumb_url || ph.url} loading="lazy" className="h-20 w-full rounded-lg object-cover" />
            </ZoomablePhoto> : <p key={ph.id}>Photo unavailable</p>)}</div>
        </div>)}
      </details>;
    })}
  </section>;
}

type GhEvent = { id: number; actor: string; event: string; detail: Record<string, unknown> | null; created_at: string };

const money = (cents: number | null): string =>
  cents ? `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}` : "—";

// Live-run #7: Stripe returns the brand lowercase ("mastercard") —
// show the proper name, not the raw value. Known brands map by name;
// anything else gets each word capitalised.
const CARD_BRAND_LABEL: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  "american express": "American Express",
  discover: "Discover",
  diners: "Diners Club",
  "diners club": "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
};
const formatCardBrand = (brand: string): string => {
  const key = brand.trim().toLowerCase();
  if (!key) return "Card";
  return CARD_BRAND_LABEL[key] ?? key.replace(/\b\w/g, (c) => c.toUpperCase());
};

// LB-20: server error codes are not owner-facing copy — map the known
// ones to plain language. Unknown codes fall back to a generic line
// (the raw code is never shown: it means nothing to the owner and
// reads as a crash).
const humanActionError = (error: unknown, recleanBy?: unknown): string => {
  const code = typeof error === "string" ? error : "";
  switch (code) {
    case "invalid_reclean_date": return "Choose today or a later date in Atlanta.";
    case "reclean_date_too_late": return typeof recleanBy === "string" ? `Choose a re-clean date on or before ${fmtDateET(recleanBy)}.` : "Choose a date within this visit’s re-clean window.";
    case "team_scope_too_small": return "A team needs at least two rooms. Select one cleaner for this visit.";
    case "duplicate_cleaner": return "Select two different cleaners or leave the second cleaner blank.";
    case "cleaner_inactive":
    case "cleaner_not_found": return "Choose an active cleaner from the directory.";
    case "visit_state_changed": return "The visit changed. Check the current assignment and schedule before trying again.";
    case "schedule_conflict": return "This cleaner has an overlapping visit. Check the schedule or choose another cleaner.";
    case "confirmed_window_required": return "Choose a valid arrival start and end time for this date in Atlanta.";
    case "payment_requires_action":
      return "The card needs extra verification — only the client can finish this on their report page. Ask the client to approve on /report; the owner charge cannot complete it.";
    case "sms_contact_changed": return "The customer’s contact has changed. Refresh the visit and confirm the number before recording the opt-out.";
    case "report_delivery_in_progress": return "Email delivery is in progress. Refresh the visit in a minute.";
    case "delivery_lookup_required": return "The email provider could not confirm delivery. Check the message in Resend before sending another copy. Automatic payment is paused.";
    case "checklist_stale":
      return "This visit changed in another tab — refresh the visit and try again.";
    case "needs_reminder_confirm":
      return "No reminder was sent for this report yet — confirm to charge without a reminder.";
    case "no_work_completed": return "No rooms were cleaned. Keep the report on hold and contact the cleaner.";
    case "scope_review_required": return "Review the unfinished work with the client before publishing.";
    case "cleaning_started": return "Cleaning has started. Contact the cleaner before making any changes.";
    case "report_locked":
      return "This report is locked — refresh the visit to see its current state before retrying.";
    case "invalid_link":
    case "visit_not_found":
    case "booking_not_found":
      return "This visit could not be found — refresh the list and try again.";
    case "db_error":
    case "server_error":
    case "db_not_configured":
      return "The server could not complete this — try again in a moment.";
    case "already_cancelled":
      return "This visit was already cancelled. Check Activity for the cancellation details.";
    case "cancellation_fee_changed":
      return "The cancellation fee changed. Review the updated fee before cancelling.";
    case "fee_charge_failed":
      return "The $25 fee could not be charged to the saved card — check the card and try again.";
    case "card_not_found":
    case "no_card":
      return "There is no saved card for this booking — the client needs to save one first.";
    case "card_removal_not_recorded":
      return "The card was removed, but its booking record could not be updated. Retry Detach card to finish recording the removal.";
    default:
      return "Something went wrong — try again.";
  }
};

// TASK 1 (fix6): short "opened 3h ago" label for the Open issues block.
const timeAgo = (iso: string | null | undefined): string => {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return "";
  const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
};

const ISSUE_DECISION_LABEL: Record<string, string> = {
  payment_requested: "Payment requested",
  reclean: "Re-clean arranged",
  waived: "Charge waived",
};

// Date-only strings (YYYY-MM-DD) formatted without a timezone shift.
// Entry status for the owner panel: the quote-time choice (row) wins,
// the saved arrangement (gh_visit_access) is the fallback for older rows.
function entryStatusText(v: Visit): string {
  const method = v.entry_choice?.method ?? v.entry_method ?? v.entry?.method ?? null;
  const detail = v.entry_choice?.detail ?? v.entry_detail ?? null;
  if (!method && v.checklist?.email_only) return v.entry_authorized ? "Access confirmed for today" : "Awaiting access confirmation";
  if (!method) return "Not arranged yet";
  if (method === "decide_later") return "To be arranged — contact the client";
  if (method === "arrange_before" || method === "arrange") {
    if (detail === "door_code") return "Arrange entry before the visit (Door code / smart lock)";
    if (detail === "lockbox") return "Arrange entry before the visit (Lockbox)";
    if (detail === "other") return "Arrange entry before the visit (Other arrangement)";
    return "Arrange entry before the visit";
  }
  if (method === "home") return "Client will be home to let the cleaner in";
  if (method === "someone" || method === "other_person") return "Someone else will meet the cleaner";
  return method;
}

// C8: entry data was never saved for test-era bookings — entry_method /
// entry_detail are NULL even for paid ones — so "not agreed" is the
// default, not a signal. The "do not send the cleaner" warning is
// only meaningful for a confirmed, upcoming, real visit: never for a
// test booking, a visit that already happened (report sent), or a
// date in the past.
export function entryNeedsAttention(v: Visit): boolean {
  if (v.entry_agreed || v.dispatch?.access === "confirmed" || cleaningStarted(v)) return false;
  if (!v.visit_confirmed) return false;
  if (isClosedVisit(v)) return false;
  if (v.is_test) return false;
  if (v.report_status === "sent" || v.report_status === "submitted") return false;
  if (!v.visit_date) return false;
  const todayET = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  return v.visit_date >= todayET;
}

const fmtVisitDate = (d: string | null | undefined): string => {
  if (!d) return "no date";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return d;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
};

const fmtDateET = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" }).format(d);
};

const fmtDateTimeET = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(d)} ET`;
};

const initials = (name: string): string => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
};

const digitsOnly = (phone: string): string => phone.replace(/\D/g, "");

const EVENT_LABELS: Record<string, string> = {
  request_approved: "Request accepted for scheduling",
  cleaner_assigned: "Cleaner assigned",
  cleaner_link_opened: "Cleaner opened the job link",
  cleaner_link_issued: "Cleaner link issued",
  cleaner_link_rotated: "Cleaner link replaced",
  cleaner_changed: "Cleaner changed",
  report_submitted: "Cleaner submitted the report",
  report_sent: "Report sent to the client",
  report_returned: "Report returned to cleaner",
  cleaner_concern: "Cleaner requested a decision",
  cleaner_concern_resolved: "Owner responded to the cleaner",
  issue_opened: "Customer issue opened",
  issue_resolved: "Issue resolved",
  payment_failed: "Payment failed",
  payment_requires_action: "Customer card confirmation required",
  card_removed: "Saved card removed",
  payment_succeeded: "Payment succeeded",
  // Fix round 2: refund / dispute / basis-blocked payment events from
  // the Stripe webhook — the owner must see them in Activity.
  payment_refunded: "Payment refunded",
  payment_disputed: "Payment disputed in Stripe",
  payment_succeeded_no_basis: "Payment succeeded but not recorded — needs review",
  client_link_issued: "Client link created",
  visit_cancelled: "Visit cancelled",
  date_proposed: "Another date proposed",
  client_note: "Customer note",
  scope_review: "Scope review",
  owner_notification: "Owner notified of new request",
  owner_notification_failed: "Owner notification failed — resend available",
};

// Detail keys that must never render in Activity (defense in depth —
// events should not carry them, but the panel never displays them).
const HIDDEN_DETAIL_KEYS = /token|hash|secret|password|sealed|api[_-]?key/i;
type OwnerFilter = "active" | "attention" | "upcoming" | "past" | "completed" | "cancelled" | "all";

type OwnerDetail = { ok: boolean; error?: string; visit?: Visit; photos?: Photo[]; events?: GhEvent[] };

const Owner = () => {
  const [requestedVisitId, setRequestedVisitId] = useState(() =>
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("visit"),
  );
  const [linkedError, setLinkedError] = useState("");
  const [linkAttempt, setLinkAttempt] = useState(0);
  const clearRequestedVisit = () => {
    setRequestedVisitId(null);
    setLinkedError("");
    const url = new URL(window.location.href);
    url.searchParams.delete("visit");
    window.history.replaceState(window.history.state, "", url);
  };
  const [token, setToken] = useState(() => {
    // The session persists in localStorage across tabs and browser
    // restarts (30 days); sessionStorage is read only as a fallback for
    // sessions minted before this change. The hand-typed admin token
    // stays session-only by design.
    try {
      return localStorage.getItem("gh_owner_session") ?? sessionStorage.getItem("gh_owner_session") ?? sessionStorage.getItem("gh_admin_token") ?? "";
    } catch {
      return "";
    }
  });
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [verifyingLogin, setVerifyingLogin] = useState(false);
  const rememberSession = useCallback((session: string) => {
    try { localStorage.setItem("gh_owner_session", session); sessionStorage.removeItem("gh_owner_session"); sessionStorage.removeItem("gh_admin_token"); } catch { /* The current tab can still sign in. */ }
    setToken(session);
  }, []);
  const [linkStatus, setLinkStatus] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [visits, setVisits] = useState<Visit[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // Only an explicit preference hides visits, including legacy test-price rows.
  const [hideTest, setHideTest] = useState(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("gh_hide_test") === "1";
    } catch {
      return false;
    }
  });
  const setHideTestPersist = (value: boolean) => {
    setHideTest(value);
    try {
      localStorage.setItem("gh_hide_test", value ? "1" : "0");
    } catch {
      /* private mode: session-only */
    }
  };
  const [error, setError] = useState("");
  const [smsUnavailable, setSmsUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Visit | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [events, setEvents] = useState<GhEvent[]>([]);
  // TASK 1 (fix6): the owner's decision text for the open issue —
  // shown to the client as "Our response".
  const [decisionResolution, setDecisionResolution] = useState("");
  // Task 4: the re-clean date for "Arrange re-clean" (optional —
  // empty keeps the old behaviour, a re-clean with no date).
  const [recleanDate, setRecleanDate] = useState("");
  const [stripeState, setStripeState] = useState("");
  // A2: the status action returns the live card state as
  // payment_method ("saved" / "none") — the "Card:" line in the
  // readiness checklist must read THIS, not the payment lifecycle
  // state (stripeState), which says "Requested"/"Paid" while a card
  // is already saved. "" means the status has not loaded yet.
  const [cardMethod, setCardMethod] = useState("");
  // C9: the status action returns the saved card's brand + last4 —
  // shown in the Payment block as "Visa •••• 4242" when both are known.
  const [cardBrand, setCardBrand] = useState("");
  const [cardLast4, setCardLast4] = useState("");
  // B4: the status action answers booking_not_found for a booking
  // with no Stripe customer at all (Kate) — the panel must say so
  // plainly instead of the neutral "Not paid yet".
  const [noStripeCustomer, setNoStripeCustomer] = useState(false);
  const [actionMsg, setActionMsg] = useState("");
  // "Tell the cleaner" prompt after an owner cancel or date change on a
  // visit with an assigned cleaner — the cleaner otherwise only finds
  // out by opening their link. Cleared when another visit is opened.
  const [tellCleaner, setTellCleaner] = useState<{ kind: "cancelled" | "date"; date: string; altDate?: string } | null>(null);
  const [returnNote, setReturnNote] = useState("");
  const [issueReason, setIssueReason] = useState("");
  // Cabinets audit (fix 5): photo deletion lives under an explicit
  // "Manage photos" mode — viewing a photo never sits next to a
  // one-tap delete. Reset when another visit is opened.
  const [managePhotos, setManagePhotos] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersButton = useRef<HTMLButtonElement>(null);
  // MB-27: while a search is active, older pages auto-load so the
  // search covers the whole history, not just the first page.
  const [loadingAll, setLoadingAll] = useState(false);
  const nextOffsetRef = useRef<number | null>(null);
  const loadAllRef = useRef(false);
  useEffect(() => { nextOffsetRef.current = nextOffset; }, [nextOffset]);
  const [filter, setFilter] = useState<OwnerFilter>("active");
  const [toolsOpen, setToolsOpen] = useState(false);
  const [confirmDate, setConfirmDate] = useState("");
  const [windowTimes, setWindowTimes] = useState({ start: "", end: "" });
  const confirmWindow = confirmedWindowValue(windowTimes);
  const [scheduleRead, setScheduleRead] = useState<"loading" | "ready" | "failed">("loading");
  const [scheduleChanged, setScheduleChanged] = useState(false);
  const scheduleSource = useRef("");
  // Only replace a draft when the server schedule actually changes.
  // A list row is provisional until its detail request succeeds.
  const syncSchedule = useCallback((visit: Visit, reset = false) => {
    const date = visit.proposed_pending && visit.proposed_date ? visit.proposed_date : (visit.visit_date ?? "");
    const source = JSON.stringify([visit.id, date, visit.window, visit.visit_date, !!visit.proposed_pending]);
    if (!reset && source === scheduleSource.current) return;
    scheduleSource.current = source;
    setConfirmDate(date);
    setWindowTimes(parseArrivalWindow(visit.window) ?? { start: "", end: "" });
    setScheduleChanged(!reset);
  }, []);
  const [acting, setActing] = useState("");
  // B3 (extension audit): the owner panel used native window.confirm
  // for every dangerous action — in the user's real Chrome that blocks
  // the tab (the extension could not dismiss it and the tab hung).
  // All confirms now go through one in-page AlertDialog: askConfirm
  // resolves true only when the owner clicks the dialog's confirm
  // button, false on Back / dismiss. Nothing on this page calls
  // window.confirm anymore.
  type ConfirmDialog = { title: string; message: string; confirmLabel: string; destructive?: boolean };
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialog | null>(null);
  const confirmResolveRef = useRef<(ok: boolean) => void>(() => {});
  const askConfirm = (title: string, message: string, confirmLabel: string, destructive = false): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      confirmResolveRef.current = resolve;
      setConfirmDialog({ title, message, confirmLabel, destructive });
    });
  const closeConfirm = (ok: boolean) => {
    setConfirmDialog(null);
    confirmResolveRef.current(ok);
  };
  const [concernReplies, setConcernReplies] = useState<Record<string, string>>({});
  const [correctionRoom, setCorrectionRoom] = useState("");
  const [publishMsg, setPublishMsg] = useState("");
  const [ownerRoom, setOwnerRoom] = useState("Kitchen");
  const [ownerKind, setOwnerKind] = useState<"before" | "after">("after");

  // Cleaner block state.
  const [cleanerEditing, setCleanerEditing] = useState(false);
  const [formPhone, setFormPhone] = useState("");
  const [formPhoto, setFormPhoto] = useState("");
  const [formError, setFormError] = useState("");
  const [viewLinkOpen, setViewLinkOpen] = useState(false);
  const [viewLinkUrl, setViewLinkUrl] = useState("");
  const [viewLinkError, setViewLinkError] = useState("");
  const [viewLinkCopyStatus, setViewLinkCopyStatus] = useState("");
  const [cleanerCopyStatus, setCleanerCopyStatus] = useState("");
  const [clientCopyStatus, setClientCopyStatus] = useState("");
  const [manualCopy, setManualCopy] = useState<{ text: string; label: string; owner: "cleaner" | "client" } | null>(null);

  // Schedule block state.
  const [scheduleEditing, setScheduleEditing] = useState(false);
  const [altDate, setAltDate] = useState("");
  const [assignCleanerId, setAssignCleanerId] = useState("");
  const [assignPartnerId, setAssignPartnerId] = useState("");
  const [changePartnerId, setChangePartnerId] = useState("");
  const [copyingLink, setCopyingLink] = useState(false);
  const [cleanerChanging, setCleanerChanging] = useState(false);
  const [changeCleanerId, setChangeCleanerId] = useState("");

  // Cleaner directory (roster) state.
  const [roster, setRoster] = useState<RosterCleaner[]>([]);
  const [rosterLoaded, setRosterLoaded] = useState(false);
  const [rosterFailed, setRosterFailed] = useState(false);
  const [rosterMsg, setRosterMsg] = useState("");
  const [rosterName, setRosterName] = useState("");
  const [rosterPhone, setRosterPhone] = useState("");
  const [rosterPhoto, setRosterPhoto] = useState("");
  const [rosterCsv, setRosterCsv] = useState("");
  const [rosterCsvMsg, setRosterCsvMsg] = useState("");
  const [editRosterId, setEditRosterId] = useState<string | null>(null);
  const [editRosterName, setEditRosterName] = useState("");
  const [editRosterPhone, setEditRosterPhone] = useState("");
  const [editRosterPhoto, setEditRosterPhoto] = useState("");
  const [editRosterActive, setEditRosterActive] = useState(true);

  // Concurrency guard: mutation responses carry a sequence number, and
  // only the newest one may set the link shown for a visit — a late
  // answer must never display the previous assignment's link. The ref
  // is keyed by visit id, so switching visits can never leak a link.
  const linkSeqRef = useRef(0);
  const linkSessionRef = useRef<{ visitId: string; url: string; seq: number } | null>(null);
  const clearSharedLinks = useCallback(() => {
    linkSeqRef.current++;
    linkSessionRef.current = null;
    setCopyingLink(false);
    setViewLinkOpen(false);
    setViewLinkUrl("");
    setViewLinkError("");
    setViewLinkCopyStatus("");
    setCleanerCopyStatus("");
    setManualCopy(prev => prev?.owner === "cleaner" ? null : prev);
  }, []);
  // A refresh in the background can change the team on this very visit.
  const previousPartner = useRef<string | undefined>(undefined);
  useEffect(() => {
    const partner = selected?.cleaner_profile?.partner?.id;
    if (partner || previousPartner.current) {
      clearSharedLinks();
      setCleanerChanging(false);
    }
    previousPartner.current = partner;
  }, [selected?.id, selected?.cleaner_id, selected?.cleaner_profile?.partner?.id, clearSharedLinks]);
  const selectedIdRef = useRef<string | null>(null);
  const visitEpochRef = useRef(0);
  const operationSeqRef = useRef(0);
  // A visit epoch alone cannot distinguish two reads of the same visit.
  const listReadRef = useRef(0);
  const readingList = useRef(false);
  const loadedOlder = useRef(false);
  const detailReadRef = useRef(0);
  const openingRef = useRef<number | null>(null);
  const isCurrentVisit = (id: string | null, epoch: number) => selectedIdRef.current === id && visitEpochRef.current === epoch;
  // Invalidate outstanding detail/action continuations when this Owner
  // screen unmounts. This also fences the previous StrictMode effect cycle.
  useEffect(() => () => { visitEpochRef.current++; }, []);
  const pendingFocusRef = useRef<FocusBlock | null>(null);

  const headers = useCallback(
    () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" }),
    [token],
  );

  // Email-link login: /owner?ol=<token> exchanges the link for a 30-day
  // session, stored in localStorage. The token is stripped from
  // the URL right away so it does not linger in the address bar.
  useEffect(() => {
    const verifyLink = () => {
      const url = new URL(window.location.href);
      const ol = new URLSearchParams(url.hash.slice(1)).get("ol") || url.searchParams.get("ol");
      if (!ol) return;
      url.hash = "";
      url.searchParams.delete("ol");
      window.history.replaceState(window.history.state, "", url);
      // While the emailed link verifies, show a waiting state — never the
      // login form, which reads as "login failed" on a slow connection.
      setVerifyingLogin(true);
      fetch("/api/owner-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "verify", ol }),
      })
        .then((r) => r.json())
        .then((j) => {
          setVerifyingLogin(false);
          if (j?.ok && typeof j.session === "string") {
            rememberSession(j.session);
          } else {
            setError("This login link is invalid or expired — request a new one below.");
          }
        })
        .catch(() => { setVerifyingLogin(false); setError("Couldn't verify this login link — request a new one below."); });
    };
    verifyLink();
    window.addEventListener("hashchange", verifyLink);
    return () => window.removeEventListener("hashchange", verifyLink);
  }, [rememberSession]);

  const clearSession = useCallback(() => {
    setToolsOpen(false);
    try { localStorage.removeItem("gh_owner_session"); sessionStorage.removeItem("gh_owner_session"); sessionStorage.removeItem("gh_admin_token"); } catch { /* storage unavailable */ }
    tokenRef.current = "";
    selectedIdRef.current = null;
    visitEpochRef.current++;
    setToken("");
    setLinkStatus("idle");
    setError("");
    setSelected(null);
    setRoster([]);
    setRosterLoaded(false);
    linkSessionRef.current = null;
    loadedOlder.current = false;
    setVisits([]);
  }, []);

  // Task 7: returns the fetched list (null on failure) so a card
  // action can re-open the visit from post-action data instead of
  // the pre-action snapshot — see reloadOpenVisit below.
  // MB-27: a failed load never wipes the loaded list — a transient
  // 502 used to blank the whole cabinet (setVisits([])). Only an
  // unauthorized session clears it (the session itself is gone).
  // silent: polling refetches must not flash the spinner or clear the
  // error line on every tick.
  const loadList = useCallback(async (opts?: { silent?: boolean }): Promise<Visit[] | null> => {
    if (!token) return null;
    const silent = opts?.silent === true;
    if (silent && readingList.current) return null;
    const read = ++listReadRef.current;
    readingList.current = true;
    if (!silent) setLoading(true);
    if (!silent) setError("");
    try {
      const r = await fetch("/api/owner?view=list", { headers: headers() });
      const j = (await r.json()) as { ok: boolean; visits?: Visit[]; error?: string; next_offset?: number | null; sms_status_unavailable?: boolean };
      if (tokenRef.current !== token || read !== listReadRef.current) return null;
      if (!j.ok) {
        if (j.error === "unauthorized") {
          clearSession();
        }
        if (!silent) setError(j.error === "unauthorized" ? "Please sign in again to open your visits." : j.error === "db_not_configured" ? "Database isn't connected yet (SUPABASE env vars missing)." : "Couldn't load visits.");
        return null;
      } else {
        const latest = j.visits ?? [];
        setSmsUnavailable(j.sms_status_unavailable === true);
        if (silent && loadedOlder.current && j.next_offset != null) {
          // New requests can push rows onto page two. Keep the loaded
          // history and cursor, deduplicating by id on the next page.
          const ids = new Set(latest.map((v) => v.id));
          setVisits(current => [...latest, ...current.filter(v => !ids.has(v.id))]);
        } else {
          loadedOlder.current = false;
          setVisits(latest);
          setNextOffset(j.next_offset ?? null);
        }
        return latest;
      }
    } catch {
      if (tokenRef.current !== token || read !== listReadRef.current) return null;
      if (!silent) setError("Network error while loading visits.");
      return null;
    } finally {
      if (read === listReadRef.current) {
        readingList.current = false;
        setLoading(false);
      }
    }
  }, [token, headers, clearSession]);

  // A3: re-read ONLY the open visit's detail (status, report, photos,
  // events) — deliberately NOT openVisit: that resets the cleaner-edit
  // form (setCleanerEditing / setFormPhone / setFormPhoto), which would
  // clobber an edit in progress. A visibility refresh must be silent.
  const refreshSelected = useCallback(async () => {
    const visitId = selectedIdRef.current;
    if (!visitId || !token || openingRef.current !== null) return;
    const read = ++detailReadRef.current;
    const visitEpoch = visitEpochRef.current;
    try {
      const r = await fetch(`/api/owner?view=detail&visit_id=${visitId}`, { headers: headers() });
      const j = (await r.json()) as { ok: boolean; visit?: Visit; photos?: Photo[]; events?: GhEvent[] };
      if (!isCurrentVisit(visitId, visitEpoch) || read !== detailReadRef.current) return;
      if (j.ok && j.visit?.id === visitId) {
        syncSchedule(j.visit);
        setScheduleRead("ready");
        setSelected(j.visit);
        setPhotos(j.photos ?? []);
        setEvents(j.events ?? []);
        return;
      }
    } catch { /* Keep the selected order, but never rely on a cached permission. */ }
    if (isCurrentVisit(visitId, visitEpoch) && read === detailReadRef.current) {
      setSelected(current => current?.id === visitId && current.entry_authorized
        ? { ...current, entry_authorized: false, entry_agreed: false, entry_status_stale: true,
          dispatch: current.dispatch ? { ...current.dispatch, access: null } : current.dispatch }
        : current);
    }
  }, [token, headers, syncSchedule]);

  // Watch for incoming requests even on the empty queue. Detail
  // refreshes are guarded separately so they never open a card.
  useEffect(() => {
    if (!token) return;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      void loadList({ silent: true });
      void refreshSelected();
    };
    document.addEventListener("visibilitychange", tick);
    const id = window.setInterval(tick, 45_000);
    return () => {
      document.removeEventListener("visibilitychange", tick);
      window.clearInterval(id);
    };
  }, [token, loadList, refreshSelected]);

  const loadMore = async () => {
    if (nextOffset === null || loadingMore || !token) return;
    setLoadingMore(true);
    const session = token;
    try {
      const response = await fetch(`/api/owner?view=list&offset=${nextOffset}`, { headers: headers() });
      const data = await response.json();
      if (tokenRef.current !== session) return;
      if (!response.ok || !data.ok) throw new Error("list");
      loadedOlder.current = true;
      setVisits((current) => { const ids = new Set(current.map((v) => v.id)); return [...current, ...(data.visits ?? []).filter((v: Visit) => !ids.has(v.id))]; });
      setNextOffset(data.next_offset ?? null);
    } catch { if (tokenRef.current === session) setError("Couldn't load more visits. Please try again."); }
    finally { setLoadingMore(false); }
  };

  // MB-27: load every remaining page, oldest first, so an active
  // search sees the whole history. One run at a time; a failed page
  // keeps what is already loaded and stops the run (the empty state
  // offers the manual "Load older visits" button instead).
  const loadAll = useCallback(async () => {
    if (loadAllRef.current || !token) return;
    loadAllRef.current = true;
    setLoadingAll(true);
    try {
      const session = token;
      let offset = nextOffsetRef.current;
      let pages = 0;
      while (offset !== null && pages < 100) {
        pages++;
        const response = await fetch(`/api/owner?view=list&offset=${offset}`, { headers: headers() });
        const data = await response.json();
        if (tokenRef.current !== session) return;
        if (!response.ok || !data.ok) throw new Error("list");
        loadedOlder.current = true;
        setVisits((current) => { const ids = new Set(current.map((v) => v.id)); return [...current, ...(data.visits ?? []).filter((v: Visit) => !ids.has(v.id))]; });
        const next = (data.next_offset ?? null) as number | null;
        setNextOffset(next);
        nextOffsetRef.current = next;
        offset = next;
      }
    } catch {
      /* keep what loaded; the empty state offers a manual retry */
    } finally {
      loadAllRef.current = false;
      setLoadingAll(false);
    }
  }, [token, headers]);

  // MB-27: when the owner starts searching and older pages are still
  // unloaded, fetch them (debounced, so typing does not fire a run
  // per keystroke). The search itself ignores the active filter — see
  // filteredVisits below.
  useEffect(() => {
    if (!searchQuery.trim()) return;
    if (nextOffsetRef.current === null) return;
    const id = window.setTimeout(() => { void loadAll(); }, 300);
    return () => window.clearTimeout(id);
  }, [searchQuery, loadAll]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const loadRoster = useCallback(async () => {
    if (!token) return;
    try {
      const r = await fetch("/api/owner?view=roster", { headers: headers() });
      const j = (await r.json()) as { ok: boolean; cleaners?: RosterCleaner[] };
      if (tokenRef.current !== token) return;
      if (j.ok) {
        setRoster(j.cleaners ?? []);
        setRosterLoaded(true);
        setRosterFailed(false);
      } else {
        setRosterFailed(true);
      }
    } catch {
      // Task 7: a failed roster load used to look identical to an
      // empty directory (rosterLoaded stayed false, roster stayed []),
      // so the assign dropdown claimed there were no cleaners. The
      // directory section reports the failure on use; the dropdowns
      // now show a retry instead of the false empty state.
      setRosterFailed(true);
    }
  }, [token, headers]);

  // Task 7: the assign / change-cleaner dropdowns read the roster, so
  // load it with the visit list — not only when the directory section
  // is expanded. By the time a card opens, the roster is (usually)
  // already there; the dropdowns still show a loading line while the
  // fetch is in flight, instead of a false "no cleaners" message.
  useEffect(() => {
    if (!rosterLoaded) void loadRoster();
  }, [loadRoster, rosterLoaded]);

  // Opening a card scrolls to its top and focuses its title; a
  // Needs-attention deep link scrolls to the block that needs the
  // action instead. Runs once per opened visit: the detail reload
  // replaces the selected object, and must not yank a deep link back
  // to the top.
  const scrolledIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selected || scrolledIdRef.current === selected.id) return;
    scrolledIdRef.current = selected.id;
    const focus = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (focus) {
      const section = document.getElementById(`block-${focus}`);
      const group = section?.closest("details");
      if (group) group.open = true;
      section?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      section?.focus({ preventScroll: true });
    } else {
      window.scrollTo({ top: 0 });
      document.getElementById("owner-detail-title")?.focus({ preventScroll: true });
    }
  }, [selected]);

  const openVisit = useCallback(async (v: Visit, focus?: FocusBlock, loaded?: OwnerDetail) => {
    scrolledIdRef.current = null;
    const read = ++detailReadRef.current;
    openingRef.current = read;
    const sameVisit = selectedIdRef.current === v.id;
    if (!sameVisit) visitEpochRef.current++;
    const visitEpoch = visitEpochRef.current;
    selectedIdRef.current = v.id;
    if (focus) pendingFocusRef.current = focus;
    setSelected(v);
    // The edit form always mirrors the loaded card: after an assignment
    // the panel reopens the same visit from a stale list, and leaving
    // the old editing state in place used to show a blank form.
    setCleanerEditing(!v.cleaner_name);
    setFormPhone(v.cleaner_profile?.phone ?? "");
    setFormPhoto(v.cleaner_profile?.photo ?? "");
    setFormError("");
    if (!sameVisit) {
      setPhotos([]);
      setEvents([]);
      setStripeState("");
      setCardMethod("");
      setCardBrand("");
      setCardLast4("");
      setNoStripeCustomer(false);
      setActionMsg("");
      setTellCleaner(null);
      setViewLinkOpen(false);
      setViewLinkUrl("");
      setViewLinkError("");
      setCleanerCopyStatus("");
      setClientCopyStatus("");
      setManualCopy(null);
      setPublishMsg("");
      setReturnNote(""); setCorrectionRoom("");
      setIssueReason("");
      setManagePhotos(false);
      setScheduleEditing(false);
      setAltDate("");
      setAssignCleanerId("");
      setAssignPartnerId("");
      setChangePartnerId("");
      setCleanerChanging(false);
      setChangeCleanerId("");
    }
    syncSchedule(v, true);
    setScheduleRead("loading");
    try {
      const j: OwnerDetail = loaded ?? await fetch(`/api/owner?view=detail&visit_id=${v.id}`, { headers: headers() }).then(r => r.json());
      if (!isCurrentVisit(v.id, visitEpoch) || read !== detailReadRef.current) return;
      openingRef.current = null;
      if (j.ok && j.visit?.id === v.id) {
        syncSchedule(j.visit);
        setScheduleRead("ready");
        setSelected(j.visit);
        setPhotos(j.photos ?? []);
        setEvents(j.events ?? []);
        setDecisionResolution("");
        setCleanerEditing(!j.visit.cleaner_name);
        setFormPhone(j.visit.cleaner_profile?.phone ?? "");
        setFormPhoto(j.visit.cleaner_profile?.photo ?? "");
      } else {
        setScheduleRead("failed");
      }
      const sr = await fetch("/api/booking-action", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ action: "status", booking_id: v.booking_id }),
      });
      // O2: the status action returns state at the ROOT, not under ops
      // (ops carries the detail fields). Reading ops.state always yielded
      // undefined, so the Stripe line never updated.
      const sj = (await sr.json()) as { ok: boolean; state?: string; error?: string; no_stripe_customer?: boolean; payment_method?: string; card_brand?: string; card_last4?: string };
      if (!isCurrentVisit(v.id, visitEpoch)) return;
      if (sj.ok && sj.state) {
        setStripeState(sj.state);
        // A2: the live card state rides on the same status response.
        setCardMethod(typeof sj.payment_method === "string" ? sj.payment_method : "");
        // C9: brand + last4 ride on the same status response; either
        // may be "" (no card / journal fallback) — the Payment block
        // shows the card line only when both are non-empty.
        setCardBrand(typeof sj.card_brand === "string" ? sj.card_brand : "");
        setCardLast4(typeof sj.card_last4 === "string" ? sj.card_last4 : "");
        setNoStripeCustomer(sj.no_stripe_customer === true);
      } else if (sj.error === "booking_not_found") {
        // B4: the booking exists in /owner but has no Stripe customer
        // (Kate) — the server now answers status from the visit row,
        // so reaching this branch means the row itself is gone; keep
        // the honest "no customer" line rather than stale state.
        setStripeState("");
        setCardMethod("");
        setCardBrand("");
        setCardLast4("");
        setNoStripeCustomer(true);
      }
    } catch {
      if (isCurrentVisit(v.id, visitEpoch) && read === detailReadRef.current) {
        if (openingRef.current === read) setScheduleRead("failed");
        setActionMsg("Couldn't load the visit details.");
      }
    } finally {
      if (openingRef.current === read) openingRef.current = null;
    }
  }, [headers, syncSchedule]);

  // Email links load the exact visit after login, even beyond the first list page.
  useEffect(() => {
    if (!token || !requestedVisitId) return;
    let active = true;
    setLinkedError("");
    const openLinkedVisit = async () => {
      try {
        const response = await fetch(`/api/owner?view=detail&visit_id=${encodeURIComponent(requestedVisitId)}`, { headers: headers() });
        const detail: OwnerDetail = await response.json();
        if (!active || tokenRef.current !== token) return;
        if (detail.error === "unauthorized") {
          clearSession();
          return;
        }
        if (!detail.ok || detail.visit?.id !== requestedVisitId) {
          setLinkedError(["visit_not_found", "invalid_visit"].includes(detail.error ?? "")
            ? "This request could not be found. Check the original email or open all visits."
            : "Couldn't load this request. Try again.");
          return;
        }
        await openVisit(detail.visit, undefined, detail);
      } catch {
        if (active && tokenRef.current === token) setLinkedError("Couldn't load this request. Check your connection and try again.");
      }
    };
    void openLinkedVisit();
    return () => { active = false; };
  }, [token, requestedVisitId, linkAttempt, headers, openVisit, clearSession]);

  const act = async (payload: Record<string, unknown>): Promise<Record<string, unknown> & { ok: boolean; error?: string }> => {
    const r = await fetch("/api/booking-action", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(payload),
    });
    return (await r.json()) as Record<string, unknown> & { ok: boolean; error?: string };
  };

  // Task 7: re-read the open visit after a card action and show the
  // fresh state — without a manual Refresh. The old code fired a
  // fire-and-forget list reload and re-opened the visit from the
  // PRE-action list snapshot, so the card flashed (and on a slow
  // connection stuck on) "Requested / not assigned" after Assign &
  // confirm. Awaiting the list reload first means the re-open starts
  // from post-action data (status confirmed, cleaner set); the detail
  // fetch inside openVisit then confirms photos/events. If the list
  // reload fails, fall back to re-reading the detail directly. This
  // is the shared path for every card action (assign, confirm,
  // cancel, return report, charge, ...), so the same fix covers all
  // of them — unlike openVisit, refreshSelected does not reset the
  // cleaner-edit form, so it is only the fallback here.
  const reloadOpenVisit = async () => {
    const id = selectedIdRef.current;
    if (!id) return;
    const list = await loadList();
    const fresh = list?.find((x) => x.id === id) ?? visits.find((x) => x.id === id);
    if (fresh) await openVisit(fresh);
    else await refreshSelected();
  };

  // G5: busy state always resets (finally), a failed fetch or bad JSON
  // yields a readable message instead of a stuck spinner, and on an
  // unknown outcome the panel re-reads state before any retry, so a
  // repeat cannot create a second action.
  // onError, when given, gets the failed response first: returning true
  // means the handler took over (e.g. it asked the operator a follow-up
  // and re-issued the action) — runAction then skips its default message
  // and reload, which the follow-up run performs itself.
  const runAction = async (label: string, payload: Record<string, unknown>, after?: (j: Record<string, unknown>) => void, onError?: (j: Record<string, unknown>) => Promise<boolean> | boolean) => {
    const actionVisitId = selectedIdRef.current;
    const actionEpoch = visitEpochRef.current;
    const operation = ++operationSeqRef.current;
    setActing(label);
    setActionMsg(`${label}: working…`);
    try {
      const j = await act(payload);
      if (!isCurrentVisit(actionVisitId, actionEpoch)) { void loadList(); return; }
      if (j.ok) {
        setActionMsg(j.email_sent === false ? `${label}: saved, but the email could not be sent. You can retry the status email below.` : `${label}: done.`);
        after?.(j);
        await reloadOpenVisit();
      } else {
        if (onError && (await onError(j))) return;
        // H3: the report email went out but saving its delivery
        // record failed — that is a recoverable state, not a failure.
        // Tell the owner the email was sent and a retry only completes
        // the record (no second email goes out); never "failed".
        setActionMsg(j["email_sent"] === true
          ? `${label}: the email was sent, but saving its delivery record failed. Retry the action to complete the record — no second email will go out.`
          : j["issue_blocked"] === true
            ? "Automatic charging is blocked for this visit, but the activity record could not be saved. No confirmation email was sent. Refresh the visit before retrying."
            : `${label}: ${humanActionError(j.error, j.reclean_by)}${j["report_status"] ? ` (report: ${String(j["report_status"])})` : ""}`);
        await reloadOpenVisit();
      }
    } catch {
      if (!isCurrentVisit(actionVisitId, actionEpoch)) return;
      setActionMsg(`${label}: couldn't reach the server — the action may or may not have run. Reloading the visit before you retry.`);
      await reloadOpenVisit();
    } finally {
      if (operationSeqRef.current === operation) setActing("");
    }
  };

  const cancelVisit = async (visit: Visit, requestedBy: "gatehouse" | "client", noEntry = false) => {
    const fee = requestedBy === "client" ? visit.cancel_fee_cents : 0;
    if (fee == null) return;
    const title = requestedBy === "gatehouse" ? "Gatehouse cancellation" : "Client-requested cancellation";
    const message = noEntry
      ? "Has departure time arrived without confirmed entry? Confirm the cleaner hasn’t left. Cancel this visit for free and notify the client?"
      : requestedBy === "gatehouse"
      ? "Cancel this visit because Gatehouse cannot provide it? The client will owe nothing for this visit."
      : fee > 0
        ? `Record the client's request to cancel? The ${money(fee)} late-cancellation fee applies. Recording it does not charge the card.`
        : "Record the client's request to cancel? There is no cancellation fee.";
    if (!(await askConfirm(title, message, "Cancel visit", true))) return;
    await runAction("Cancel visit", {
      action: "owner_cancel", booking_id: visit.booking_id,
      cancellation_requested_by: requestedBy, expected_fee_cents: fee, ...(noEntry ? { entry_unconfirmed: true } : {}),
    }, (result) => {
      if (result.already_cancelled) {
        setActionMsg("This visit was already cancelled. Check Activity for the cancellation details.");
        return;
      }
      const recordedFee = result.fee_cents;
      const feeNote = typeof recordedFee === "number" && recordedFee > 0
        ? `A ${money(recordedFee)} late-cancellation fee was recorded.` : "No fee.";
      const emailNote = result.email_sent ? "The client was emailed." : "The email could not be sent. Contact the client.";
      setActionMsg(`Visit cancelled. ${feeNote} ${emailNote}`);
      if (visit.cleaner_name) setTellCleaner({ kind: "cancelled", date: visit.visit_date ?? "" });
    });
  };

  // Delete a visit permanently (owner only). Unlike runAction, the
  // detail view is closed on success: the visit is gone, so there is
  // nothing to re-open — runAction's re-open would resurrect the stale
  // card from its pre-delete list snapshot.
  const deleteVisit = async (v: Visit) => {
    if (!(await askConfirm("Delete visit", "Delete this visit permanently? This removes the visit, its activity record, its report photos and its entry arrangement. It does not touch Stripe — payments, customers and payouts stay as they are. This cannot be undone.", "Delete visit", true))) return;
    const operation = ++operationSeqRef.current;
    setActing("Delete visit");
    setActionMsg("Delete visit: working…");
    try {
      const j = await act({ action: "delete_visit", booking_id: v.booking_id });
      if (j.ok) {
        selectedIdRef.current = null;
        visitEpochRef.current++;
        setSelected(null);
        clearRequestedVisit();
        setActionMsg(j["already_deleted"] === true
          ? "This visit was already deleted."
          : "Visit deleted.");
        void loadList();
      } else {
        setActionMsg(`Delete visit: ${humanActionError(j.error)}`);
        void loadList();
      }
    } catch {
      setActionMsg("Delete visit: couldn't reach the server — the visit may or may not have been deleted. Reloading the list before you retry.");
      void loadList();
    } finally {
      if (operationSeqRef.current === operation) setActing("");
    }
  };


  const ownerUpload = async (files: FileList | null) => {
    if (!selected || !files || files.length === 0) return;
    const uploadVisit = selected;
    const uploadEpoch = visitEpochRef.current;
    const operation = ++operationSeqRef.current;
    if (roomPhotosBlocked(selected.checklist, selected.no_photo_zones, ownerRoom)) {
      setActionMsg("The client asked not to photograph this room. Add a skip reason instead.");
      return;
    }
    setActing("Owner upload");
    setActionMsg("Owner upload: working…");
    try {
      for (const f of Array.from(files)) {
        if (!isCurrentVisit(uploadVisit.id, uploadEpoch)) return;
        const blob = await convertToJpeg(f);
        if (!isCurrentVisit(uploadVisit.id, uploadEpoch)) return;
        const sign = await act({ action: "owner_photo_sign", booking_id: selected.booking_id, room: ownerRoom, kind: ownerKind });
        if (!sign.ok || typeof sign["upload_url"] !== "string" || typeof sign["storage_path"] !== "string") {
          throw new Error("sign failed");
        }
        const put = await fetch(sign["upload_url"] as string, {
          method: "PUT",
          headers: { "Content-Type": "image/jpeg", "x-upsert": "false" },
          body: blob,
        });
        if (!put.ok) throw new Error("upload failed");
        const reg = await act({
          action: "owner_photo_register",
          booking_id: selected.booking_id,
          room: ownerRoom,
          kind: ownerKind,
          storage_path: sign["storage_path"],
        });
        if (!reg.ok) throw new Error(typeof reg.error === "string" ? reg.error : "register failed");
      }
      if (isCurrentVisit(uploadVisit.id, uploadEpoch)) {
        setActionMsg("Owner upload: done.");
        void openVisit(uploadVisit);
      }
    } catch (err) {
      if (isCurrentVisit(uploadVisit.id, uploadEpoch)) {
        const msg = err instanceof Error ? err.message : "";
        setActionMsg(msg === "sign failed"
          ? "Owner upload: couldn't start the photo upload — check your connection and retry."
          : msg === "upload failed"
            ? "Owner upload: the photo upload failed — check your connection and retry."
            : msg === "register failed"
              ? "Owner upload: the photo uploaded but couldn't be saved — please retry."
              : `Owner upload: ${humanActionError(msg)}`);
      }
    } finally {
      if (operationSeqRef.current === operation) setActing("");
    }
  };

  // Record a freshly issued link, guarded by sequence: the sequence is
  // captured when the mutation STARTS, so a late answer (started
  // earlier, arrived later) can never overwrite a newer link.
  const noteLinkResult = (visitId: string, url: string, seq: number) => {
    const prev = linkSessionRef.current;
    if (!prev || prev.visitId !== visitId || seq > prev.seq) {
      linkSessionRef.current = { visitId, url, seq };
    }
  };

  const copyText = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* manual fallback below */
    }
    return false;
  };

  const cleanerMessage = (url: string): string => {
    if (!selected) return url;
    return cleanerJobMessage(selected, url);
  };

  // Message for the cleaner when the owner cancels or moves a visit.
  // A cancelled date is final; a proposed alternative is not confirmed
  // yet, so the message says so instead of promising the new date.
  const cleanerChangeMessage = (kind: "cancelled" | "date", date: string, altDate?: string): string => {
    const first = selected?.cleaner_profile?.partner ? "there" : (selected?.cleaner_name ?? "").split(" ")[0] || "Hi";
    const when = fmtVisitDate(date) || "the scheduled date";
    if (kind === "cancelled") {
      return `Hi ${first}, the Gatehouse cleaning on ${when} has been cancelled — no need to travel. Sorry for the change, and thank you.`;
    }
    const alt = altDate ? ` We're offering the client ${fmtVisitDate(altDate)} instead.` : "";
    return `Hi ${first}, the Gatehouse cleaning on ${when} is being moved — please don't travel on that date.${alt} We'll confirm the new date with you.`;
  };

  const openShare = (kind: "wa" | "sms", text: string, phone: string | null) => {
    const digits = phone ? digitsOnly(phone) : "";
    if (kind === "wa") {
      window.open(digits ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : `https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
    } else {
      window.open(digits ? `sms:${digits}?body=${encodeURIComponent(text)}` : `sms:?body=${encodeURIComponent(text)}`, "_blank");
    }
  };

  // Fetch the current reusable link (fresh from the server). Falls back
  // to the link issued in this panel session when the stored link is a
  // legacy one that cannot be re-fetched.
  const loadCleanerLink = async (second = false): Promise<{ url: string } | { error: string }> => {
    if (!selected) return { error: "no_visit" };
    const epoch = visitEpochRef.current;
    const seq = linkSeqRef.current;
    let j: Awaited<ReturnType<typeof act>>;
    try { j = await act({ action: "get_cleaner_link", booking_id: selected.booking_id, ...expectedTeam(selected) }); }
    catch { return { error: "failed" }; }
    if (!isCurrentVisit(selected.id, epoch) || linkSeqRef.current !== seq) return { error: "stale" };
    if (selected.cleaner_profile?.partner) {
      if (leadOnly(selected) && !second && j.ok && typeof j["url"] === "string") return { url: j["url"] };
      // Never fall back to the lead's last URL for the second cleaner.
      if (!j.ok) return { error: typeof j.error === "string" ? j.error : "failed" };
      const lead = j["url"];
      const partner = j["partner_url"];
      if (typeof lead !== "string" || !lead || typeof partner !== "string" || !partner || lead === partner) {
        return { error: "team_link_missing" };
      }
      return { url: second ? partner : lead };
    }
    if (second || j.error === "visit_state_changed" || j["partner_url"]) return { error: "visit_state_changed" };
    if (j.ok && typeof j["url"] === "string") return { url: j["url"] as string };
    const session = linkSessionRef.current;
    if (session && session.visitId === selected.id) return { url: session.url };
    return { error: typeof j.error === "string" ? j.error : "failed" };
  };

  const copyCleanerLink = async (second = false) => {
    const partner = selected?.cleaner_profile?.partner;
    const recipient = partner && (second ? partner.name : selected?.cleaner_profile?.lead_name);
    const seq = linkSeqRef.current;
    setCopyingLink(true);
    try {
      await copyCurrentLink();
    } finally {
      if (seq === linkSeqRef.current) setCopyingLink(false);
    }

    async function copyCurrentLink() {
      const visitId = selectedIdRef.current;
      const epoch = visitEpochRef.current;
      setCleanerCopyStatus("");
      setManualCopy(null);
      const res = await loadCleanerLink(second);
      if (!isCurrentVisit(visitId, epoch) || ("error" in res && res.error === "stale")) return;
      if ("url" in res) {
        const copied = await copyText(res.url);
        if (!isCurrentVisit(visitId, epoch) || seq !== linkSeqRef.current) return;
        if (copied) {
          setCleanerCopyStatus(recipient ? `Link copied for ${recipient}. Send it privately.` : "Cleaner link copied.");
        } else {
          setManualCopy({ text: res.url, label: recipient ? `Private link for ${recipient}` : "Cleaner link — copy it manually:", owner: "cleaner" });
          setCleanerCopyStatus("Copy failed — copy the link manually below.");
        }
        return;
      }
      if (res.error === "visit_state_changed") {
        setCleanerCopyStatus("The assignment changed. Refresh the visit before copying any links.");
      } else if (res.error === "team_link_missing") {
        setCleanerCopyStatus("The two links couldn’t be verified. Refresh the visit before sharing.");
      } else if (res.error === "link_not_reusable") {
        setCleanerCopyStatus("This link can’t be re-fetched. Create a reusable access link below.");
      } else if (res.error === "link_expired") {
        setCleanerCopyStatus("This link has expired. Replace it below.");
      } else if (res.error === "reusable_unavailable") {
        setCleanerCopyStatus("Reusable links aren’t set up on the server yet. Create a new link below.");
      } else {
        setCleanerCopyStatus("Couldn’t load the link — try again.");
      }
    }
  };

  const toggleViewLink = async () => {
    const visitId = selectedIdRef.current;
    const epoch = visitEpochRef.current;
    if (viewLinkOpen) {
      setViewLinkOpen(false);
      return;
    }
    setViewLinkError("");
    const res = await loadCleanerLink();
    if (!isCurrentVisit(visitId, epoch) || ("error" in res && res.error === "stale")) return;
    if ("url" in res) {
      setViewLinkUrl(res.url);
      setViewLinkOpen(true);
    } else if (res.error === "link_not_reusable") {
      setViewLinkError("This link can’t be re-fetched. Create a reusable access link below.");
    } else if (res.error === "link_expired") {
      setViewLinkError("This link has expired. Replace it below.");
    } else {
      setViewLinkError("Couldn’t load the link — try again.");
    }
  };

  const copyClientLink = async () => {
    if (!selected) return;
    const visitId = selected.id;
    const epoch = visitEpochRef.current;
    setClientCopyStatus("");
    setManualCopy(null);
    let j: Awaited<ReturnType<typeof act>>;
    try { j = await act({ action: "client_link", booking_id: selected.booking_id }); }
    catch { if (isCurrentVisit(visitId, epoch)) setClientCopyStatus("Couldn’t load the client link — try again."); return; }
    if (!isCurrentVisit(visitId, epoch)) return;
    if (j.ok && typeof j["url"] === "string") {
      const url = j["url"] as string;
      const copied = await copyText(url);
      if (!isCurrentVisit(visitId, epoch)) return;
      if (copied) {
        // No persistent success notice: the copy control lives
        // in More actions, and the tap itself is the
        // confirmation. Failures still surface below.
        setClientCopyStatus("");
      } else {
        setManualCopy({ text: url, label: "Client link — copy it manually:", owner: "client" });
        setClientCopyStatus("Copy failed — copy the link manually below.");
      }
    } else {
      setClientCopyStatus("Couldn’t load the client link — try again.");
    }
  };

  const previewClientView = async () => {
    // Opens the client page in preview mode (preview_link mints a token
    // with preview: true): /visit and /report refuse every change for
    // it server-side (403 preview_read_only), and the pages hide the
    // action buttons. No approve, issue, cancel, reschedule or card
    // action can be taken from a preview.
    if (!selected) return;
    const visitId = selected.id;
    const epoch = visitEpochRef.current;
    let j: Awaited<ReturnType<typeof act>>;
    try { j = await act({ action: "preview_link", booking_id: selected.booking_id }); }
    catch { if (isCurrentVisit(visitId, epoch)) setActionMsg("Couldn't load the client preview — try again."); return; }
    if (!isCurrentVisit(visitId, epoch)) return;
    if (j.ok && typeof j["visit_url"] === "string") {
      window.open(j["visit_url"] as string, "_blank");
    } else {
      setActionMsg("Couldn't load the client preview — try again.");
    }
  };

  const replaceCleanerLink = async () => {
    if (!selected) return;
    const team = selected.cleaner_profile?.partner;
    if (selected.cleaner_link_issued && !(await askConfirm("Replace access link", team
      ? "Both current links will stop working. Send each cleaner their new private link."
      : "This will disable the previous link. Send the new link to your cleaner.", "Replace link"))) return;
    clearSharedLinks();
    const visitId = selected.id;
    const seq = linkSeqRef.current + 1;
    linkSeqRef.current = seq;
    void runAction("Replace access link", { action: "cleaner_link", booking_id: selected.booking_id, ...expectedTeam(selected) }, (j) => {
      if (!team && typeof j["url"] === "string") {
        noteLinkResult(visitId, j["url"] as string, seq);
        // Show the result at once, keyed by visit id, not by panel state.
        setViewLinkUrl(j["url"] as string);
        setViewLinkOpen(true);
      }
    });
  };

  // O-025: revoke the cleaner's access link without rotating it —
  // the API (revoke_cleaner_link) clears the stored token/issuance,
  // so the current link stops resolving at once. Destructive, so it
  // asks through askConfirm like every other dangerous owner action.
  // The panel keeps the last issued link in a session cache so a
  // legacy link can still be copied — clear it, or Copy would keep
  // serving the revoked URL after get_cleaner_link starts answering
  // link_not_reusable. runAction reloads the visit, so the panel then
  // shows "No access link yet" until a new one is created.
  const revokeCleanerLink = async () => {
    if (!selected) return;
    const team = selected.cleaner_profile?.partner;
    if (!(await askConfirm("Revoke cleaner link", team
      ? "Both cleaners will immediately lose access to the job, photos and checklist."
      : "This disables the cleaner's access link at once. The cleaner will no longer be able to open the job, photos or checklist. This cannot be undone — create a new link to restore access.", "Revoke link", true))) return;
    clearSharedLinks();
    void runAction("Revoke cleaner link", { action: "revoke_cleaner_link", booking_id: selected.booking_id, ...(team ? expectedTeam(selected) : {}) });
  };

  // Save the assigned cleaner's contact details. The name is read-only
  // here: assignments come from the directory by ID only, never from a
  // free-text name — sending the card's own name keeps the link and
  // updates just the phone/photo.
  const assignCleaner = () => {
    if (!selected || !selected.cleaner_name) return;
    if (formPhoto.trim() && !formPhoto.trim().startsWith("https://")) {
      setFormError("Photo URL must start with https://.");
      return;
    }
    setFormError("");
    const visitId = selected.id;
    const seq = linkSeqRef.current + 1;
    linkSeqRef.current = seq;
    void runAction("Save cleaner details", {
      action: "set_cleaner",
      booking_id: selected.booking_id,
      ...expectedTeam(selected),
      cleaner_name: selected.cleaner_name,
      cleaner_phone: formPhone.trim(),
      cleaner_photo: formPhoto.trim(),
    }, (j) => {
      if (!selected.cleaner_profile?.partner && typeof j["url"] === "string") {
        noteLinkResult(visitId, j["url"] as string, seq);
        setViewLinkUrl(j["url"] as string);
        setViewLinkOpen(true);
      }
      if (j["cleaner_profile_saved"] === false) {
        setActionMsg("Assign cleaner: done, but the phone/photo were NOT saved (the profile fields aren’t in the database yet).");
      }
      setCleanerEditing(false);
    });
  };

  const addRosterCleaner = async () => {
    if (!rosterName.trim()) {
      setRosterMsg("Enter the cleaner’s name.");
      return;
    }
    if (rosterPhoto.trim() && !rosterPhoto.trim().startsWith("https://")) {
      setRosterMsg("Photo URL must start with https://.");
      return;
    }
    const j = await act({
      action: "roster_add",
      cleaner_name: rosterName.trim(),
      cleaner_phone: rosterPhone.trim(),
      cleaner_photo: rosterPhoto.trim(),
    });
    if (j.ok) {
      setRosterMsg("Cleaner added to the directory.");
      setRosterName("");
      setRosterPhone("");
      setRosterPhoto("");
      void loadRoster();
    } else {
      setRosterMsg(`Couldn’t add the cleaner: ${j.error ?? "failed"}`);
    }
  };

  const saveRosterEdit = async () => {
    if (!editRosterId) return;
    if (!editRosterName.trim()) {
      setRosterMsg("Enter the cleaner’s name.");
      return;
    }
    if (editRosterPhoto.trim() && !editRosterPhoto.trim().startsWith("https://")) {
      setRosterMsg("Photo URL must start with https://.");
      return;
    }
    const j = await act({
      action: "roster_update",
      cleaner_id: editRosterId,
      cleaner_name: editRosterName.trim(),
      cleaner_phone: editRosterPhone.trim(),
      cleaner_photo: editRosterPhoto.trim(),
      active: editRosterActive,
    });
    if (j.ok) {
      setRosterMsg("Cleaner updated.");
      setEditRosterId(null);
      void loadRoster();
    } else {
      setRosterMsg(`Couldn’t update the cleaner: ${j.error ?? "failed"}`);
    }
  };

  const toggleRosterActive = async (c: RosterCleaner) => {
    const j = await act({ action: "roster_update", cleaner_id: c.id, active: !c.active });
    if (j.ok) {
      setRosterMsg(c.active ? `${c.name} deactivated — no longer assignable.` : `${c.name} activated.`);
      void loadRoster();
    } else {
      setRosterMsg(`Couldn’t change the cleaner: ${j.error ?? "failed"}`);
    }
  };

  const importRosterCsv = async () => {
    if (!rosterCsv.trim()) {
      setRosterCsvMsg("Paste the list first (name, phone, photo URL, active).");
      return;
    }
    const j = await act({ action: "roster_import", csv: rosterCsv });
    if (j.ok) {
      const errs = Array.isArray(j["errors"]) ? (j["errors"] as { line: number; error: string }[]) : [];
      setRosterCsvMsg(
        `Imported ${String(j["imported"] ?? 0)} cleaner(s).` +
        (errs.length > 0 ? ` Skipped ${errs.length} line(s): ${errs.map((e) => `line ${e.line || "?"} (${e.error})`).join(", ")}.` : ""),
      );
      setRosterCsv("");
      void loadRoster();
    } else {
      setRosterCsvMsg(`Import failed: ${j.error ?? "failed"}`);
    }
  };

  if (!token && verifyingLogin) {
    return (
      <div className="page-shell min-h-screen bg-background px-4 pb-16">
        <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
        <div className="max-w-sm mx-auto text-center">
          <h1 className="font-heading text-3xl font-bold mb-4">Owner view</h1>
          <p className="text-sm text-muted-foreground" role="status">Verifying your login link…</p>
        </div>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="page-shell min-h-screen bg-background px-4 pb-16">
        <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
        <div className="max-w-sm mx-auto text-center">
          <h1 className="font-heading text-3xl font-bold mb-4">Owner view</h1>
          <p className="text-sm text-muted-foreground mb-4">{requestedVisitId ? "Sign in to open this request." : "This browser remembers you for 30 days. For your first sign-in, use your owner email."}</p>
          {error && <p className="text-sm text-destructive mb-3" role="alert">{error}</p>}
          <OwnerPasskey onSignIn={rememberSession} />
          <Button
            variant="hero"
            className="w-full"
            disabled={linkStatus === "sending"}
            onClick={async () => {
              setLinkStatus("sending");
              try {
                const r = await fetch("/api/owner-auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "send", visit: requestedVisitId }) });
                const j = await r.json();
                if (r.ok && j?.ok) {
                  setLinkStatus("sent");
                  return;
                }
              } catch { /* Show the retry message below. */ }
              setLinkStatus("failed");
            }}
          >
            {linkStatus === "sending" ? "Sending sign-in link…" : "Send login link to my email"}
          </Button>
          {linkStatus === "sent" && <p className="text-sm mt-3" role="status">Check the owner inbox for a login link. If you requested one in the last 5 minutes, use that email and reopen your request.</p>}
          {linkStatus === "failed" && <p className="text-sm text-destructive mt-3" role="alert">We couldn’t send the sign-in link. Please try again in a few minutes.</p>}
        </div>
      </div>
    );
  }


  if (requestedVisitId && !selected) {
    return (
      <main className="page-shell min-h-screen bg-background px-4 pb-16">
        <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
        <div className="max-w-sm mx-auto">
          <h1 className="font-heading text-3xl font-bold mb-4">Cleaning request</h1>
          {linkedError ? <p role="alert">{linkedError}</p> : <p role="status">Opening your request…</p>}
          {linkedError && <Button className="mt-4 mr-3" onClick={() => setLinkAttempt(n => n + 1)}>Try again</Button>}
          <Button variant="outline" className="mt-4" onClick={() => { clearRequestedVisit(); setFilter("all"); }}>Back to all visits</Button>
        </div>
      </main>
    );
  }

  const waitingForCard = (v: Visit): boolean => !v.card_confirmed && v.status === "requested" && Boolean(v.amount_cents);
  // The history and search still show each visit; an unfinished ordinary
  // card step is not a dispatch instruction.
  const rowNextAction = (v: Visit): string => (topQueueAction(v)?.label
    ?? (waitingForCard(v) ? "Waiting for the customer to save their card" : nextActionFor(v, Boolean(v.payment_failed))));

  // The list and every filter read through this so "Hide test bookings"
  // hides test rows everywhere at once.
  const listedVisits = hideTest ? visits.filter((v) => !v.is_test) : visits;

  // Task-centered filters — one list, no duplicated queues. "Needs
  // attention" is the shared attentionItems rule (plus bounced reports,
  // which need a re-send); "Upcoming" is the active pipeline.
  const actionQueue = listedVisits.flatMap((visit) => {
    const action = topQueueAction(visit);
    return action ? [{ visit, action }] : [];
  }).sort((a, b) => a.action.order - b.action.order
    || (a.action.order === 0 ? String(b.visit.issue_opened_at ?? "").localeCompare(String(a.visit.issue_opened_at ?? "")) : 0));
  const queuedIds = new Set(actionQueue.map(({ visit }) => visit.id));
  const isAttention = (v: Visit): boolean => queuedIds.has(v.id);
  // Keep unanswered issues in front even after payment. Each active
  // visit appears once, either in the action queue or in the list below.
  const showActive = filter === "active" && !searchQuery.trim();
  const showQueue = showActive || (filter === "attention" && !searchQuery.trim());
  const waitingVisits = listedVisits.filter(v => !isClosedVisit(v) && !isAttention(v));
  const filterCounts: Record<OwnerFilter, number> = {
    active: actionQueue.length + waitingVisits.length,
    attention: actionQueue.length,
    upcoming: listedVisits.filter((v) => !isClosedVisit(v) && !isPastUnfinishedVisit(v)).length,
    past: listedVisits.filter((v) => isPastUnfinishedVisit(v)).length,
    completed: listedVisits.filter((v) => v.status === "paid" || v.status === "refunded").length,
    cancelled: listedVisits.filter((v) => v.status === "cancelled").length,
    all: listedVisits.length,
  };
  const FILTERS: { key: OwnerFilter; label: string; empty: string }[] = [
    { key: "active", label: "Active", empty: "No active visits." },
    { key: "attention", label: "Needs attention", empty: "Nothing needs attention right now." },
    { key: "upcoming", label: "Upcoming", empty: "No upcoming visits." },
    { key: "past", label: "Past dates to review", empty: "No unfinished visits with past dates." },
    { key: "completed", label: "Completed", empty: "No completed visits yet." },
    { key: "cancelled", label: "Cancelled", empty: "No cancelled visits." },
    { key: "all", label: "All visits", empty: "No visits yet." },
  ];
  const quickFilter = (key: OwnerFilter) => key === "active" || key === "attention" || key === "all";
  const searchActive = Boolean(searchQuery.trim());
  const filterButton = (f: typeof FILTERS[number]) => {
    const active = !searchActive && filter === f.key;
    return (
      <button key={f.key} type="button" aria-pressed={active}
        onClick={() => {
          setSearchQuery("");
          setFilter(f.key);
          if (filtersOpen && !quickFilter(f.key)) filtersButton.current?.focus();
          setFiltersOpen(false);
        }}
        className={`min-h-11 min-w-0 rounded-lg border px-1 py-1 text-sm font-semibold sm:px-2 ${active ? "border-sage-foreground bg-sage-foreground text-white" : "border-border bg-card"}`}>
        {f.label} ({filterCounts[f.key]})
      </button>
    );
  };
  const filteredVisits = showActive ? waitingVisits : listedVisits.filter((v) => {
    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      // N9: search covers client name, email, phone, address, booking id,
      // cleaner name and amount (formatted "$1.49" and raw cents "149").
      const hay = `${v.client_name ?? ""} ${v.client_email ?? ""} ${v.client_phone ?? ""} ${v.address ?? ""} ${v.booking_id ?? ""} ${v.cleaner_name ?? ""} ${money(v.amount_cents)} ${v.amount_cents ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
      // MB-27 / live-run #6: a search searches every loaded visit —
      // never only the visits inside the active filter.
      return true;
    }
    if (filter === "all") return true;
    if (filter === "cancelled") return v.status === "cancelled";
    if (filter === "completed") return v.status === "paid" || v.status === "refunded";
    if (filter === "past") return isPastUnfinishedVisit(v);
    if (filter === "upcoming") return !isClosedVisit(v) && !isPastUnfinishedVisit(v);
    return isAttention(v);
  });

  // TASK 1 (fix6): the open-issues queue — every visit with an open
  // dispute, newest first. Reads the list endpoint's batched fields.
  const openIssues = [...listedVisits]
    .filter((v) => v.issue_open)
    .sort((a, b) => String(b.issue_opened_at ?? "").localeCompare(String(a.issue_opened_at ?? "")));

  return (
    <div className="min-h-screen bg-background page-shell">
      <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
      <div className="mx-auto max-w-2xl px-4 pb-6 pt-3 [overflow-wrap:anywhere]">
        <div hidden={!!selected}>
          <div className="mb-3 flex flex-wrap items-center gap-1 sm:gap-3">
            <h1 className="mr-auto font-heading text-2xl font-bold sm:text-3xl">Visits</h1>
            <OwnerPromoCode headers={headers} />
            <Button variant="ghost" size="icon" aria-label="Owner tools" title="Owner tools"
              className="size-11" aria-expanded={toolsOpen} aria-controls="owner-tools"
              onClick={() => setToolsOpen(open => !open)}><Ellipsis /></Button>
          </div>
          <div id="owner-tools" hidden={!toolsOpen} className="mb-4 rounded-xl border border-border p-3">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="font-semibold">Owner tools</h2>
              <button type="button" className="min-h-11 px-2 text-sm underline" onClick={clearSession}>Sign out</button>
            </div>
            {!selected && <OwnerQuoteInvite headers={headers} />}
            <details
              className="mb-5 rounded-xl border border-border bg-card p-4"
              onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && !rosterLoaded) void loadRoster(); }}
            >
              <summary className="font-semibold cursor-pointer">Cleaners — directory</summary>
              <p className="text-sm text-muted-foreground mt-2">
                Only people you add here can be assigned to visits. Candidates from Indeed are added by hand
                or by pasting their exported list below — there is no automatic sync.
              </p>
              {roster.length === 0 ? (
                rosterLoaded ? (
                  <p className="text-sm text-muted-foreground mt-2">No cleaners in the directory yet.</p>
                ) : (
                  <p className="text-sm text-muted-foreground mt-2">Loading cleaners…</p>
                )
              ) : (
                <ul className="space-y-2 mt-3">
                  {roster.map((c) => (
                    <li key={c.id} className="rounded-lg border border-border p-3">
                      {editRosterId === c.id ? (
                        <div className="space-y-2">
                          <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" value={editRosterName} onChange={(e) => setEditRosterName(e.target.value)} placeholder="Name" />
                          <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" value={editRosterPhone} onChange={(e) => setEditRosterPhone(e.target.value)} placeholder="Phone — optional" />
                          <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" value={editRosterPhoto} onChange={(e) => setEditRosterPhoto(e.target.value)} placeholder="Photo URL — optional (https://)" />
                          <label className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={editRosterActive} onChange={(e) => setEditRosterActive(e.target.checked)} /> Active (assignable)
                          </label>
                          <div className="flex flex-wrap gap-2">
                            <Button variant="hero" size="sm" onClick={() => void saveRosterEdit()}>Save</Button>
                            <Button variant="outline" size="sm" onClick={() => setEditRosterId(null)}>Cancel</Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{c.name}</span>
                          {c.phone && <span className="text-sm">{c.phone}</span>}
                          <span className={`text-xs px-2 py-0.5 rounded ${c.active ? "bg-green-100 text-green-900" : "bg-muted text-muted-foreground"}`}>{c.active ? "Active" : "Inactive"}</span>
                          <span className="ml-auto flex gap-2">
                            <Button variant="outline" size="sm" onClick={() => { setEditRosterId(c.id); setEditRosterName(c.name); setEditRosterPhone(c.phone ?? ""); setEditRosterPhoto(c.photo_url ?? ""); setEditRosterActive(c.active); }}>Edit</Button>
                            <Button variant="outline" size="sm" onClick={() => void toggleRosterActive(c)}>{c.active ? "Deactivate" : "Activate"}</Button>
                          </span>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="space-y-2 mt-4">
                <p className="text-sm font-medium">Add a cleaner</p>
                <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder="Name" value={rosterName} onChange={(e) => setRosterName(e.target.value)} />
                <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder="Phone — optional" value={rosterPhone} onChange={(e) => setRosterPhone(e.target.value)} />
                <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder="Photo URL — optional (https://)" value={rosterPhoto} onChange={(e) => setRosterPhoto(e.target.value)} />
                <Button variant="hero" size="sm" onClick={() => void addRosterCleaner()}>Add cleaner</Button>
              </div>
              <div className="space-y-2 mt-4">
                <p className="text-sm font-medium">Import a list (Indeed export or spreadsheet)</p>
                <p className="text-xs text-muted-foreground">One cleaner per line: name, phone, photo URL, active. A header row starting with “name” is skipped.</p>
                <textarea rows={4} className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder={"Chenika Williams, 7705550100, https://…, yes\nTaylor Allen, 7705550101, , yes"} value={rosterCsv} onChange={(e) => setRosterCsv(e.target.value)} />
                <Button variant="outline" size="sm" onClick={() => void importRosterCsv()}>Import list</Button>
                {rosterCsvMsg && <p className="text-sm" role="status">{rosterCsvMsg}</p>}
              </div>
              {rosterMsg && <p className="text-sm mt-3" role="status">{rosterMsg}</p>}
            </details>
            <div className="flex flex-wrap items-center justify-between gap-2">
              {!selected?.checklist?.email_only && !selected?.cleaner_profile?.partner && <VisitGuide />}
              <OwnerPasskey key={token} session={token} onSignIn={rememberSession} />
            </div>
          </div>
        </div>
        {error && <p className="text-sm text-destructive mb-3" role="alert">{error}</p>}
        {smsUnavailable && <p role="status" className="mb-3 text-sm">Text delivery status is unavailable. Check your Quo inbox and refresh this page.</p>}
        {loading && visits.length > 0 && <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />}
        <div>
          <div hidden={!!selected}>
            <div className="mb-3 flex gap-2">
              <input type="search" aria-label="Search visits" placeholder="Search visits…"
                className="min-h-11 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-base"
                value={searchQuery} onChange={e => setSearchQuery(e.target.value)} />
              <button type="button" ref={filtersButton} className="min-h-11 rounded-lg border border-border bg-card px-3 font-semibold text-primary"
                aria-expanded={filtersOpen} aria-controls="visit-filters" onClick={() => setFiltersOpen(open => !open)}>
                Filters <span aria-hidden="true">{filtersOpen ? "−" : "+"}</span>
              </button>
              <Button variant="outline" size="icon" aria-label="Refresh" title="Refresh" className="size-11 shrink-0" onClick={() => void loadList()}>
                <RefreshCw className="size-4" />
              </Button>
            </div>
            <div id="visit-filters" hidden={!filtersOpen} className="mb-3 rounded-xl border border-border bg-card p-2">
              {(!loading || visits.length > 0) && (
                <div className="grid gap-2 sm:grid-cols-3">{FILTERS.filter(f => !quickFilter(f.key)).map(filterButton)}</div>
              )}
              <label className="flex min-h-11 items-center gap-2 px-1 text-sm">
                <input type="checkbox" className="size-5" checked={hideTest} onChange={e => setHideTestPersist(e.target.checked)} />
                Hide test bookings
              </label>
            </div>
            {loading && visits.length === 0 ? (
              <p className="text-sm text-muted-foreground mb-4" role="status">Loading visits…</p>
            ) : (
              <div className="mb-3 grid grid-cols-[1fr_1.35fr_1fr] gap-1.5 sm:gap-2" role="group" aria-label="Filter visits">
                {FILTERS.filter(f => quickFilter(f.key)).map(filterButton)}
              </div>
            )}
            {searchActive ? (
              <div className="flex items-center justify-between gap-2 text-sm">
                <span>Searching all visits{hideTest ? " except test bookings" : ""}</span>
                <button type="button" className="min-h-11 font-semibold underline" onClick={() => setSearchQuery("")}>Clear search</button>
              </div>
            ) : !filtersOpen && (
              <div className="flex flex-wrap justify-between gap-1 text-sm">
                {!quickFilter(filter) && <p className="mb-2 font-semibold">{FILTERS.find(f => f.key === filter)?.label} ({filterCounts[filter]})</p>}
                {hideTest && <p className="mb-2 text-muted-foreground">Test bookings hidden</p>}
              </div>
            )}

          {showQueue && (!loading || visits.length > 0) && (!error || visits.length > 0) && (
            <section className={showActive && !actionQueue.length ? "mb-3" : "mb-5 rounded-xl border border-border bg-card p-4"} aria-labelledby="owner-action-queue">
              <h2 id="owner-action-queue" className={showActive && !actionQueue.length ? "sr-only" : "font-heading text-xl font-bold"}>What needs your attention</h2>
                {actionQueue.length > 0 && <p className="text-sm text-muted-foreground">Arrival windows use Atlanta time.</p>}
              {actionQueue.length === 0 ? (
                <div>
                  <p className="mt-2 text-sm text-muted-foreground">No action needed in the visits shown.</p>
                  {!showActive && visits.length > 0 && <Button variant="outline" className="mt-3" onClick={() => { setFilter("all"); setHideTestPersist(false); }}>
                    Show all visits ({visits.length}{nextOffset !== null ? "+" : ""})
                  </Button>}
                </div>
              ) : (
                <ul className="mt-3 divide-y divide-border">
                  {actionQueue.map(({ visit, action }, index) => (
                    <li key={visit.id} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <p className="font-semibold">{visit.client_name ?? "Visit"}{visit.is_test && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">TEST</span>}</p>
                        <p className="mt-1 text-sm font-medium text-sage-foreground">
                          {!visit.visit_confirmed && visit.visit_date ? "Requested · " : ""}{fmtVisitDate(visit.visit_date)}
                          {visit.window && <> · {formatArrivalWindow(visit.window)}</>}
                        </p>
                        <p className="mt-1 break-words text-sm">{action.reason}</p>
                      </div>
                      <Button variant={index === 0 ? "default" : "outline"} className="w-full sm:w-44 sm:shrink-0" aria-label={`${action.label}: ${visit.client_name ?? "visit"}`} onClick={() => {
                        if (requestedVisitId && requestedVisitId !== visit.id) clearRequestedVisit();
                        void openVisit(visit, action.focus === "schedule" && !visit.visit_confirmed && !visit.proposed_pending ? "summary" : action.focus);
                      }}>{action.label}</Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {!showQueue && !searchQuery.trim() && openIssues.length > 0 && (
            <section className="mb-5 rounded-xl border border-red-200 bg-red-50 p-4" aria-label="Open issues">
              <details>
              <summary className="cursor-pointer text-red-900"><h2 className="inline font-heading text-lg font-bold">Open issues ({openIssues.length})</h2></summary>
              <p className="text-sm text-red-900 mt-1">
                Automatic charging is blocked for these visits and never resumes on its own — the client must approve again to pay, or you waive the charge. For visits already paid, decide on a re-clean or a refund instead — there is nothing more to charge.
              </p>
              <ul className="mt-3 space-y-3">
                {openIssues.map((v) => (
                  <li key={v.id} className="rounded-lg border border-red-200 bg-card p-3">
                    <button type="button" className="w-full text-left" onClick={() => { if (requestedVisitId && requestedVisitId !== v.id) clearRequestedVisit(); void openVisit(v); }}>
                      <span className="font-semibold">{v.client_name ?? "—"}</span>
                      <span className="text-sm text-muted-foreground"> · {money(v.amount_cents)}</span>
                      <span className="block text-sm mt-1">
                        {v.issue_room ? `${v.issue_room}: ` : ""}{v.issue_reason || "no details given"}
                      </span>
                      <span className="block text-xs text-muted-foreground mt-1">
                        Opened {v.issue_opened_at ? new Date(v.issue_opened_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—"}
                        {timeAgo(v.issue_opened_at) ? ` · ${timeAgo(v.issue_opened_at)}` : ""}
                        {` · ${v.issue_decision ? (ISSUE_DECISION_LABEL[v.issue_decision.decision] ?? v.issue_decision.decision) : "Awaiting your decision"}`}
                        {/* Cabinets audit (fix 2): the photo count is
                            the report's, not the complaint's — label
                            both, so "22 photos" never reads as evidence
                            the client sent. */}
                        {` · Cleaning report: ${v.photo_count ?? 0} photo${v.photo_count === 1 ? "" : "s"}`}
                        {typeof v.issue_photo_count === "number" && (v.issue_photo_count === 0
                          ? " · Issue attachments: none"
                          : ` · Issue attachments: ${v.issue_photo_count} photo${v.issue_photo_count === 1 ? "" : "s"}`)}
                      </span>
                      {v.status === "paid" && (
                        <span className="block text-sm mt-1 font-semibold">Paid — payment is complete. Decide on a re-clean or a refund.</span>
                      )}
                      {v.issue_decision?.resolution ? (
                        <span className="block text-sm mt-1">Your decision: {v.issue_decision.resolution}</span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
              </details>
            </section>
          )}
          <div className="space-y-2">
            {(!showQueue || (showActive && !selected)) && filteredVisits.map((v) => (
              <button
                key={v.id}
                type="button"
                className={`w-full text-left rounded-xl border bg-card p-4 hover:border-primary ${selected?.id === v.id ? "border-primary ring-1 ring-primary" : "border-border"}`}
                onClick={() => { if (requestedVisitId && requestedVisitId !== v.id) clearRequestedVisit(); void openVisit(v); }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{v.client_name ?? "—"}</span>
                  {v.is_test && <span className="text-xs bg-amber-100 text-amber-900 px-1.5 py-0.5 rounded">TEST</span>}
                  <span className="text-sm text-muted-foreground">{`${fmtVisitDate(v.visit_date)}${v.window ? ` ${formatArrivalWindow(v.window)}` : ""} · ${money(v.amount_cents)}`} {v.is_test && <span className="text-xs bg-amber-100 text-amber-900 px-1.5 py-0.5 rounded">test price</span>}</span>
                </div>
                <div className="text-sm font-medium mt-1">Next: {rowNextAction(v)}</div>
                <div className="flex flex-wrap gap-1.5 mt-2 text-xs">
                  <span className="bg-muted px-2 py-0.5 rounded">Visit: {visitBadgeLabel(v.status, v.report_status)}</span>
                  {v.cleaner_name
                    ? <span className="bg-sky-100 text-sky-900 px-2 py-0.5 rounded">cleaner: {v.cleaner_name}</span>
                    : <span className="bg-amber-100 text-amber-900 px-2 py-0.5 rounded">Needs a cleaner</span>}
                  {/* History is explicit; live card details load on opening. */}
                  {v.card_confirmed
                    ? <span className="bg-emerald-100 text-emerald-900 px-2 py-0.5 rounded">Card saved at booking</span>
                    : <span className="bg-muted text-muted-foreground px-2 py-0.5 rounded">No card</span>}
                  {v.issue_open && <span className="bg-red-100 text-red-900 px-2 py-0.5 rounded">Issue open</span>}
                </div>
              </button>
            ))}
            {nextOffset !== null && <Button variant="outline" className="w-full mt-4" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? "Loading…" : "Load older visits"}</Button>}
            {!showQueue && filteredVisits.length === 0 && !loading && !error && (
              <div>
                {searchQuery.trim() ? (
                  <>
                    <p className="text-muted-foreground text-sm">
                      {loadingAll
                        ? "Searching all visits…"
                        : nextOffset !== null
                          ? `No visits match “${searchQuery.trim()}” — try loading older visits.`
                          : `No visits match “${searchQuery.trim()}”.`}
                    </p>
                    {!loadingAll && nextOffset !== null && (
                      <Button variant="outline" className="mt-3" disabled={loadingMore} onClick={() => void loadMore()}>
                        {loadingMore ? "Loading…" : "Load older visits"}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    <p className="text-muted-foreground text-sm">
                      {filter === "all"
                        ? (visits.length === 0 ? "No visits in the database yet." : "No non-test visits — uncheck “Hide test bookings” to see them.")
                        : FILTERS.find((f) => f.key === filter)?.empty}
                    </p>
                    {(filter !== "all" || hideTest) && visits.length > 0 && (
                      <Button variant="outline" className="mt-3" onClick={() => { setFilter("all"); setHideTestPersist(false); }}>
                        Show all visits ({visits.length}{nextOffset !== null ? "+" : ""})
                      </Button>
                    )}
                    {filter === "all" && visits.length === 0 && (
                      <Button variant="outline" className="mt-3" asChild>
                        <a href="/quote">Create a visit</a>
                      </Button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {selected && (() => {
          if (!selected) return null;
          const v = selected;
          // O3: the server computes payment_failed from the journal
          // (latest failure vs later success + paid row). OR-ing in any
          // historical event or the shared Stripe state here used to
          // resurrect cleared failures.
          const paymentFailed = Boolean(v.payment_failed);
          // O1: show the open problem itself (room + reason), not just
          // the "Resolve" button: the latest issue_opened event with no
          // later issue_resolved.
          const openIssue = (() => {
            const byTimeDesc = [...events].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
            // MA-04: a post-payment complaint opens with postpay_issue,
            // not issue_opened — the detail panel must show its words
            // too, or a paid visit's open issue renders with no reason.
            const opened = byTimeDesc.find((e) => e.event === "issue_opened" || e.event === "postpay_issue");
            if (!opened) return null;
            const resolved = byTimeDesc.find((e) => e.event === "issue_resolved");
            if (resolved && resolved.created_at >= opened.created_at) return null;
            return opened;
          })();
          // TASK 1 (fix6): the latest owner decision on this issue,
          // from the journal — the detail panel renders its state
          // from this, and offers a re-notification for it.
          const latestDecision = (() => {
            const byTimeDesc = [...events].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
            const d = byTimeDesc.find((e) => e.event === "issue_decision");
            if (!d || typeof d.detail?.["decision"] !== "string") return null;
            return {
              decision: d.detail["decision"] as string,
              resolution: typeof d.detail?.["resolution"] === "string" ? (d.detail["resolution"] as string) : "",
              decided_at: d.created_at,
            };
          })();
          const scopeReview = !v.visit_confirmed && !v.issue_open && events.some((event) => event.event === "scope_review");
          const alert = ownerAlert(v);
          const dispatch = activeDispatch(v);
          const declined = dispatch?.answer === "declined";
          const partner = v.cleaner_profile?.partner;
          const soloReturn = leadOnly(v);
          const lead = v.cleaner_profile?.lead_name || v.cleaner_name || "Entry contact";
          const activePair = (first: string, second: string) => Boolean(first && first !== second &&
            (!declined || (v.cleaner_id !== first && v.cleaner_id !== second)) &&
            roster.some(r => r.active && r.id === first) && (!second || roster.some(r => r.active && r.id === second)));
          // Include both assignments without duplicating the visit in the owner queue.
          const schedule = visits.flatMap(row => row.cleaner_profile?.partner
            ? [row, { ...row, cleaner_id: row.cleaner_profile.partner.id }] : [row]);
          const backups = declined && rosterLoaded && !rosterFailed
            ? roster.filter(r => r.active && r.id !== v.cleaner_id && r.id !== partner?.id && (v.cleaner_id || r.name !== v.cleaner_name)
              && !cleanerOverlap(schedule, v, r.id)).slice(0, 3)
            : [];
          const nextAction = alert?.next ?? (scopeReview
            ? "Review the requested scope before confirming"
            : !v.card_confirmed && cardMethod !== "saved" && v.status === "requested" && v.amount_cents
              ? "Waiting for the customer to save their card"
              : nextActionFor(v, paymentFailed));
          const assigned = Boolean(v.cleaner_name);
          const isTerminal = isClosedVisit(v);
          const phone = v.cleaner_profile?.phone ?? null;
          const photo = v.cleaner_profile?.photo ?? null;
          const linkIssued = Boolean(v.cleaner_link_issued);
          const linkActive = Boolean(v.cleaner_link_active);
          const linkReusable = Boolean(v.cleaner_link_reusable);
          const rooms = v.checklist?.rooms ?? [];
          const noWork = allRoomsSkipped(rooms);
          const workReview = teamReviewRooms(v.checklist);
          const manualOnly = teamApprovalOnly(v.checklist);
          const scheduleLocked = cleaningStarted(v) || reportSubmitted(v) || v.report_status === "sent" || !!v.report_sent_at;
          // Cabinets audit (fix 2): report photos vs the client's own
          // complaint attachments — labelled separately in the Report
          // block so a count never reads as the other kind.
          const reportPhotoCount = photos.filter((p) => p.kind !== "client").length;
          // Keep exceptions visible even when the scheduled work has not started.
          const routineVisit = ["requested", "confirmed"].includes(v.status)
            && ["", "none"].includes(v.report_status ?? "") && !v.issue_open && !v.issue_ever
            && !v.cleaner_concern_open && !v.checklist?.concerns?.length && !photos.length
            && !v.report_bounced && !paymentFailed && !v.payment_requires_action
            && !v.charge_waived && !v.paid_at && !isPastUnfinishedVisit(v);
          const issuePhotoCount = photos.filter((p) => p.kind === "client").length;
          // Cabinets audit (fix 5): the flat display order for the
          // lightbox Previous / Next — built exactly like the grid
          // below (room order, before before after), so the counter
          // matches what the owner sees.
          const flatOwnerPhotos = Object.entries(
            photos.reduce<Record<string, Photo[]>>((acc, ph) => {
              (acc[ph.room] ??= []).push(ph);
              return acc;
            }, {}),
          ).flatMap(([, items]) =>
            [...items]
              .sort((a, b) => (a.kind === "before" ? 0 : 1) - (b.kind === "before" ? 0 : 1))
              .filter((p) => p.url)
              .map((p) => ({ src: p.url as string, alt: `${p.room} ${p.kind}` })),
          );
          // C4: the 24h auto-charge deadline — computed server-side
          // (/api/owner, max of visit-date start NY and report_sent_at
          // + 24h), the same value /api/report returns to the client.
          // Shown only while a charge could still happen (report sent,
          // no open issue, not bounced, not terminal). Extension bug
          // #1: the old client-side report_sent_at + 24h told the
          // owner (and, via /api/report, the client) the charge would
          // fire days before a future visit date. The server is the
          // single source of truth — no client-side fallback, so a
          // missing value shows nothing rather than a wrong date.
          const autoChargeAt = !manualOnly && v.report_status === "sent" && v.report_sent_at && !v.issue_open && !v.issue_ever && !v.charge_waived && !v.report_bounced && !isTerminal && !paymentFailed
            ? (v.auto_charge_deadline ?? null)
            : null;
          // Cancel gating — mirrors the server owner_cancel rule
          // exactly: the server refuses with 409 when the visit
          // is already cancelled/paid, or when the report was
          // already sent (report_status === "sent" or
          // report_sent_at set). A submitted (not yet sent)
          // report does NOT block a cancel.
          const canCancel = !isTerminal && !scheduleLocked;

          // Load the current link, then run fn with it; failures surface
          // in the cleaner status line (never a false "Copied").
          const withLink = async (fn: (url: string) => void) => {
            const epoch = visitEpochRef.current;
            const res = await loadCleanerLink();
            if (!isCurrentVisit(v.id, epoch) || ("error" in res && res.error === "stale")) return;
            if ("url" in res) fn(res.url);
            else if (res.error === "link_not_reusable") setCleanerCopyStatus("This link can’t be re-fetched. Create a reusable access link below.");
            else if (res.error === "link_expired") setCleanerCopyStatus("This link has expired. Replace it below.");
            else setCleanerCopyStatus("Couldn’t load the link — try again.");
          };

          const openEditDetails = () => {
            setFormPhone(phone ?? "");
            setFormPhoto(photo ?? "");
            setFormError("");
            setCleanerEditing(true);
          };

          return (
            <div key={v.id}>
              <button type="button" className="text-sm font-semibold min-h-11 mb-1 text-primary" onClick={() => { clearRequestedVisit(); scrolledIdRef.current = null; selectedIdRef.current = null; visitEpochRef.current++; setSelected(null); window.scrollTo({ top: 0 }); }}>
                ← Back to visits
              </button>
              {/* Action feedback lives here, at the top of the detail —
                  not only at the page bottom: on a phone the result of a
                  tap must be visible where the tap happened. */}
              {actionMsg && <p className="text-sm mb-3" role="status">{actionMsg}</p>}

              {/* Tell the cleaner — a cancelled or moved visit: the
                  cleaner only finds out by opening their link, so offer
                  the ready message here, reusing the share buttons. */}
              {tellCleaner && v.cleaner_name && (
                <div className="rounded-xl border border-amber-500/60 bg-amber-50 p-4 mb-3" role="status">
                  <p className="text-sm font-semibold mb-1">{partner ? "Tell both cleaners" : "Tell the cleaner"}</p>
                  <p className="text-sm text-muted-foreground mb-2">
                    {partner ? "Send the update to each cleaner separately before they leave. The contact buttons reach the entry contact only."
                      : tellCleaner.kind === "cancelled"
                      ? "The cleaner only finds out by opening their link. Send them this message so they don't travel for nothing."
                      : "The cleaner only finds out by opening their link. Send them this message so they don't travel on the old date."}
                  </p>
                  <textarea readOnly rows={3} className="w-full text-sm bg-background rounded p-2 mb-2" value={cleanerChangeMessage(tellCleaner.kind, tellCleaner.date, tellCleaner.altDate)} aria-label="Message for the cleaner" />
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => openShare("wa", cleanerChangeMessage(tellCleaner.kind, tellCleaner.date, tellCleaner.altDate), phone)}>
                      WhatsApp
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => openShare("sms", cleanerChangeMessage(tellCleaner.kind, tellCleaner.date, tellCleaner.altDate), phone)}>
                      SMS
                    </Button>
                    <Button variant="outline" size="sm" onClick={async () => {
                      const copied = await copyText(cleanerChangeMessage(tellCleaner.kind, tellCleaner.date, tellCleaner.altDate));
                      if (copied) setCleanerCopyStatus("Cleaner message copied.");
                      else setManualCopy({ text: cleanerChangeMessage(tellCleaner.kind, tellCleaner.date, tellCleaner.altDate), label: "Message — copy it manually:", owner: "cleaner" });
                    }}>
                      Copy message
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setTellCleaner(null)}>
                      Dismiss
                    </Button>
                  </div>
                  {cleanerCopyStatus && <p className="text-sm mt-1" role="status">{cleanerCopyStatus}</p>}
                </div>
              )}

              {/* A. Summary */}
              <section id="block-summary" tabIndex={-1} className="rounded-xl border border-border bg-card p-4 mb-4 scroll-mt-28">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h1 id="owner-detail-title" tabIndex={-1} className="font-heading text-2xl font-bold outline-none">{v.client_name ?? "—"}</h1>
                  <div className="flex gap-2 items-center">
                    {v.is_test && <span className="rounded bg-amber-100 px-2 py-1 text-xs font-bold text-amber-900">TEST</span>}
                    <span aria-label="Visit status" className="rounded-full bg-sage px-3 py-1 text-sm font-semibold text-sage-foreground">{visitBadgeLabel(v.status, v.report_status)}</span>
                  </div>
                </div>
                <p className="mt-1">{v.service ?? "Cleaning"} · <strong>{money(v.amount_cents)}</strong></p>
                {v.entry_changed_after_start && v.report_status === "draft" && <p role="alert" className="mt-3 rounded-lg bg-amber-50 p-3 font-semibold text-amber-950">Home entry changed after cleaning started. Contact the cleaner handling entry now to check the exit and lock-up plan. Do not share a code by text or email.</p>}
                {v.entry_status_stale && !scheduleLocked && <p role="alert" className="mt-3 rounded-lg bg-amber-50 p-3 font-semibold text-amber-950">Couldn’t verify access. Refresh the visit before anyone travels.</p>}
                {!v.entry_status_stale && v.checklist?.email_only && !isTerminal && (!scheduleLocked || v.reclean_status === "scheduled") &&
                  <OwnerEmailAccess key={[v.id, v.updated_at, v.visit_date, v.window, v.cleaner_id, partner?.id].join("|")}
                    visit={v} headers={headers} busy={!!acting} refresh={refreshSelected} />}
                {v.checklist?.visit_priority && <p className="mt-1 font-semibold text-sage-foreground">Client priority: {priorityNames[v.checklist.visit_priority]}{v.checklist.priority_reviewed && " · Reviewed by cleaner"}</p>}
                <dl className="my-3 space-y-3">
                  <div className="rounded-lg bg-muted px-3 py-2">
                    <dt className="flex items-center gap-2 text-sm font-medium"><MapPin size={16} aria-hidden="true" />Service address</dt>
                    <dd className="text-lg font-semibold">{v.address?.trim() || "Address missing"}</dd>
                  </div>
                  <div className="flex items-start gap-2">
                    <dt><CalendarDays size={18} className="mt-1" aria-hidden="true" /><span className="sr-only">Visit date</span></dt>
                    <dd className="font-semibold">{fmtVisitDate(v.visit_date)}{v.window && ` · ${formatArrivalWindow(v.window)}`}</dd>
                  </div>
                </dl>
                {v.checklist?.arrival_request && <p className="mt-1 text-sm">
                  Original preference: {fmtVisitDate(v.checklist.arrival_request.date)} · {arrivalLabel(v.checklist.arrival_request.choice)}
                </p>}
                {v.lockup_on && v.lockup_on === (v.reclean_status === "scheduled" ? v.reclean_date : v.visit_date) &&
                  <p>Cleaner must confirm locking up before sending the report.</p>}
                {v.checklist?.locked_on && v.reclean_status !== "scheduled" &&
                  <p>Cleaner confirmed they locked up and left on {fmtDateET(v.checklist.locked_on)}.</p>}
                {noStripeCustomer && <p className="text-destructive font-semibold">No Stripe customer</p>}
                {!noStripeCustomer && cardMethod === "none" && v.card_confirmed && <p role="status">No saved card on file.</p>}
                {(alert || !routineVisit || v.visit_confirmed || scopeReview || (waitingForCard(v) && cardMethod !== "saved")) && (
                  <p className={alert ? "mt-2 rounded-lg bg-amber-50 p-3 text-sm font-semibold text-amber-950" : "text-sm font-medium mt-1"}>Next: {nextAction}</p>
                )}
                {dispatch && (
                  <div className="mt-2 text-sm" role="status">
                    <p className="font-medium">
                      {partner && <span className="font-semibold">{lead} · Entry contact · </span>}
                      {declined ? "Cleaner declined."
                        : dispatch.answer === "accepted" ? "Cleaner accepted."
                        : v.cleaner_link_opened_at ? "Link opened. Check for a reply by phone or message."
                        : "No in-app reply yet."}
                      {dispatch.access === "confirmed" && " Entry confirmed by the cleaner."}
                      {dispatch.access === "unreachable" && " The cleaner couldn’t reach the client."}
                      {dispatch.access === "cancel_requested" && " Client requested cancellation. Visit still scheduled."}
                      {dispatch.late && " Cleaner running late."}
                    </p>
                    {dispatch.access === "cancel_requested" && canCancel && !v.issue_open && v.cancel_fee_cents === 0 && (
                      <Button variant="outline" className="mt-2 min-h-11" disabled={!!acting}
                        onClick={() => void cancelVisit(v, "client")}>Review free cancellation</Button>
                    )}
                  </div>
                )}
                {v.same_cleaner_requested_at && <div className="my-3 rounded-lg border border-border p-3">
                  <p className="text-sm font-semibold">Same-cleaner request</p>
                  {pendingSameCleaner(v) ? <>
                    <p className="my-2 text-sm">Check availability{v.cleaner_name ? ` with ${v.cleaner_name}` : ""} and reply to the customer. A new visit still needs to be arranged.</p>
                    <Button size="sm" variant="outline" className="min-h-[44px]" disabled={!!acting} onClick={() =>
                      void runAction("Review same-cleaner request", { action: "mark_same_cleaner_reviewed", visit_id: v.id, booking_id: v.booking_id })}>Mark request reviewed</Button>
                  </> : <p className="mt-1 text-sm" role="status">Request reviewed.</p>}
                </div>}
                  {!v.checklist?.email_only && entryNeedsAttention(v) && (
                    <p className="text-sm font-semibold rounded-lg bg-amber-50 border border-amber-500/60 p-3 mt-2" role="status">Action needed before dispatch: entry is not settled. Contact the client — do not send the cleaner to an unsettled entry.</p>
                  )}
                {v.visit_confirmed && canCancel && !v.issue_open && ["", "none", "draft"].includes(v.report_status || "") && (
                  <details className="mt-2" open={dispatch?.access === "unreachable" || undefined}>
                    <summary className="cursor-pointer py-3 font-semibold">Entry or arrival problem?</summary>
                    <ul className="list-disc space-y-2 pl-5">
                      <li>{v.checklist?.email_only ? "Check today’s access confirmation before dispatch." : <>The cleaner calls the client {ENTRY_CALL_LEAD} before they plan to leave.</>} If entry is still unconfirmed at departure time, the cleaner must not travel. Confirm the cleaner is still home. Cancel below and notify the cleaner. No cleaning report is due.
                        <Button className="mt-2 block min-h-11 h-auto whitespace-normal" variant="outline" disabled={!!acting}
                          onClick={() => void cancelVisit(v, "gatehouse", true)}>Cancel for free — entry not confirmed</Button>
                      </li>
                      <li>Can’t get in? Pause the visit. {v.checklist?.email_only ? "Email the client at arrival and tell the team when you sent it. Don’t include entry details." : "Contact the client."} If the client hasn’t responded within {ENTRY_WAIT} of {v.checklist?.email_only ? "your email at arrival" : "the cleaner’s first attempt to reach them at the door"}, the cleaner may leave. Arrange a new date with the client. Leave the report unsent.</li>
                      <li>Cleaner didn’t arrive? Call the cleaner and update the client. Offer a new date or use “Gatehouse needs to cancel” under More actions for a free cancellation.</li>
                    </ul>
                  </details>
                )}
                {v.issue_open && (
                  <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3">
                    {openIssue && (
                      <p className="text-sm w-full">
                        Issue{typeof openIssue.detail?.room === "string" && openIssue.detail.room ? ` · ${openIssue.detail.room}` : ""}: {typeof openIssue.detail?.reason === "string" && openIssue.detail.reason ? openIssue.detail.reason : "no details given"}
                      </p>
                    )}
                    {latestDecision && (
                      <p className="text-sm mt-1">
                        Latest decision: <strong>{ISSUE_DECISION_LABEL[latestDecision.decision] ?? latestDecision.decision}</strong>
                        {latestDecision.resolution ? ` — ${latestDecision.resolution}` : ""}
                      </p>
                    )}
                    {/* MA-04: the three pre-payment decisions all 409 on a
                        paid visit (booking-action blocks issue decisions
                        once paid), so offering them here would be a dead
                        end. A paid issue closes with the existing
                        "resolve" action instead — refund in Stripe first
                        if money is owed, then mark it resolved. */}
                    {v.status === "paid" ? (
                      <>
                        <p className="text-sm mt-3 font-medium">Payment is complete — nothing more to charge. If the client is owed money, refund it in Stripe, then mark this issue resolved.</p>
                        <label htmlFor="issue-reclean-date" className="block text-sm font-medium mt-3 mb-1">Re-clean date (optional)</label>
                        <input
                          id="issue-reclean-date"
                          type="date"
                          value={recleanDate}
                          onChange={(e) => setRecleanDate(e.target.value)}
                          className="rounded-lg border border-border bg-background px-3 py-2 text-sm"
                        />
                        <p className="text-xs text-muted-foreground mt-1">The cleaner’s report can only be submitted on or after this date, and the cleaner’s link stays valid until two days after it. Leave empty to resolve without a re-clean date.</p>
                        <div className="flex flex-wrap gap-2 mt-3">
                          <Button
                            variant="hero"
                            size="sm"
                            className="md:min-h-11"
                            disabled={acting !== ""}
                            onClick={() => {
                              void runAction("Mark resolved", { action: "resolve", booking_id: v.booking_id, ...(recleanDate ? { reclean_date: recleanDate } : {}) }, () => { setDecisionResolution(""); setRecleanDate(""); });
                            }}
                          >
                            Mark resolved
                          </Button>
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">Marking resolved closes the issue here. No email is sent by this button — tell the client yourself what you decided (refund or re-clean).</p>
                      </>
                    ) : (
                      <>
                    <label htmlFor="issue-decision-text" className="block text-sm font-medium mt-3 mb-1">Your decision for the client *</label>
                    <textarea
                      id="issue-decision-text"
                      value={decisionResolution}
                      onChange={(e) => setDecisionResolution(e.target.value)}
                      rows={2}
                      maxLength={1000}
                      placeholder="e.g. We'll come back Tuesday to re-clean the kitchen."
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
                    />
                    <p className="text-xs text-muted-foreground mt-1">The client reads this as “Our response”. Request payment does not charge the card — the client approves the report to pay. Waive closes the visit without payment and it can never be charged.</p>
                    <label htmlFor="issue-reclean-date" className="block text-sm font-medium mt-3 mb-1">Re-clean date (optional)</label>
                    <input
                      id="issue-reclean-date"
                      type="date"
                      value={recleanDate}
                      onChange={(e) => setRecleanDate(e.target.value)}
                      className="rounded-lg border border-border bg-background px-3 py-2 text-sm"
                    />
                    <p className="text-xs text-muted-foreground mt-1">The cleaner’s report can only be submitted on or after this date, and the cleaner’s link stays valid until two days after it. Leave empty for a re-clean with no date.</p>
                    <div className="flex flex-wrap gap-2 mt-3">
                      <Button
                        variant="hero"
                        size="sm"
                        className="md:min-h-11"
                        disabled={acting !== "" || !decisionResolution.trim()}
                        onClick={() => {
                          void (async () => {
                            if (!(await askConfirm("Request payment", `Ask the client to approve and pay ${money(v.amount_cents)}? Nothing is charged now — the client approves the report to pay.`, "Request payment"))) return;
                            void runAction("Request payment", { action: "issue_request_payment", booking_id: v.booking_id, resolution: decisionResolution }, () => setDecisionResolution(""));
                          })();
                        }}
                      >
                        Request payment
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="md:min-h-11"
                        disabled={acting !== "" || !decisionResolution.trim()}
                        onClick={() => {
                          void (async () => {
                            if (!(await askConfirm("Arrange re-clean", `Arrange a re-clean${recleanDate ? ` for ${fmtVisitDate(recleanDate)}` : ""}? The client will see your response${recleanDate ? " and the re-clean date" : ""}. Nothing is charged now — the client approves the new report to pay.`, "Arrange re-clean"))) return;
                            void runAction("Arrange re-clean", { action: "issue_arrange_reclean", booking_id: v.booking_id, resolution: decisionResolution, ...(recleanDate ? { reclean_date: recleanDate } : {}) }, () => { setDecisionResolution(""); setRecleanDate(""); });
                          })();
                        }}
                      >
                        Arrange re-clean
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="md:min-h-11"
                        disabled={acting !== "" || !decisionResolution.trim()}
                        onClick={() => {
                          void (async () => {
                            if (!(await askConfirm("Waive charge", `Waive the ${money(v.amount_cents)} charge for this visit? The client pays nothing, the visit closes without payment, and it can never be charged. The client will see your response.`, "Waive charge", true))) return;
                            void runAction("Waive charge", { action: "issue_waive_charge", booking_id: v.booking_id, resolution: decisionResolution }, () => setDecisionResolution(""));
                          })();
                        }}
                      >
                        Waive charge
                      </Button>
                      {latestDecision && (latestDecision.decision === "payment_requested" || latestDecision.decision === "reclean") && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="md:min-h-11"
                          disabled={acting !== ""}
                          onClick={() => {
                            void runAction("Send reminder", { action: "issue_renotify", booking_id: v.booking_id });
                          }}
                        >
                          Send reminder
                        </Button>
                      )}
                    </div>
                      </>
                    )}
                  </div>
                )}
                {(!v.checklist?.email_only || v.client_phone) && v.sms_status_unavailable && <p role="status" className="mt-3 text-sm">Text delivery status is unavailable. Check your Quo inbox and refresh.</p>}
                {v.sms_latest?.state === "accepted" && <p className="mt-3 text-sm">Latest customer text: accepted by Quo. Delivery has not been confirmed. Check the conversation in Quo before resending.</p>}
                {v.sms_latest?.state === "delivered" && <p className="mt-3 text-sm">Latest customer text: Quo reported delivery.</p>}
                {v.sms_notices?.map(notice => (
                  <div key={notice.key} className="mt-3 rounded-lg border border-border p-3">
                    <p className="font-semibold">{notice.kind === "help" ? "Customer requested text support" : "Check customer text delivery"}</p>
                    <p className="mt-1 text-sm">{notice.kind === "help" ? "Open the customer’s conversation in Quo and follow up by email if needed."
                      : notice.code === "provider_opt_out" ? "The customer opted out of texts. Use email for any follow-up."
                      : notice.state === "pending" ? "This text is delayed and may still go out. Check Quo before following up by email."
                      : notice.state === "expired" ? "The sending window closed. Check the visit email and follow up by email if needed."
                      : notice.state === "unknown" ? "Quo may have received this text. Check the conversation before contacting the customer again."
                      : "This text did not go through. Check the visit email and follow up by email if needed."}</p>
                    {notice.code === "http_402" && <p className="mt-1 text-sm">Check the workspace’s messaging balance in Quo.</p>}
                    {(notice.code === "http_401" || notice.code === "http_403") && <p className="mt-1 text-sm">Check the server’s Quo API access and sender permissions.</p>}
                    {notice.kind !== "help" && <p className="mt-1 text-sm text-muted-foreground">Message: {({ confirmed: "Visit confirmation", changed: "Visit update", reminder: "Arrival reminder", cancelled: "Cancellation", report: "Cleaning report", payment_issue: "Payment update" } as Record<string, string>)[notice.kind] ?? "Visit update"}.</p>}
                    <Button variant="outline" size="sm" className="mt-2 min-h-11 md:min-h-11" disabled={acting !== ""}
                      onClick={() => void runAction("Mark text follow-up reviewed", { action: "review_sms_notice", visit_id: v.id, booking_id: v.booking_id, sms_notice_key: notice.key })}>Mark reviewed</Button>
                  </div>
                ))}
                {v.request_approved && v.status === "requested" && !v.visit_confirmed && (
                  <p className="text-sm text-muted-foreground mt-2">Accepted for scheduling. Assign a cleaner and confirm the visit when the date is set.</p>
                )}
                {/* Extension bug #4: the owner-notification status for
                    a new request. A failed (or missing) notification is
                    visible here, with a resend action — the owner must
                    never silently miss a request. */}
                {v.status === "requested" && (
                  <div className="mt-2">
                    {v.owner_notification !== "sent" && (
                      <div className="flex flex-wrap items-center gap-2">
                        {v.owner_notification === "failed" && <p className="text-sm text-destructive">Owner notification failed — the request email did not go out.</p>}
                        <Button variant="outline" size="sm" disabled={acting !== ""} onClick={() => void runAction("Resend owner notification", { action: "resend_owner_notification", booking_id: v.booking_id }, (j) => {
                          setActionMsg(j["email_sent"] === true ? "Owner notification sent." : (j["already"] === true ? "Owner notification was already sent." : "Owner notification failed again — check the address and retry."));
                        })}>
                          Resend owner notification
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                {/* Card-level More actions — the rarely-used
                    controls live here so the card leads with the
                    next step: copy the client link, open an issue
                    from email, cancel, and delete the visit. The
                    Payment section's own "More actions" below is
                    unchanged. */}
                <div className="flex flex-wrap gap-x-5 border-t border-border">
                <details className="open:w-full">
                  <summary className="cursor-pointer py-3 text-sm font-semibold">Contact &amp; details</summary>
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  <a className="text-base underline break-all" href={`mailto:${v.client_email ?? ""}`}>{v.client_email ?? ""}</a>
                </div>
                {!v.checklist?.email_only && <div className="mt-4"><ClientContact key={`${v.id}:${v.client_phone ?? ""}`} phone={v.client_phone} name={v.client_name ?? null} compact /></div>}
                {v.access_notes && <p className="text-sm">Access: {v.access_notes}</p>}
                  <p className="mt-3 text-sm">Report: <strong>{reportLabel(v.report_status)}</strong>
                    {stripeState && <> · Payment: <strong>{stripeLabel(stripeState)}</strong></>}
                  </p>
                {v.report_status !== "submitted" && v.report_status !== "sent" && (
                <div className="mt-3 rounded-lg border border-border p-3">
                  <p className="text-sm font-semibold mb-1">Ready for the visit</p>
                  <ul className="text-sm space-y-0.5">
                    <li>Cleaner: {v.cleaner_name ?? "not assigned"}</li>
                    <li>{`Visit confirmed: ${v.visit_confirmed ? "yes" : "not yet"}`}</li>
                    {/* A2: the "Card:" line reads the CARD state, not the
                        payment lifecycle. The live state (cardMethod)
                        comes from the status action ("saved"/"none");
                        while it has not loaded, fall back to the
                        journal signal v.card_confirmed, which the list
                        view already uses for its "Card ready" chip.
                        The payment lifecycle ("Requested"/"Paid") lives
                        in the "Payment:" line above, not here. */}
                    <li>Card: {noStripeCustomer ? "no Stripe customer — no card can be charged" : cardMethod === "saved" ? (cardBrand && cardLast4 ? `${formatCardBrand(cardBrand)} •••• ${cardLast4}` : "Card ready") : cardMethod === "none" ? "not saved yet" : v.card_confirmed ? "Card ready" : "not saved yet"}</li>
                    <li>
                      {`Entry: ${entryStatusText(v)}${v.entry_agreed && !v.checklist?.email_only ? " · entry plan saved" : ""}${v.entry?.has_secret ? " · private entry details saved" : ""}`}
                    </li>
                    {(v.entry_choice?.notes ?? v.entry_notes) && (
                      <li>Parking/building notes: {v.entry_choice?.notes ?? v.entry_notes}</li>
                    )}
                    {v.entry?.reminder_sent && <li>Entry reminder sent.</li>}
                    {/* A1: the client phone lives ONLY in the compact
                        ClientContact line below (formatted, with Call /
                        Text / Copy) — the raw "+17705258599" line here
                        duplicated it. When there is no phone, the
                        compact line says so ("not available"). */}
                  </ul>
                </div>
                )}
                    {v.status === "requested" && v.owner_notification === "sent" && <p className="text-sm text-muted-foreground">Owner notification: sent.</p>}
                </details>
                <details className="open:w-full">
                  <summary className="cursor-pointer py-3 text-sm font-semibold">More actions</summary>
                  <div className="mt-3 space-y-3">
                {v.status === "requested" && !v.request_approved && !v.visit_confirmed && (
                  <div className="mt-3">
                    <Button variant="outline" disabled={acting !== ""} onClick={() => void runAction("Accept request for scheduling", { action: "approve_request", booking_id: v.booking_id })}>
                      Accept request for scheduling
                    </Button>
                    <p className="text-xs text-muted-foreground mt-1">Use this while you coordinate with a cleaner. The client gets a confirmation after you assign a cleaner and confirm the visit.</p>
                  </div>
                )}
                    <div>
                      <Button variant="outline" size="sm" onClick={() => void copyClientLink()}>
                        Copy client link (visit + payment)
                      </Button>
                      {clientCopyStatus && <p className="text-sm mt-1" role="status">{clientCopyStatus}</p>}
                      {manualCopy?.owner === "client" && (
                        <div className="mt-1">
                          <p className="text-xs text-muted-foreground">{manualCopy.label}</p>
                          <input readOnly className="w-full text-xs bg-muted rounded p-2 mt-1" value={manualCopy.text} onFocus={(e) => e.target.select()} aria-label="Client link (select and copy if the button does not work)" />
                        </div>
                      )}
                    </div>
                {/* N7: also before any report is sent — a client who
                    emails "don't come" while the visit is still
                    requested/confirmed needs a recorded issue too, or
                    the future automatic charge has nothing blocking it. */}
                {!v.issue_open && v.status !== "paid" && v.status !== "cancelled" && (v.report_status === "sent" || v.report_status === "submitted" || v.status === "requested" || v.status === "confirmed") && (
                  <div className="mt-3">
                    <div className="flex flex-wrap gap-2">
                      <input type="text" className="border border-border rounded-lg px-3 py-2 bg-background text-sm flex-1 min-w-52" placeholder="What did the client report by email? (optional)" value={issueReason} onChange={(e) => setIssueReason(e.target.value)} aria-label="Issue reported by email" />
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={acting !== ""}
                        onClick={() => {
                          void (async () => {
                            if (!(await askConfirm("Open issue", (v.report_status === "sent" || v.report_status === "submitted")
                              ? "Open an issue for this visit? Automatic charging stops at once for this visit and never resumes on its own, and the client gets a confirmation email."
                              : "Open an issue for this visit? It blocks any future automatic charge for this visit — including after the report is sent — and never resumes on its own, and the client gets a confirmation email.", "Open issue"))) return;
                            void runAction("Open issue from email", { action: "dispute", booking_id: v.booking_id, reason: issueReason }, (j) => {
                            setIssueReason("");
                            setActionMsg(j["already_open"] === true
                              ? "Issue was already open — nothing changed, no second email sent."
                              : j["email_sent"] === true
                                ? "Issue opened — automatic charging is blocked for this visit. The confirmation email was accepted for sending; delivery is not yet confirmed."
                                : "Issue opened — automatic charging is blocked for this visit, but the confirmation email could not be sent — contact the client manually.");
                          });
                          })();
                        }}
                      >
                        Open issue from email
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">{(v.report_status === "sent" || v.report_status === "submitted")
                      ? "Use this when the client reported a problem by email instead of the report page. It blocks automatic charging at once — an email sitting in the inbox alone does not."
                      : "Use this when the client reported a problem by email before the report is sent. It blocks any future automatic charge for this visit — an email sitting in the inbox alone does not."}</p>
                  </div>
                )}
                {canCancel && (
                  <fieldset className="mt-3">
                    <legend className="text-sm font-medium mb-2">Cancel this visit</legend>
                    {v.visit_confirmed && <p className="mb-2 text-sm">If the cleaner can’t come, choose “Gatehouse needs to cancel” so the client pays nothing.</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" size="sm" disabled={acting !== ""}
                        onClick={() => void cancelVisit(v, "gatehouse")}>Gatehouse needs to cancel</Button>
                      <Button variant="outline" size="sm" disabled={acting !== "" || v.cancel_fee_cents == null}
                        onClick={() => void cancelVisit(v, "client")}>Client asked to cancel</Button>
                    </div>
                  </fieldset>
                )}
                {/* Delete — every visit, any status: the server removes
                    the row, journal, photos and entry arrangement, and
                    never touches Stripe. */}
                <div className="mt-3">
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={acting !== ""}
                    onClick={() => void deleteVisit(v)}
                  >
                    Delete visit
                  </Button>
                  <p className="text-xs text-muted-foreground mt-1">Deletes the visit, its activity record, report photos and entry arrangement. Payments and Stripe records stay as they are. This cannot be undone.</p>
                </div>
                {/* C: client phone — moved here from its own standalone
                    disclosure on the card, so the card leads with the
                    next step and this rarely-used edit stays quiet. */}
                {!v.checklist?.email_only && <details className="mt-3" key={`contact:${v.id}:${v.client_phone ?? ""}`}>
                  <summary className="text-sm underline text-muted-foreground cursor-pointer">{v.client_phone ? "Update client phone" : "Add client phone"}</summary>
                  <form className="flex flex-wrap gap-2 mt-2" onSubmit={(e) => {
                    e.preventDefault();
                    const phone = new FormData(e.currentTarget).get("client_phone");
                    void runAction("Save client phone", { action: "set_client_phone", booking_id: v.booking_id, client_phone: String(phone ?? "") });
                  }}>
                    <input name="client_phone" type="tel" required maxLength={50} aria-label="Client phone" defaultValue={v.client_phone ?? ""} placeholder="10-digit US phone number" className="min-h-[44px] rounded-lg border border-border bg-background px-3 text-base" />
                    <Button type="submit" variant="outline" disabled={acting !== ""}>Save phone</Button>
                  </form>
                </details>}
                {v.sms_opt_out_available && v.client_phone && (
                  <Button variant="outline" className="mt-3 min-h-11 md:min-h-11" disabled={acting !== ""} onClick={async () => {
                    const confirm = await askConfirm("Record text opt-out", `Did the customer ask to stop texts to ${v.client_phone}? This blocks all automated Gatehouse texts to this number.`, "Record opt-out");
                    if (confirm) void runAction("Record text opt-out", { action: "stop_customer_texts", visit_id: v.id, booking_id: v.booking_id, client_phone: v.client_phone });
                  }}>Record text opt-out</Button>
                )}
                {/* C: next-visit invitation — moved here from its own
                    prominent block on the paid card. The visit data
                    carries no frequency, so the panel cannot tell a
                    one-time visit from a recurring one; the invitation
                    stays available here for the owner to send when a
                    next visit is actually wanted, instead of sitting
                    on every paid card. */}
                {v.status === "paid" && (
                  <div className="mt-3">
                    <Button variant="outline" size="sm" disabled={!!acting} onClick={() => void runAction("Invite next visit", { action: "invite_next_visit", booking_id: v.booking_id })}>Email next-visit invitation</Button>
                    <p className="text-xs text-muted-foreground mt-1">Invites the client to review the current price and request their next date.</p>
                  </div>
                )}
                  </div>
                </details>
                </div>
              </section>

              {/* B. Cleaner — assignment and link in one block. Hidden
                  when no cleaner is assigned yet: the Schedule block
                  below already shows the cleaner state and the
                  dropdown, so there is nothing to show here. */}
              {(isTerminal || assigned || cleanerChanging) && (
              <section id="block-cleaner" tabIndex={-1} className="rounded-xl border border-border bg-card p-4 mb-4 scroll-mt-28">
                <h3 className="font-semibold mb-3">{partner ? "Cleaning team" : "Cleaner"}</h3>
                {isTerminal ? (
                  <div>
                    {assigned ? (
                      <div className="flex items-start gap-3 mb-2">
                        <div className="relative w-12 h-12 shrink-0">
                          <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center font-semibold">
                            {initials(v.cleaner_name ?? "")}
                          </div>
                          {photo && (
                            <img src={photo} alt="" className="absolute inset-0 w-12 h-12 rounded-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="font-semibold">{v.cleaner_name}</p>
                          {phone && (
                          <p className="text-sm mt-1">
                            {/* Cabinets audit (fix 4): a real 44px call
                                button for the cleaner, only when the
                                number is on file. */}
                            <a className="inline-flex min-h-[44px] items-center rounded-lg border border-border bg-background px-3 font-semibold" href={`tel:${digitsOnly(phone)}`}>{partner ? "Call" : "Call cleaner"} {lead}</a>
                            {" · "}{phone}
                          </p>
                        )}
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">No cleaner assigned.</p>
                    )}
                    {partner && v.report_status === "sent" && <TeamReports visit={v} photos={photos} lead={lead} partner={partner.name} />}
                    <p className="text-sm text-muted-foreground mt-2">This visit is {visitLabel(v.status).toLowerCase()} — cleaner changes no longer apply.</p>
                  </div>
                ) : (
                <>
                {declined && !cleanerChanging && (
                  <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
                    <p className="font-semibold">Check with a replacement</p>
                    {rosterFailed ? (
                      <button className="min-h-11 underline" type="button" onClick={() => void loadRoster()}>Reload cleaners</button>
                    ) : !rosterLoaded ? <p>Loading cleaners…</p> : backups.length ? (
                      <>
                        <p>Confirm availability first. Only loaded visits were checked.</p>
                        <ul className="mt-2 divide-y divide-amber-200">
                          {backups.map(r => (
                            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                              {r.phone && digitsOnly(r.phone)
                                ? <a href={`tel:${digitsOnly(r.phone)}`} className="inline-flex min-h-11 min-w-0 items-center break-words underline">Call {r.name}</a>
                                : <span className="break-words">{r.name}</span>}
                              <Button size="sm" variant="outline" className="min-h-11" aria-label={`Review assignment for ${r.name}`}
                                onClick={() => { setChangeCleanerId(r.id); setChangePartnerId(partner?.id ?? ""); setFormError(""); setCleanerChanging(true); }}>Review</Button>
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : <p>Check the directory or arrange a new date with the client.</p>}
                  </div>
                )}
                {(!assigned || cleanerEditing || cleanerChanging) ? (
                  cleanerChanging ? (
                    <div className="space-y-2">
                      <CleanerPicker roster={roster} rooms={rooms} emailOnly={v.checklist?.email_only} changing lead={changeCleanerId} partner={changePartnerId}
                        onLead={setChangeCleanerId} onPartner={setChangePartnerId} declinedId={declined ? v.cleaner_id : null} />
                      {!rosterLoaded && !rosterFailed && <p className="text-xs text-muted-foreground">Loading cleaners…</p>}
                      {(cleanerOverlap(schedule, v, changeCleanerId) || cleanerOverlap(schedule, v, changePartnerId)) && (
                        <p role="alert" className="text-sm font-semibold text-destructive">This cleaner has an overlapping arrival window. Check the schedule before changing cleaners.</p>
                      )}
                      {formError && <p className="text-sm text-destructive" role="alert">{formError}</p>}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="hero"
                          disabled={acting !== "" || scheduleLocked || !activePair(changeCleanerId, changePartnerId)}
                          onClick={() => {
                            clearSharedLinks();
                            const seq = linkSeqRef.current;
                            void runAction("Change cleaner", {
                              action: "set_cleaner", booking_id: v.booking_id,
                              cleaner_id: changeCleanerId, partner_id: changePartnerId, ...expectedTeam(v),
                            }, (j) => {
                              if (!changePartnerId && typeof j["url"] === "string") {
                                noteLinkResult(v.id, j["url"], seq);
                                setViewLinkUrl(j["url"]);
                                setViewLinkOpen(true);
                              }
                              setCleanerChanging(false);
                            });
                          }}
                        >
                          Change cleaner
                        </Button>
                        <Button variant="outline" onClick={() => { setCleanerChanging(false); setFormError(""); }}>
                          Cancel
                        </Button>
                      </div>
                      <p className="text-xs text-muted-foreground">{partner || changePartnerId
                        ? "A team change disables all previous links. Send each assigned cleaner a new private link."
                        : "Changing the cleaner replaces the access link — the old link stops working. The client is emailed about the change."}</p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-sm">{partner ? "Entry contact" : "Cleaner"} · <strong>{lead}</strong>. Edit the phone and photo here.</p>
                      <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder="Phone — optional" value={formPhone} onChange={(e) => setFormPhone(e.target.value)} />
                      <input type="text" className="w-full border border-border rounded-lg px-3 py-2 bg-background text-sm" placeholder="Photo URL — optional (https://)" value={formPhoto} onChange={(e) => setFormPhoto(e.target.value)} />
                      {formError && <p className="text-sm text-destructive" role="alert">{formError}</p>}
                      <div className="flex flex-wrap gap-2">
                        <Button variant="hero" onClick={assignCleaner}>
                          Save details
                        </Button>
                        <Button variant="outline" onClick={() => { setCleanerEditing(false); setFormError(""); }}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )
                ) : (
                  <div>
                    <div className="flex items-start gap-3 mb-2">
                      <div className="relative w-12 h-12 shrink-0">
                        <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center font-semibold">
                          {initials(v.cleaner_name ?? "")}
                        </div>
                        {photo && (
                          <img src={photo} alt="" className="absolute inset-0 w-12 h-12 rounded-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="font-semibold">{v.cleaner_name}</p>
                        {phone && (
                          <p className="text-sm mt-1">
                            {/* Cabinets audit (fix 4): a real 44px call
                                button for the cleaner, only when the
                                number is on file. */}
                            <a className="inline-flex min-h-[44px] items-center rounded-lg border border-border bg-background px-3 font-semibold" href={`tel:${digitsOnly(phone)}`}>{partner ? "Call" : "Call cleaner"} {lead}</a>
                            {" · "}{phone}
                          </p>
                        )}
                      </div>
                      {!scheduleLocked && <Button variant="outline" size="sm" className="ml-auto shrink-0" onClick={() => {
                        setChangeCleanerId(declined ? "" : v.cleaner_id ?? roster.find(r => r.name === v.cleaner_name)?.id ?? "");
                        setChangePartnerId(partner?.id ?? "");
                        setFormError("");
                        setCleanerChanging(true);
                      }}>
                        {partner ? "Change team" : "Change"}
                      </Button>}
                    </div>

                    {partner && soloReturn && <p className="text-sm mb-2">Only {v.reclean_cleaner_name || lead} handles this follow-up. Send the new link privately.</p>}
                    {partner && !soloReturn && <div className="text-sm mb-2 break-words">
                      <p>Coordinate arrival with each cleaner separately. Wait for confirmed access before clearing either cleaner to travel. <strong>{lead}</strong> handles entry and lock-up.</p>
                      <p className="mt-1">Each cleaner submits independently. Gatehouse combines the reports.</p>
                      <TeamReports visit={v} photos={photos} lead={lead} partner={partner.name} />
                      {!scheduleLocked && <p className="mt-1">Confirm availability with both cleaners separately. Check the room split and send each person only their own link.</p>}
                      {v.checklist?.team_note && <p className="mt-2 whitespace-pre-wrap break-words"><strong>Client instructions for both cleaners</strong><br />{v.checklist.team_note}</p>}
                      {v.report_status === "draft" && workReview.length > 0 && <p className="mt-2 font-semibold text-amber-900">Unfinished work · {workReview.map(room => room.name).join(", ")}. Check with the team before they leave.</p>}
                      {rooms.length > 0 && <RoomSplit rooms={rooms} lead={lead} partner={partner.name} />}
                    </div>}
                    {/* One status line + one hero button for every link state:
                        WhatsApp/SMS appear only when a link can be copied. */}
                    {!declined && <>
                    {!linkIssued && <p className="text-sm text-muted-foreground mb-2">No access link yet.</p>}
                    {/* N11: an expired link after a submitted report
                        needs no action — say so instead of a bare
                        "Access expired". */}
                    {linkIssued && !linkActive && <p className="text-sm mb-2">{(v.report_status === "sent" || v.report_status === "submitted") ? "Access expired — the report is already submitted, no action needed." : "Access expired."}</p>}
                    {linkIssued && linkActive && !linkReusable && (
                      <p className="text-sm mb-2">
                        This link was created before reusable links existed, so it can’t be re-fetched here. It still works until it expires.
                      </p>
                    )}
                    {linkIssued && linkActive && linkReusable ? (
                      <div>
                        <div className="flex flex-wrap gap-2 mb-2">
                          <Button variant="hero" disabled={copyingLink || !!acting} className="w-full min-h-12 [overflow-wrap:anywhere]" onClick={() => void copyCleanerLink()}>
                            <Copy aria-hidden="true" /> {partner ? `Copy link · ${lead}` : "Copy cleaner link"}
                          </Button>
                          {partner && !soloReturn && <Button variant="outline" disabled={copyingLink || !!acting} className="w-full min-h-12 [overflow-wrap:anywhere]" onClick={() => void copyCleanerLink(true)}>
                            <Copy aria-hidden="true" /> Copy link · {partner.name}
                          </Button>}
                        </div>
                        {/* C: one set of WhatsApp/SMS only — next to the
                            message field inside "View link & message"
                            below. The second set that sat here next to
                            the copy button duplicated it. */}
                        {partner ? !soloReturn && <p className="text-sm mb-2">Send each link privately to the named cleaner. Gatehouse doesn’t send these links automatically.</p> : !v.cleaner_link_opened_at && (
                          <p className="text-base mb-2">Copy the link and send it privately to {v.cleaner_name}. Gatehouse doesn’t send it automatically.</p>
                        )}
                        <p className="text-sm">
                          {partner && <>{lead} · </>}{v.cleaner_link_opened_at ? <>Opened {fmtDateTimeET(v.cleaner_link_opened_at)}</> : "Not opened yet"}
                          {" · "}Access expires {fmtDateET(v.cleaner_link_expires)}
                        </p>
                        {!partner && !v.checklist?.email_only && <button type="button" className="text-sm underline text-muted-foreground min-h-11" onClick={() => void toggleViewLink()}>
                          {viewLinkOpen ? "Hide link & message" : "View link & message"}
                        </button>}
                        {!partner && !v.checklist?.email_only && viewLinkOpen && viewLinkUrl && (
                          <div className="mt-2">
                            {/* The link is shown wrapped in full, never in
                                a truncating single-line field: copying a
                                visually cut token used to produce a dead
                                cleaner link. The Copy button below copies
                                the complete URL, not the visible text. */}
                            <p className="w-full text-xs bg-muted rounded p-2 mb-2 break-all" aria-label="Cleaner link (full URL)">{viewLinkUrl}</p>
                            <div className="flex flex-wrap items-center gap-2 mb-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={async () => {
                                  const copied = await copyText(viewLinkUrl);
                                  setViewLinkCopyStatus(copied ? "Link copied." : "Copy failed — select the full link above and copy it manually.");
                                }}
                              >
                                Copy link
                              </Button>
                              {viewLinkCopyStatus && <span className="text-xs text-muted-foreground" role="status">{viewLinkCopyStatus}</span>}
                            </div>
                            <textarea readOnly rows={7} className="w-full text-xs bg-muted rounded p-2" value={cleanerMessage(viewLinkUrl)} />
                            <div className="flex flex-wrap gap-2 mt-1">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={async () => {
                                  const epoch = visitEpochRef.current;
                                  const message = cleanerMessage(viewLinkUrl);
                                  const copied = await copyText(message);
                                  if (!isCurrentVisit(v.id, epoch)) return;
                                  if (copied) setCleanerCopyStatus("Cleaner message copied.");
                                  else { setManualCopy({ text: message, label: "Message — copy it manually:", owner: "cleaner" }); setCleanerCopyStatus("Copy failed — copy the message manually below."); }
                                }}
                              >
                                Copy message
                              </Button>
                              <Button variant="outline" size="sm" onClick={() => openShare("wa", cleanerMessage(viewLinkUrl), phone)}>
                                WhatsApp
                              </Button>
                              <Button variant="outline" size="sm" onClick={() => openShare("sms", cleanerMessage(viewLinkUrl), phone)}>
                                SMS
                              </Button>
                              <Button type="button" variant="outline" size="sm" onClick={() => { window.location.href = cleanerEmailDraft(v, viewLinkUrl); }}>
                                Draft email
                              </Button>
                            </div>
                          </div>
                        )}
                        {viewLinkError && <p className="text-sm text-destructive mt-1" role="alert">{viewLinkError}</p>}
                      </div>
                    ) : (
                      <div>
                        {linkIssued && (
                          <p className="text-sm mb-2">
                            {partner && <>{lead} · </>}{v.cleaner_link_opened_at ? <>Opened {fmtDateTimeET(v.cleaner_link_opened_at)}</> : "Not opened yet"}
                            {" · "}Access expires {fmtDateET(v.cleaner_link_expires)}
                          </p>
                        )}
                        <Button variant="hero" onClick={replaceCleanerLink}>
                          Create a reusable access link
                        </Button>
                      </div>
                    )}

                    </>}
                    {assigned && linkIssued && (
                      <details>
                        <summary className="min-h-11 py-3 text-sm font-medium cursor-pointer">Manage cleaner access</summary>
                        <p className="text-xs text-muted-foreground mt-1">
                          {partner ? "Replacing or revoking access affects both links." : "You send the message. For email, check the cleaner’s address before sending. Opening the link doesn’t mean the cleaner accepted the job."}
                        </p>
                        <div className="flex flex-wrap gap-2 mt-2">
                          {linkActive && linkReusable && (
                            <Button variant="outline" size="sm" onClick={() => void revokeCleanerLink()}>{partner ? "Revoke both links" : "Revoke link"}</Button>
                          )}
                          <Button variant="outline" size="sm" onClick={replaceCleanerLink}>
                            {linkReusable ? (partner ? "Replace both links" : "Replace access link") : "Create a reusable access link"}
                          </Button>
                          <Button variant="outline" size="sm" onClick={openEditDetails}>
                            Edit details
                          </Button>
                        </div>
                      </details>
                    )}
                    {cleanerCopyStatus && <p className="text-sm mt-2" role="status">{cleanerCopyStatus}</p>}
                    {manualCopy?.owner === "cleaner" && (
                      <div className="mt-1">
                        <p className="text-xs text-muted-foreground">{manualCopy.label}</p>
                        <input readOnly className="w-full text-xs bg-muted rounded p-2 mt-1" value={manualCopy.text} onFocus={(e) => e.target.select()} aria-label="Link or message (select and copy if the button does not work)" />
                      </div>
                    )}
                  </div>
                )}
                </>
                )}
              </section>
              )}

              {/* C. Schedule — confirming the visit is the owner's explicit action */}
              <details open={!v.visit_confirmed || scheduleEditing || !!v.proposed_pending || v.confirmation_email === "failed" || isPastUnfinishedVisit(v)}
                className="rounded-xl border border-border bg-card p-4 mb-4">
                <summary className="cursor-pointer font-heading text-lg font-bold">{isTerminal ? "Schedule" : v.visit_confirmed ? "Schedule & confirmation" : "Confirm this visit"}</summary>
                <section id="block-schedule" tabIndex={-1} className="mt-3 scroll-mt-24">
                {v.proposed_pending && v.proposed_date && !isTerminal && !scheduleLocked && (
                  <p className="text-sm mb-3 rounded-lg bg-sky-50 border border-sky-200 p-3" role="status">
                    Client proposed <strong>{fmtVisitDate(v.proposed_date)}</strong> — awaiting your confirmation.
                    The confirmed date stays until you confirm the new one.
                  </p>
                )}
                {(v.visit_confirmed && !isTerminal) && (!scheduleEditing || scheduleLocked) ? (
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm">{`Confirmed: ${fmtVisitDate(v.visit_date)}${v.window ? ` · ${formatArrivalWindow(v.window)}` : ""}`}</p>
                      {cleaningStarted(v) && v.report_status === "draft" && <p className="font-semibold">Cleaning in progress</p>}
                  {!scheduleLocked && <Button variant="outline" size="sm" onClick={() => { syncSchedule(v, true); setScheduleEditing(true); }}>
                        Change
                      </Button>}
                    </div>
                    {v.confirmation_email === "sent" && <p className="text-sm text-muted-foreground mt-1">Confirmation email: sent.</p>}
                    {v.confirmation_email === "failed" && (
                      <div className="flex flex-wrap items-center gap-2 mt-1">
                        <p className="text-sm text-destructive">Visit confirmed. Confirmation email failed.</p>
                        <Button variant="outline" size="sm" onClick={() => void runAction("Resend confirmation", { action: "resend_confirmation", booking_id: v.booking_id }, (j) => {
                          setActionMsg(j["email_sent"] === true ? "Confirmation email sent." : "Confirmation email failed again — check the address and retry.");
                        })}>
                          Resend confirmation email
                        </Button>
                      </div>
                    )}
                    <div className="flex flex-wrap gap-2 mt-2">
                      <Button variant="outline" size="sm" onClick={() => void previewClientView()}>Preview client view (view only)</Button>
                    </div>
                  </div>
                ) : isTerminal ? (
                  <p className="text-sm text-muted-foreground">This visit is {visitLabel(v.status).toLowerCase()} — confirmation no longer applies.</p>
                ) : (
                  <div>
                    {(!v.visit_confirmed && (v.report_status === "submitted" || v.report_status === "sent")) && (
                      <div className="rounded-xl border border-amber-500/60 bg-amber-50 p-3 mb-3">
                        <p className="text-sm font-semibold">Needs review</p>
                        <p className="text-sm">This visit has a submitted report but was never confirmed. Confirming below keeps the report in review — use the actual date, window, and cleaner from the run.</p>
                      </div>
                    )}
                    {!assigned && (
                      <div className="mb-3">
                        <CleanerPicker roster={roster} rooms={rooms} emailOnly={v.checklist?.email_only} lead={assignCleanerId} partner={assignPartnerId}
                          onLead={setAssignCleanerId} onPartner={setAssignPartnerId} allowPair={!scheduleLocked} />
                        {!rosterLoaded && !rosterFailed && <p className="text-xs text-muted-foreground mt-1">Loading cleaners…</p>}
                        {rosterFailed && (
                          <p className="text-xs text-muted-foreground mt-1">
                            Couldn&apos;t load the cleaner list.{" "}
                            <button type="button" className="underline" onClick={() => { setRosterFailed(false); void loadRoster(); }}>Retry</button>
                          </p>
                        )}
                        {rosterLoaded && roster.length === 0 && <p className="text-xs text-muted-foreground mt-1">No cleaners in the directory yet — add one in the Cleaners section on the visits list.</p>}
                      </div>
                    )}
                    {scheduleRead === "loading" && <p role="status">Checking the schedule…</p>}
                    {scheduleRead === "failed" && (
                      <div role="alert">
                        Couldn’t check the schedule.{" "}
                        <button type="button" className="min-h-11 underline" onClick={() => void openVisit(v)}>Try again</button>
                      </div>
                    )}
                    {scheduleRead === "ready" && scheduleChanged && (
                      <p role="status">The schedule changed. Check the date and arrival time before confirming.</p>
                    )}
                    {v.checklist?.arrival_request && <p className="mb-2 text-sm">
                      Requested {fmtVisitDate(v.checklist.arrival_request.date)} · {arrivalLabel(v.checklist.arrival_request.choice)}.
                      {" "}Check availability and agree on the arrival window with the client before confirming.
                    </p>}
                    <div className="grid gap-3 sm:grid-cols-[2fr_3fr] sm:items-end">
                      <label className="min-w-0 text-sm font-medium">Visit date
                        <input type="date" aria-label="Confirmed visit date" className="block w-full min-w-0 min-h-11 border border-border rounded-lg px-3 py-2 bg-background text-base" value={confirmDate} onChange={(e) => setConfirmDate(e.target.value)} />
                      </label>
                      <fieldset className="grid min-w-0 grid-cols-2 gap-2">
                        <legend className="text-sm font-medium">Arrival window (Atlanta time)</legend>
                        <label className="min-w-0 text-sm">From
                          <input type="time" aria-label="Arrival start" value={windowTimes.start} onChange={(e) => setWindowTimes({ ...windowTimes, start: e.target.value })} className="block min-w-0 min-h-11 w-full rounded-lg border border-border bg-background px-1 py-2 text-base sm:px-3" />
                        </label>
                        <label className="min-w-0 text-sm">To
                          <input type="time" aria-label="Arrival end" value={windowTimes.end} onChange={(e) => setWindowTimes({ ...windowTimes, end: e.target.value })} className="block min-w-0 min-h-11 w-full rounded-lg border border-border bg-background px-1 py-2 text-base sm:px-3" />
                        </label>
                        {windowTimes.start && windowTimes.end && !confirmWindow && <p role="alert" className="col-span-2 text-sm text-destructive">Choose an end time after the start time.</p>}
                      </fieldset>
                      {(cleanerOverlap(schedule, v, assigned ? v.cleaner_id ?? "" : assignCleanerId, confirmDate, confirmWindow) ||
                        cleanerOverlap(schedule, v, assigned ? partner?.id ?? "" : assignPartnerId, confirmDate, confirmWindow)) && (
                        <p role="alert" className="col-span-full text-sm font-semibold text-destructive">This cleaner has an overlapping arrival window. Check the schedule before confirming.</p>
                      )}
                      {declined && <p role="alert" className="col-span-full text-sm font-semibold text-destructive">This cleaner declined. Arrange a replacement before confirming.</p>}
                      <p className="col-span-full text-sm font-medium text-sage-foreground">Check that {partner || assignPartnerId ? "both cleaners" : "the cleaner"} and customer agreed to this date and arrival window. Confirming sends the customer an email.</p>
                      {!assigned ? (
                        <Button variant="hero" className="col-span-full min-h-12" disabled={scheduleRead !== "ready" || acting !== "" || !activePair(assignCleanerId, assignPartnerId) || !confirmDate || !confirmWindow} onClick={() => void runAction("Assign & confirm visit", { action: "assign_confirm", booking_id: v.booking_id, cleaner_id: assignCleanerId, partner_id: assignPartnerId, ...expectedTeam(v), confirmed_date: confirmDate, confirmed_window: confirmWindow, ...((!v.visit_confirmed && (v.report_status === "submitted" || v.report_status === "sent")) ? { repair: true } : {}) }, (j) => {
                          setScheduleEditing(false);
                          // Only reveal the URL on explicit request.
                          if (typeof j["url"] === "string") {
                            const seq = linkSeqRef.current + 1;
                            linkSeqRef.current = seq;
                            if (!assignPartnerId) noteLinkResult(v.id, j["url"], seq);
                            setViewLinkUrl(assignPartnerId ? "" : j["url"]);
                            setViewLinkOpen(false);
                            pendingFocusRef.current = "cleaner";
                          }
                          if (j["already_confirmed"] === true) setActionMsg("Already assigned and confirmed — no duplicate email sent.");
                          else if (j["email_sent"] === true) setActionMsg(assignPartnerId ? "Visit confirmed. Client email sent. Send a private link to each cleaner." : "Visit confirmed. Client email sent. Share the job link with the cleaner.");
                          else setActionMsg("Visit confirmed. Client email failed.");
                        })}>
                          Assign &amp; confirm visit
                        </Button>
                      ) : (
                        <Button variant="hero" className="col-span-full min-h-12" disabled={scheduleRead !== "ready" || acting !== "" || !confirmDate || !confirmWindow} onClick={() => void runAction("Confirm visit & notify customer", { action: "confirm", booking_id: v.booking_id, ...expectedTeam(v), confirmed_date: confirmDate, confirmed_window: confirmWindow, ...((!v.visit_confirmed && (v.report_status === "submitted" || v.report_status === "sent")) ? { repair: true } : {}) }, (j) => {
                          setScheduleEditing(false);
                          if (j["already_confirmed"] === true) setActionMsg("Already confirmed — no duplicate email sent.");
                          else if (j["email_sent"] === true) setActionMsg("Visit confirmed. Confirmation email sent.");
                          else setActionMsg("Visit confirmed. Confirmation email failed.");
                        })}>
                          Confirm visit &amp; notify customer
                        </Button>
                      )}
                    </div>
                    <details className="mt-3">
                      <summary className="text-sm underline text-muted-foreground cursor-pointer">More scheduling options</summary>
                      <div className="flex flex-wrap gap-2 mt-2">
                        <input type="date" className="border border-border rounded-lg px-3 py-2 bg-background text-sm" value={altDate} onChange={(e) => setAltDate(e.target.value)} />
                        <Button variant="outline" onClick={() => void runAction("Propose another time", { action: "decline_date", booking_id: v.booking_id, alt_dates: altDate ? [altDate] : [] }, (j) => {
                          setActionMsg(j["email_sent"] === true
                            ? "Propose another time: done. The client was emailed the alternative date."
                            : "Propose another time: saved, but the email could not be sent — contact the client manually.");
                          if (v.cleaner_name) setTellCleaner({ kind: "date", date: v.visit_date ?? "", altDate: altDate || undefined });
                        })}>
                          Propose another time
                        </Button>
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">Proposing emails the client an alternative date — a proposal is not a confirmation.</p>
                    <div className="flex flex-wrap gap-2 mt-3">
                      <Button variant="outline" size="sm" onClick={() => void previewClientView()}>Preview client view (view only)</Button>
                    </div>
                    </details>
                  </div>
                )}
              </section>
              </details>
              <details open={!routineVisit} className="rounded-xl border border-border bg-card p-4 mb-4">
                <summary className="cursor-pointer font-semibold">Report &amp; payment</summary>

              {/* D. Report */}
              <section id="block-report" tabIndex={-1} className="rounded-xl border border-border bg-card p-4 mb-4 scroll-mt-28">
                <h3 className="font-semibold mb-3">Report</h3>
                <p className="text-sm mb-2">
                  {reportLabel(v.report_status)}
                  {` — Cleaning report: ${reportPhotoCount} photo${reportPhotoCount === 1 ? "" : "s"}`}
                  {` · Issue attachments: ${issuePhotoCount === 0 ? "none" : `${issuePhotoCount} photo${issuePhotoCount === 1 ? "" : "s"}`}`}
                </p>
                {v.checklist?.concerns?.map((c) => <div key={c.id} className="mb-3 rounded-xl border border-amber-500/50 p-3">
                  <h4 className="font-semibold">{c.room} · {c.kind === "damage" ? "Item damaged" : "Room skipped without client agreement"}</h4>
                  <p>{c.note}</p>
                  {c.decision ? <p className="mt-2">Your response: {c.decision}</p> : <>
                    <p className="my-2 text-sm">Client report on hold. Give the cleaner instructions for this room.</p>
                    <label className="block">Instructions for the cleaner
                      <input className="mt-1 min-h-11 w-full rounded-lg border px-3" maxLength={500} value={concernReplies[c.id] ?? ""}
                        onChange={(e) => setConcernReplies({ ...concernReplies, [c.id]: e.target.value })} />
                    </label>
                    <Button className="mt-2" disabled={!!acting || !concernReplies[c.id]?.trim()} onClick={() =>
                      void runAction("Resolve cleaner concern", { action: "resolve_cleaner_concern", booking_id: v.booking_id, concern_id: c.id, note: concernReplies[c.id] })}>
                      Send decision to cleaner
                    </Button>
                  </>}
                </div>)}
                {v.checklist?.correction_note && <p>Follow-up note · {v.checklist.correction_note}</p>}
                {v.checklist?.problem_note && (
                  <div className="rounded-xl border border-amber-500/50 bg-amber-50 p-3 mb-3">
                    <p className="text-sm font-semibold">Cleaner&apos;s note</p>
                    <p className="text-sm">{v.checklist.problem_note}</p>
                  </div>
                )}
                {rooms.length > 0 && (
                  <div className="mb-3">
                    <p className="text-sm">
                      {rooms.map((r) => r.result ? `${r.name}: ${roomResults[r.result]}` : `${r.name} ${r.items.filter((i) => i.done).length}/${r.items.length}`).join(" · ")}
                    </p>
                    <details>
                      <summary className="text-sm underline text-muted-foreground cursor-pointer">View checklist</summary>
                      <ul className="space-y-1 text-sm mt-1">
                        {rooms.map((r) => (
                          <li key={r.name}>
                            <span className="font-medium">{r.name}:</span>{" "}
                            {r.items.map((i) => i.label).join(", ")}
                            {r.skip_reason ? <> · <span className="text-amber-700">Exception: {r.skip_reason}</span></> : null}
                          </li>
                        ))}
                      </ul>
                    </details>
                  </div>
                )}

                {/* Cabinets audit (fix 5): viewing a photo is separate
                    from deleting it — delete lives under an explicit
                    "Manage photos" mode, and only there. */}
                {photos.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <button
                      type="button"
                      className="text-sm underline text-muted-foreground min-h-[44px]"
                      onClick={() => setManagePhotos((m) => !m)}
                    >
                      {managePhotos ? "Done managing photos" : "Manage photos"}
                    </button>
                    {managePhotos && (
                      <span className="text-xs text-muted-foreground">Deleting a report photo is permanent — it is evidence for the report.</span>
                    )}
                  </div>
                )}
                {Object.entries(
                  photos.reduce<Record<string, Photo[]>>((acc, ph) => {
                    (acc[ph.room] ??= []).push(ph);
                    return acc;
                  }, {}),
                ).map(([room, items]) => (
                  <div key={room} className="mb-4">
                    <p className="font-semibold mb-2">{room}</p>
                    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                      {[...items]
                        .sort((a, b) => (a.kind === "before" ? 0 : 1) - (b.kind === "before" ? 0 : 1))
                        .map((ph) => {
                          const sameKind = items.filter((x) => x.kind === ph.kind);
                          const frameNo = sameKind.indexOf(ph) + 1;
                          const badge = ph.kind === "client" ? "From customer" : ph.kind === "before" ? "Before" : "After";
                          const badgeLabel = sameKind.length > 1 ? `${badge} · ${frameNo} of ${sameKind.length}` : badge;
                          const navIndex = ph.url ? flatOwnerPhotos.findIndex((f) => f.src === ph.url) : -1;
                          const thumb = (
                            <img
                              src={ph.thumb_url ?? ph.url ?? ""}
                              alt={`${ph.room} ${ph.kind}`}
                              className="rounded-lg object-cover w-full h-24"
                              loading="lazy"
                              onError={(e) => { if (ph.thumb_url && ph.url && e.currentTarget.src !== ph.url) e.currentTarget.src = ph.url; }}
                            />
                          );
                          return (
                          <div key={ph.id} className="relative">
                            {ph.url ? (
                              managePhotos ? (
                                thumb
                              ) : (
                                <ZoomablePhoto src={ph.url} alt={`${ph.room} ${ph.kind}`} photos={flatOwnerPhotos} index={navIndex >= 0 ? navIndex : undefined}>
                                  {thumb}
                                </ZoomablePhoto>
                              )
                            ) : (
                              <div className="rounded-lg bg-muted w-full h-24" />
                            )}
                            <span className="absolute left-1 top-1 text-[10px] bg-black/60 text-white px-1.5 py-0.5 rounded">
                              {badgeLabel}
                            </span>
                            {managePhotos && (
                              <button
                                type="button"
                                aria-label={`Delete photo ${badgeLabel} in ${ph.room}`}
                                className="mt-1 w-full min-h-[44px] rounded-lg border border-destructive/50 text-destructive text-sm"
                                onClick={() => {
                                  // B5: deleting a report photo is
                                  // irreversible — it is evidence for the
                                  // report — so it needs a confirm.
                                  void (async () => {
                                    if (!(await askConfirm("Delete photo", "Delete this report photo? This cannot be undone.", "Delete photo", true))) return;
                                    void runAction("Delete photo", { action: "owner_photo_delete", booking_id: v.booking_id, photo_id: ph.id });
                                  })();
                                }}
                              >
                                Delete
                              </button>
                            )}
                          </div>
                          );
                        })}
                    </div>
                  </div>
                ))}

                {v.report_status === "submitted" && noWork && <p role="alert" className="mb-3 font-semibold">No rooms were cleaned. Publishing and payment are blocked. Contact the cleaner and return the report for review.</p>}
                {v.report_status === "submitted" && !noWork && (workReview.length > 0 || manualOnly) && (
                  <div className="mb-3 rounded-xl border border-amber-500 p-3">
                    <h4 className="font-semibold">Review unfinished work before billing</h4>
                    <p>The report is on hold. The 24-hour payment clock has not started.</p>
                    {v.checklist?.team_access_review && <p>Confirm the entry and lock-up details with the cleaner.</p>}
                    {workReview.map(room => <p key={room.name}>{room.name} — {room.skip_reason || (v.checklist?.team_photo_review?.includes(room.name) ? "Confirm the photo exception" : "Check unfinished tasks")}</p>)}
                    {manualOnly && <p>Payment will require the client’s approval.</p>}
                    <p>Confirm what was completed and the full price with the client. If they disagree, keep payment on hold and open an issue or return the report.</p>
                  </div>
                )}
                {v.report_status === "submitted" && !noWork && (
                  <div className="mb-3">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="hero"
                        disabled={acting !== ""}
                        onClick={() => {
                          void (async () => {
                            if ((workReview.length || manualOnly) && !(await askConfirm("Review unfinished work", "Have you checked all exceptions and confirmed the completed work at the full booked price with the client? If not, keep this report on hold.", "Yes, client agreed"))) return;
                          if (v.issue_open && !(await askConfirm("Publish report", "This booking has an OPEN customer issue. Sending this report will close the issue. Automatic payment will stay blocked. Continue?", "Publish report"))) return;
                            void runAction("Publish & notify customer", { action: "send_report", booking_id: v.booking_id, ...(workReview.length || manualOnly ? { reviewed_scope: true } : {}), ...(v.issue_open ? { resolve_issue: true } : {}) }, (j) => {
                            setPublishMsg(
                              j["email_sent"] === true
                                ? "Published. The customer email was sent."
                                : "Published and saved, but the customer email could not be sent — the review period is paused. Check the report email status and publish again to retry.",
                            );
                          });
                          })();
                        }}
                      >
                        Publish & notify customer
                      </Button>
                      <Button
                        variant="outline"
                        disabled={acting !== ""}
                        onClick={() =>
                          void runAction("Preview", { action: "preview_link", booking_id: v.booking_id }, (j) => {
                            if (typeof j["report_url"] === "string") window.open(j["report_url"] as string, "_blank");
                          })
                        }
                      >
                        Preview customer report
                      </Button>
                    </div>
                    {publishMsg && <p className="text-sm mt-2" role="status">{publishMsg}</p>}
                  </div>
                )}

                {(v.report_status === "submitted" || (v.report_status === "sent" && v.issue_open)) && (
                  <div className="my-3 space-y-2">
                    <label className="block">Room for correction
                      <select className="w-full rounded-lg border p-2" value={correctionRoom} onChange={(e) => setCorrectionRoom(e.target.value)}>
                        <option value="">Choose a room</option>{rooms.map((r) => <option key={r.name}>{r.name}</option>)}
                      </select>
                    </label>
                    <label className="block">Task for the cleaner
                      <input className="w-full rounded-lg border p-2" placeholder="What needs to change? (the cleaner sees this note)" value={returnNote} onChange={(e) => setReturnNote(e.target.value)} />
                    </label>
                    <Button variant="outline" disabled={!!acting || !returnNote.trim() || (rooms.length > 0 && !correctionRoom)} onClick={() =>
                      void runAction("Request changes", { action: "return_report", booking_id: v.booking_id, correction_room: correctionRoom || undefined, note: returnNote })}>
                      Request changes
                    </Button>
                  </div>
                )}

                {v.report_status === "sent" && (
                  <div className="mb-3">
                    {/* Cabinets audit (cosmetics): "Report sent to the
                        client" is already the Report block's heading
                        line above — here only the email delivery
                        status, when known. */}
                    {(v.report_email === "sent" || v.report_email === "failed" || v.report_bounced) && (
                      <p className="text-sm">
                        {!v.report_bounced && v.report_email === "sent" ? "Email: sent." : "Client email delivery is unconfirmed."}
                      </p>
                    )}
                    {(v.report_email === "failed" || v.report_bounced) && (
                      <div className="flex flex-wrap gap-2 mt-2">
                        <Button
                          variant="outline"
                          disabled={acting !== ""}
                          onClick={() => void runAction("Re-send report email", { action: "send_report", booking_id: v.booking_id }, (j) => {
                            setPublishMsg(j["journal_repaired"] === true
                              ? "Report email confirmed sent — the review period is running from the original send time. No duplicate email was sent."
                              : j["email_sent"] === true ? "Report email confirmed." : "Email delivery is unconfirmed. Check the address and retry.");
                          })}
                        >
                          Re-send report email
                        </Button>
                      </div>
                    )}

                    {publishMsg && <p className="text-sm mt-2" role="status">{publishMsg}</p>}
                  </div>
                )}

                <details>
                  <summary className="text-sm underline text-muted-foreground cursor-pointer">More</summary>
                  <div className="mt-3 border-t border-border pt-3">
                    <p className="text-sm font-medium mb-2">Upload photos on behalf of cleaner</p>
                    {v.no_photo_zones && <p className="text-sm text-destructive mb-2">Do not photograph: {v.no_photo_zones}</p>}
                    <div className="flex flex-wrap gap-2 items-center">
                      <select className="border border-border rounded-lg px-2 py-2 bg-background text-sm" value={ownerRoom} onChange={(e) => setOwnerRoom(e.target.value)}>
                        {[...rooms.map((r) => r.name), "Other areas"].map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                      <select className="border border-border rounded-lg px-2 py-2 bg-background text-sm" value={ownerKind} onChange={(e) => setOwnerKind(e.target.value as "before" | "after")}>
                        <option value="after">After</option>
                        <option value="before">Existing damage before cleaning</option>
                      </select>
                      <label className="rounded-lg border border-border px-3 py-2 text-sm cursor-pointer">
                        Choose photos
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          className="hidden"
                          disabled={acting !== "" || roomPhotosBlocked(v.checklist, v.no_photo_zones, ownerRoom)}
                          onChange={(e) => {
                            void ownerUpload(e.target.files);
                            e.target.value = "";
                          }}
                        />
                      </label>
                    </div>
                  </div>
                </details>
              </section>

              {/* E. Payment — manual Charge lives in More; server rules unchanged */}
              <section id="block-payment" tabIndex={-1} className="rounded-xl border border-border bg-card p-4 mb-4 scroll-mt-28">
                <h3 className="font-semibold mb-3">Customer payment</h3>
                <p className="text-sm">
                  {money(v.amount_cents)}
                  {v.status === "refunded"
                    ? " · Refunded"
                    : v.charge_waived
                      ? " · Charge waived — no payment due"
                    : v.paid_at
                    ? ` · Paid ${fmtDateET(v.paid_at)}`
                    : noStripeCustomer
                      ? " · No Stripe customer — no card can be charged"
                      : stripeState
                        ? ` · ${stripeLabel(stripeState)}`
                        : " · Not paid yet"}
                </p>
                {v.cleaner_name && !noWork && v.status !== "cancelled" && v.report_status === "sent" && (
                  <p className="mt-2 text-sm text-muted-foreground">Cleaner pay is separate. Pay for completed work within 1–3 business days of the visit, even during a dispute.</p>
                )}
                {/* C9: the saved card, from the status action — shown
                    only when both brand and last4 are known; otherwise
                    the line above (state / no-customer) stands alone. */}
                {cardBrand && cardLast4 && (
                  <p className="text-sm mt-1">
                    Card: {formatCardBrand(cardBrand)} •••• {cardLast4}
                  </p>
                )}
                {/* C4: the 24h auto-charge deadline, from the report
                    send time — and "window passed" once it is gone. */}
                {autoChargeAt && (
                  <p className="text-sm mt-1">
                    {Date.parse(autoChargeAt) > Date.now()
                      ? <>Review window ends {fmtDateTimeET(autoChargeAt)}. If there is no response, charging can start at the next scheduled billing time.</>
                      : "The review window has ended. Automatic charging can run at the next scheduled billing time."}
                  </p>
                )}
                {!isTerminal && manualOnly && !v.issue_ever && !v.issue_open && <p>Automatic payment is off. The client must approve payment.</p>}
                {!isTerminal && !v.charge_waived && (v.issue_ever || v.issue_open) && (
                  <p className="text-sm mt-1">Automatic charging is blocked for this visit. Payment requires the customer’s approval after the issue is resolved.</p>
                )}
                {paymentFailed && !v.issue_open && !v.charge_waived && !isTerminal && (
                  <p className="text-sm text-destructive mt-1">
                    {v.payment_requires_action
                      ? "The bank needs the customer to confirm their card. Ask them to open their report and approve payment; you cannot complete this for them."
                      : "Payment failed — ask the customer to check their card and retry from their report page."}
                  </p>
                )}
                <details className="mt-2">
                  <summary className="text-sm underline text-muted-foreground cursor-pointer">More actions</summary>
                  <Button variant="outline" size="sm" className="mt-3 mr-2" disabled={!!acting} onClick={() => void runAction("Send status email", { action: "resend_status_email", booking_id: v.booking_id })}>Resend status email</Button>
                  <Button variant="outline" size="sm" className="mt-3" disabled={!!acting} onClick={() => {
                    // B5: flipping the test flag hides/shows the
                    // booking in every filter — a fat-finger tap must
                    // not do it silently.
                    void (async () => {
                      if (!(await askConfirm("Mark booking", v.is_test ? "Mark as a real booking? It will show in the normal visit list." : "Mark as a test booking? It will be hidden by the “Hide test bookings” filter.", v.is_test ? "Mark as real booking" : "Mark as test booking"))) return;
                      void runAction("Update test flag", { action: "set_test_booking", booking_id: v.booking_id, is_test: !v.is_test });
                    })();
                  }}>{v.is_test ? "Mark as real booking" : "Mark as test booking"}</Button>
                  {/* C6: detach the saved card — the existing
                      delete_card action, now reachable from the panel.
                      The result (including a Stripe error) is shown
                      by runAction, never swallowed. */}
                  {!noStripeCustomer && (stripeState === "card_ready" || (v.card_confirmed && cardMethod === "none")) && (
                    <Button variant="outline" size="sm" className="mt-3 ml-2" disabled={!!acting} onClick={() => {
                      void (async () => {
                        if (!(await askConfirm("Detach card", "Detach the saved card for this booking? The client will need to save a new card before any charge.", "Detach card"))) return;
                        void runAction("Detach card", { action: "delete_card", booking_id: v.booking_id }, (j) => {
                          if (j["card_deleted"] === true) { setStripeState(""); setCardBrand(""); setCardLast4(""); }
                        });
                      })();
                    }}>Detach card</Button>
                  )}

                  <div className="mt-2">
                    <Button
                      variant="outline"
                      disabled={!!acting || isTerminal || v.can_charge !== true}
                      onClick={() => {
                        // B5: Charge is a real charge — one click must
                        // never fire it. Amount + client name in the
                        // confirm, like the other dangerous actions.
                        void (async () => {
                          if (!(await askConfirm("Charge now", `Charge ${money(v.amount_cents)} to ${v.client_name ?? "this client"} now? This charges the saved card right away.`, "Charge now", true))) return;
                          void runAction("Charge", { action: "charge", booking_id: v.booking_id, amount_cents: v.amount_cents ?? undefined }, undefined, async (j) => {
                            // C16: the server refuses a timer-basis charge
                            // with no delivered reminder (409
                            // needs_reminder_confirm) until the operator
                            // confirms — with the server's own hint text.
                            if (j.error !== "needs_reminder_confirm") return false;
                            const hint = typeof j.hint === "string" && j.hint ? j.hint : "No reminder was sent for this report yet. Confirm to charge without a reminder.";
                            if (!(await askConfirm("Charge without reminder", `${hint} Charge anyway?`, "Charge anyway", true))) return false;
                            void runAction("Charge", { action: "charge", booking_id: v.booking_id, amount_cents: v.amount_cents ?? undefined, confirm_no_reminder: true });
                            return true;
                          });
                        })();
                      }}
                    >
                      Charge {money(v.amount_cents)}
                    </Button>
                    {!isTerminal && !v.charge_waived && !v.issue_open && !v.issue_ever && !manualOnly && !paymentFailed && (
                      <p className="text-sm text-muted-foreground mt-1">
                        {v.can_charge === true
                          ? "Charging will attempt to collect the displayed amount now."
                          : "Charging is unavailable. Check the report and payment status above."}
                      </p>
                    )}
                  </div>
                </details>
              </section>
              </details>
              {/* C: the "Next visit" block is gone from the paid card —
                  it now lives in "More actions" above, so the invitation
                  is still one tap away when a next visit is actually
                  wanted, instead of sitting on every paid card. */}
              {v.status === "cancelled" && events.some(e => e.event === "visit_cancelled" && e.detail?.review_arrival_window === true) && (
                <p className="mb-4 rounded-lg border border-border p-4 text-sm">
                  Review the original confirmation. Its arrival time could not be verified, so no cancellation fee was recorded.
                </p>
              )}
              {/* F. Activity — collapsed by default */}
              <details className="rounded-xl border border-border bg-card p-4 mb-4">
                <summary className="font-semibold cursor-pointer">Activity</summary>
                <ul className="space-y-1 text-sm mt-2">
                  {events.map((e) => {
                    const visibleDetail = e.detail
                      ? Object.fromEntries(Object.entries(e.detail).filter(([k]) => !HIDDEN_DETAIL_KEYS.test(k) && k !== "note"))
                      : {};
                    return (
                      <li key={e.id} className="text-muted-foreground">
                        <span className="text-foreground">{fmtDateTimeET(e.created_at)}</span> — {e.event === "visit_cancelled" && e.detail?.requested_by === "gatehouse"
                          ? (e.detail?.entry_unconfirmed ? "Entry not confirmed before departure. Gatehouse cancelled the visit. No fee." : "Gatehouse cancelled the visit. No fee.")
                          : e.event === "visit_cancelled" && (e.detail?.requested_by === "client" || e.actor === "client")
                            ? "Client requested cancellation" : EVENT_LABELS[e.event] ?? e.event}
                        {typeof e.detail?.note === "string" && e.detail.note ? <> — “{e.detail.note}”</> : null}
                        {Object.keys(visibleDetail).length > 0 && (
                          <details className="ml-4">
                            <summary className="cursor-pointer text-xs underline">Details</summary>
                            <pre className="text-xs whitespace-pre-wrap">{JSON.stringify(visibleDetail, null, 2)}</pre>
                          </details>
                        )}
                      </li>
                    );
                  })}
                  {events.length === 0 && <li className="text-muted-foreground">No events yet.</li>}
                </ul>
              </details>

            </div>
          );
        })()}
        </div>
      </div>
      {/* B3: in-page confirm dialog — replaces native window.confirm
          for every dangerous owner action. Rendered once; askConfirm
          resolves it. Radix AlertDialog never blocks the tab and
          requires an explicit button tap. */}
      <AlertDialog open={confirmDialog !== null}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmDialog?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmDialog?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => closeConfirm(false)}>Back</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => closeConfirm(true)}
              className={confirmDialog?.destructive ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
            >
              {confirmDialog?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default Owner;
