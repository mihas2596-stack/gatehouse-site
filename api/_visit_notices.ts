import { createHash } from "node:crypto";
import { parseArrivalWindow } from "../src/lib/arrivalWindow.js";
import { clientVisitLink } from "./_booking_links.js";
import { dbConfigured, dbSelectStrict, dbUpdateCount, dbUpdateReturning, logEvent, scheduleSnapshotMatch } from "./_db.js";
import { emailArrivalWindow, emailDate, emailDocument } from "./_email_copy.js";
import { sendPreparedClientEmail } from "./_email_delivery.js";
import { entryIsSettled, loadAccess } from "./_visit_access.js";
import { activeVisitConfirmation, atlantaArrivalMs, todayInNewYork } from "./_visit_date.js";

type Visit = {
  id: string; booking_id: string; client_email?: string | null; is_test?: boolean | null;
  visit_date: string | null; window: string | null;
};
type Upcoming = Visit & {
  status: string; report_sent_at: string | null; updated_at?: string; entry_reminder_sent: boolean | null;
  entry_method: string | null; entry_detail: string | null; entry_notes: string | null;
  email_only?: boolean; started_at?: string | null;
};
type Journal = { event: string; created_at: string; id?: number; detail: Record<string, unknown> | null };
type Notice = "visit_reminder" | "cleaning_started" | "visit_finished";

// Only these typed facts go into the message. Never interpolate instructions,
// notes, report text, addresses or access credentials.
async function notify(v: Visit, kind: Notice, paragraph: string, needsEntry = false) {
  const secretKey = process.env.BOOKING_LINK_SECRET || process.env.STRIPE_SECRET_KEY;
  const providerKey = process.env.RESEND_API_KEY;
  if (!secretKey || !providerKey || !v.client_email || !v.booking_id || !v.visit_date ||
      (v.is_test && process.env.VERCEL_ENV === "production")) return;
  const link = clientVisitLink(secretKey, { bid: v.booking_id, email: v.client_email });
  const heading = kind === "cleaning_started" ? "Your cleaning has started" :
    kind === "visit_finished" ? "Your visit has ended" : "Your upcoming cleaning";
  const date = emailDate(v.visit_date);
  const label = needsEntry ? "Arrange entry" : "View your visit";
  const paragraphs = [kind === "visit_reminder" ? date + " · " + emailArrivalWindow(v.window ?? "") : date, paragraph];
  const scope = createHash("sha256").update(JSON.stringify([v.id, kind, v.visit_date, v.window, v.client_email])).digest("hex");
  const result = await sendPreparedClientEmail({
    secretKey, providerKey, bookingId: v.booking_id, visitId: v.id, kind: `visit-${scope}`,
    body: JSON.stringify({
      from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>", to: [v.client_email],
      reply_to: "hello@gatehousehomecleaning.com",
      subject: (v.is_test ? "[Test] " : "") + (needsEntry ? "Entry details for your cleaning on " + date : heading + " — " + date),
      html: emailDocument({ firstName: "", heading, paragraphs, action: { url: link, label } }),
      text: [heading, ...paragraphs, label + ":\n" + link, "Keep this link private.", "Gatehouse Home Cleaning"].join("\n\n"),
    }),
  });
  return result.ok ? result.id : undefined;
}

// Only called by the winning start/submit transition. Failure to notify must
// never turn a recorded start or a submitted report into a failed transition.
export async function notifyVisitProgress(v: Visit, kind: "cleaning_started" | "visit_finished", locked = false) {
  if (!v.client_email || !v.visit_date || (v.is_test && process.env.VERCEL_ENV === "production")) return;
  try {
    const text = kind === "cleaning_started"
      ? "Your cleaner marked the visit as started. We’ll email your report when it’s ready."
      : "Your cleaning team has finished the visit. Your report is under review. There’s nothing to approve yet." +
        (locked ? " Your cleaner confirmed the door was locked." : "");
    const id = await notify(v, kind, text);
    await logEvent(v.id, v.booking_id, "system", kind + (id ? "_email_sent" : "_email_failed"), id ? { email_id: id } : {});
  } catch { await logEvent(v.id, v.booking_id, "system", kind + "_email_failed"); }
}

const hour = 3600_000;
export function reminderDue(date: string, window: string | null, now: number) {
  const times = parseArrivalWindow(window);
  if (!times) return false;
  const [h, m] = times.start.split(":").map(Number);
  const until = atlantaArrivalMs(date, h * 60 + m) - now;
  return until > 0 && until <= 24 * hour;
}

async function remind(v: Upcoming, now: number) {
  if (!v.visit_date || !v.client_email || !v.booking_id || v.status !== "confirmed" || v.started_at ||
      v.report_sent_at || (v.is_test && process.env.VERCEL_ENV === "production") ||
      !reminderDue(v.visit_date, v.window, now)) return false;
  const history = await dbSelectStrict<Journal>("gh_events",
    `booking_id=eq.${encodeURIComponent(v.booking_id)}&visit_id=eq.${v.id}&event=in.(visit_confirmed,date_proposed,entry_reminder_sent)&order=created_at.desc,id.desc&limit=60`);
  if (!history.ok) return false;
  const confirmation = activeVisitConfirmation(history.rows);
  if (!confirmation || (confirmation.detail?.date && confirmation.detail.date !== v.visit_date) ||
      (confirmation.detail?.window && confirmation.detail.window !== v.window)) return false;
  // A last-minute confirmation already carries the schedule. Don't follow it
  // with a duplicate or promise a day-before email after that point.
  const age = now - Date.parse(confirmation.created_at);
  if (!Number.isFinite(age) || age < hour) return false;
  const sent = history.rows.find(ev => ev.event === "entry_reminder_sent");
  if (sent && (!sent.detail?.visit_date || (sent.detail.visit_date === v.visit_date &&
      (!sent.detail.window || sent.detail.window === v.window)))) return false;
  if (v.entry_reminder_sent && (!sent || !v.updated_at)) return false;
  const guard = scheduleSnapshotMatch(v) + "&visit_date=eq." + v.visit_date + "&report_sent_at=is.null" +
    (v.entry_reminder_sent ? "&entry_reminder_sent=eq.true" : "&or=(entry_reminder_sent.is.null,entry_reminder_sent.eq.false)");
  const rows = await dbUpdateReturning<Upcoming>("gh_visits", guard, { entry_reminder_sent: true });
  if (rows?.length !== 1) return false;
  const claimed = rows[0];
  let id: string | undefined;
  try {
    const needsEntry = !entryIsSettled(await loadAccess(v.id), claimed);
    const instruction = needsEntry ? "Check how your cleaner will get in on your private visit page. " : "";
    const access = v.email_only ? "Confirm access on your visit day on that page or by replying to Gatehouse." :
      "Confirm access when your cleaner calls.";
    id = await notify(claimed, "visit_reminder", instruction + access + " Never send door codes or key locations by email or text.", needsEntry);
    if (!id) return false;
    await logEvent(v.id, v.booking_id, "system", "entry_reminder_sent",
      { visit_date: v.visit_date, window: v.window, email_id: id, needs_entry: needsEntry });
    return true;
  } finally {
    if (!id) await dbUpdateCount("gh_visits", scheduleSnapshotMatch(claimed) + "&entry_reminder_sent=eq.true", { entry_reminder_sent: false });
  }
}

export async function sendVisitReminders(now: number) {
  if (!dbConfigured() || !process.env.RESEND_API_KEY || !(process.env.BOOKING_LINK_SECRET || process.env.STRIPE_SECRET_KEY)) return 0;
  const today = todayInNewYork(now);
  // Include a second calendar boundary across the spring clock change.
  const through = todayInNewYork(now + 24 * hour);
  const result = await dbSelectStrict<Upcoming>("gh_visits",
    `visit_date=gte.${today}&visit_date=lte.${through}&status=eq.confirmed&report_sent_at=is.null&order=visit_date.asc,id.asc&select=id,booking_id,client_email,is_test,visit_date,window,status,updated_at,report_sent_at,entry_reminder_sent,entry_method,entry_detail,entry_notes,email_only:checklist->email_only,started_at:checklist->>started_at`);
  if (!result.ok) throw new Error("visit_reminders_unavailable");
  let count = 0;
  for (const visit of result.rows) {
    try { if (await remind(visit, now)) count++; }
    catch { console.error("visit_reminder_unavailable"); }
  }
  return count;
}
