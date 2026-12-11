import { dbSelectStrict } from "./_db.js";

export type QuoNotice = { key: string; kind: string; state: string; at: string; code?: string };
type Job = { id: string | number; visit_id: string; kind: string; state: string; updated_at: string; error_code?: string | null };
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

// Owner-only metadata. Acknowledging a notice never retries a send, marks
// delivery, changes consent, or hides the next incident on the same order.
export async function loadQuoNotices(ids: string[]) {
  const notices = new Map<string, QuoNotice[]>();
  const delivery = new Map<string, QuoNotice>();
  const configured = process.env.QUO_API_KEY || process.env.QUO_PHONE_NUMBER_ID || process.env.QUO_WEBHOOK_SECRET;
  if (!ids.length || !configured) return { notices, delivery, available: true };
  const filter = "visit_id=in.(" + ids.join(",") + ")";
  const [jobs, events] = await Promise.all([
    readPages<Job>("gh_quo_jobs", filter + "&select=id,visit_id,kind,state,updated_at,error_code&state=in.(" +
      (ids.length === 1 ? "failed,unknown,undelivered,accepted,delivered" : "failed,unknown,undelivered") + ")&order=id.asc"),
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
  for (const j of jobs) {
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
  return { notices, delivery, available: true };
}
