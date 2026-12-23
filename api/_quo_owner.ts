import { dbRpc, dbSelectStrict } from "./_db.js";

export type QuoNotice = { key: string; kind: string; state: string; at: string; code?: string };
type Job = { id: string | number; visit_id: string; kind: string; state: string; updated_at: string; due_at: string; expires_at: string; source_event: number; error_code?: string | null };
type NoticeEvent = { id: number; visit_id: string; event: string; created_at: string; detail?: { key?: string } };

async function readPages<T>(table: string, filter: string) {
  const rows: T[] = [];
  for (let offset = 0; ; offset += 500) {
    const result = await dbSelectStrict<T>(table, filter + "&offset=" + offset + "&limit=500");
    if (!result.ok) return null;
    rows.push(...result.rows);
    if (result.rows.length < 500) return rows;
  }
}

// Count only minutes in the worker's 08:00–20:00 Atlanta delivery window.
// Local calendar arithmetic also handles overnight DST changes.
const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function sendingClock(ms: number) {
  const part = Object.fromEntries(eastern.formatToParts(ms).map(p => [p.type, Number(p.value)]));
  const day = Date.UTC(part.year, part.month - 1, part.day);
  const time = ((part.hour - 8) * 3600 + part.minute * 60 + part.second) * 1000 + ms % 1000;
  return day / 2 + Math.min(12 * 3600000, Math.max(0, time));
}
function lateState(j: Job, now: number) {
  if (j.state === "expired") return "expired";
  if (j.state !== "pending") return null;
  if (Date.parse(j.expires_at) <= now) return "expired";
  const due = Date.parse(j.due_at);
  return Number.isFinite(due) && sendingClock(now) - sendingClock(due) >= 600000 ? "pending" : null;
}

type Snapshot = { date?: string; window?: string; cleaner?: string; start?: string; report_at?: string };
type Context = {
  id: string; phone: string; snapshot: Snapshot;
  gh_visits: {
    status: string; report_status: string; report_sent_at: string | null; issue_open: boolean;
    charge_waived: boolean; payment_intent_id: string | null; report_email_id: string | null;
    gh_quo_schedule: Snapshot | null; gh_quo_report: number | null; gh_quo_payment_event: number | null;
  };
};

// These are read-only computed fields from the existing worker migration.
// Don't claim, retry or generate a job just to check its relevance.
function current(j: Job, { snapshot, gh_visits: v }: Context, today: string) {
  if (["confirmed", "changed", "reminder"].includes(j.kind)) {
    const s = v.gh_quo_schedule;
    return v.status === "confirmed" && s?.date && s.date >= today && s.date === snapshot.date &&
      s.window === snapshot.window && s.cleaner === snapshot.cleaner &&
      Date.parse(s.start ?? "") === Date.parse(snapshot.start ?? "");
  }
  if (v.status !== "report_sent" || v.report_status !== "sent" || v.issue_open || v.charge_waived ||
    !v.report_email_id || Date.parse(v.report_sent_at ?? "") !== Date.parse(snapshot.report_at ?? "")) return false;
  if (j.kind === "payment_issue") return Boolean(v.gh_quo_payment_event);
  return j.kind === "report" && v.gh_quo_report && !v.gh_quo_payment_event && !v.payment_intent_id;
}

function superseded(job: Job, jobs: Job[]) {
  return jobs.some(other => other.visit_id === job.visit_id && other.source_event > job.source_event &&
    (other.kind === job.kind || (["confirmed", "changed"].includes(job.kind) && ["confirmed", "changed"].includes(other.kind))) &&
    ["accepted", "delivered"].includes(other.state));
}

// Owner-only metadata. Acknowledging a notice never retries a send, marks
// delivery, changes consent, or hides the next incident on the same order.
export async function loadQuoNotices(ids: string[]) {
  const notices = new Map<string, QuoNotice[]>();
  const delivery = new Map<string, QuoNotice>();
  const configured = process.env.QUO_API_KEY || process.env.QUO_PHONE_NUMBER_ID || process.env.QUO_WEBHOOK_SECRET;
  if (!ids.length || !configured) return { notices, delivery, available: true };
  const filter = "visit_id=in.(" + ids.join(",") + ")";
  const [jobs, events] = await Promise.all([
    readPages<Job>("gh_quo_jobs", filter + "&select=id,visit_id,kind,state,updated_at,error_code,due_at,expires_at,source_event" +
      "&state=in.(failed,unknown,undelivered,accepted,delivered,pending,expired)&order=id.asc"),
    readPages<NoticeEvent>("gh_events", filter + "&select=id,visit_id,event,created_at,detail&event=in.(quo_help_requested,quo_attention_reviewed)&order=id.asc"),
  ]);
  if (!jobs || !events) return { notices, delivery, available: false };
  const reviewed = new Set(events.filter(e => e.event === "quo_attention_reviewed").map(e => e.visit_id + ":" + e.detail?.key));
  function add(visit: string, notice: QuoNotice) {
    if (reviewed.has(visit + ":" + notice.key)) return;
    const entries = notices.get(visit) ?? [];
    entries.push(notice);
    notices.set(visit, entries);
  }
  const now = Date.now();
  const late = jobs.filter(j => lateState(j, now) && j.kind !== "cancelled" && !superseded(j, jobs));
  let available = true;
  if (late.length) {
    const context = await readPages<Context>("gh_quo_jobs", filter +
      "&state=in.(pending,expired)&select=id,phone,snapshot,gh_visits!inner(status,report_status,report_sent_at,issue_open," +
      "charge_waived,payment_intent_id,report_email_id,gh_quo_schedule,gh_quo_report,gh_quo_payment_event)&order=id.asc");
    if (!context) available = false;
    const byId = new Map(context?.map(c => [c.id, c]));
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
    const phones = new Map<string, Promise<string | null>>();
    await Promise.all(late.map(async j => {
      const c = byId.get(String(j.id));
      if (!c?.gh_visits || !current(j, c, today)) return;
      // Reuse the worker's consent check, including STOP and legacy blocks.
      if (!phones.has(j.visit_id)) phones.set(j.visit_id, dbRpc<string>("gh_quo_phone", { p_visit: j.visit_id }));
      if (!c.phone || await phones.get(j.visit_id) !== c.phone) return;
      const state = lateState(j, now)!;
      add(j.visit_id, {
        key: "j:" + j.id + ":" + state, kind: j.kind, state,
        at: state === "expired" ? j.expires_at : j.due_at,
      });
    }));
  }
  for (const j of jobs) {
    if (j.state === "pending" || j.state === "expired") continue;
    const safeCode = /^(http_[1-5]\d{2}|transport|invalid_acknowledgment|recipient_ineligible|message_unavailable|provider_opt_out|attempt_timeout|carrier_delivery)$/.test(j.error_code ?? "");
    const notice = { key: "j:" + j.id + ":" + j.state, at: j.updated_at, kind: j.kind, state: j.state, ...(safeCode ? { code: j.error_code! } : {}) };
    const prior = delivery.get(j.visit_id);
    if (!prior || notice.at > prior.at) delivery.set(j.visit_id, notice);
    if (["failed", "unknown", "undelivered"].includes(j.state)) add(j.visit_id, notice);
  }
  for (const e of events) {
    if (e.event === "quo_help_requested") add(e.visit_id, { key: "h:" + e.id, at: e.created_at, kind: "help", state: "requested" });
  }
  for (const entries of notices.values()) entries.sort((a, b) => b.at.localeCompare(a.at));
  return { notices, delivery, available };
}
