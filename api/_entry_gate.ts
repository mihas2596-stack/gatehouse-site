import { createHash } from "node:crypto";
import { dbRpc, dbSelectStrict, dbUpdateReturning, logEvent, scheduleSnapshotMatch } from "./_db.js";
import { type AccessRow, type EntryMethod, type SecretAction, decryptEntrySecret, encryptEntrySecret, entryExpiresAt, isAccessExpired } from "./_visit_access.js";
import { todayInNewYork } from "./_visit_date.js";
import { parseArrivalWindow } from "../src/lib/arrivalWindow.js";

// Never infer a missing row from a failed read. Access checks fail closed even
// if an expired row has not been removed by retention yet.
export async function readEntry(id: string): Promise<AccessRow | null | undefined> {
  const result = await dbSelectStrict<AccessRow>("gh_visit_access", "visit_id=eq." + encodeURIComponent(id) + "&limit=1");
  return result.ok ? result.rows[0] ?? null : undefined;
}

function fields(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function accessState(row: object, entry: AccessRow | null | undefined, now = Date.now()) {
  const v = fields(row), checklist = fields(v.checklist), response = fields(v.job_response);
  const reclean = v.reclean_status === "scheduled";
  const started = !reclean && !!checklist.started_at;
  const emailOnly = checklist.email_only === true;
  const date = reclean ? v.reclean_date : v.visit_date;
  const cleaner = reclean ? v.reclean_cleaner_id || v.cleaner_id : v.cleaner_id;
  const today = date === todayInNewYork(now);
  const partner = fields(fields(v.cleaner_profile).partner).id;
  // No user-entered plaintext goes into the journal or the client revision.
  // entry_epoch also changes on an A → B → A reassignment or reschedule.
  const revision = createHash("sha256").update(JSON.stringify([
    "entry-v2", v.id, date, v.window, cleaner, partner, reclean, emailOnly, v.entry_epoch,
    v.entry_method, v.entry_detail, v.lockup_on, entry?.id, entry?.updated_at, entry?.expires_at,
    entry?.entry_method, entry?.assigned_cleaner_id, entry?.entry_secret,
  ])).digest("hex");
  const method = entry?.entry_method || v.entry_method;
  const arranged = method === "arrange" || method === "arrange_before";
  // A parking note is not authority to enter an empty home, including
  // when a former "other" arrangement has just lost its guest code.
  const requiresCode = !!entry?.entry_secret || arranged || method === "door_code" || method === "lockbox";
  const usable = entry !== undefined && (!entry || (!isAccessExpired(entry, now) &&
    entry.visit_id === v.id && (!entry.booking_id || entry.booking_id === v.booking_id) &&
    (!entry.assigned_cleaner_id || entry.assigned_cleaner_id === cleaner)));
  const ready = usable && (requiresCode ? Boolean(arranged && cleaner && entry?.assigned_cleaner_id === cleaner &&
    entry.expires_at && Date.parse(entry.expires_at) > now && decryptEntrySecret(entry.entry_secret)?.trim())
    : method === "home" || method === "someone" || method === "other_person");
  const changedAfterStart = started && v.entry_changed_after_start === true;
  const open = !!cleaner && today && ready && !changedAfterStart &&
    (reclean ? !["paid", "cancelled"].includes(String(v.status)) :
      v.status === "confirmed" && !!parseArrivalWindow(String(v.window ?? "")) && !v.report_sent_at &&
      (v.report_status === "none" || (started && v.report_status === "draft")) &&
      response.answer !== "declined" && !["cancel_requested","unreachable"].includes(String(response.access)));
  const confirmed = open && (emailOnly || reclean
    ? checklist.email_access === revision && (emailOnly
        ? ["client","owner"].includes(String(checklist.email_access_source)) : checklist.email_access_source === "phone")
    : response.access === "confirmed" && !!v.entry_epoch && v.entry_phone_epoch === v.entry_epoch);
  const source = !confirmed ? null : !emailOnly ? "phone" : checklist.email_access_source === "client" ? "client" : "owner";
  return { ready, requiresCode, today, started, changedAfterStart, emailOnly, revision, reclean, confirmed, source,
    canConfirm: open && !started && !!v.updated_at };
}

// An authenticated operator must see a positive status from the server, not a
// copy of an old confirmation string cached in their browser.
export async function grantAccess(row: object, entry: AccessRow | null | undefined, source: "owner" | "client" | "phone") {
  const v = fields(row), gate = accessState(row, entry);
  if (!gate.canConfirm || (source === "phone" ? !gate.reclean || gate.emailOnly : !gate.emailOnly)) return false;
  if (gate.confirmed) return true;
  const patch = { ...fields(v.checklist), email_access: gate.revision, email_access_source: source };
  const saved = await dbUpdateReturning<Record<string,unknown>>("gh_visits", scheduleSnapshotMatch({
    id: String(v.id), status: String(v.status), updated_at: String(v.updated_at),
  }), { checklist: patch });
  if (saved?.length !== 1) return false;
  Object.assign(row, saved[0]);
  await logEvent(String(v.id), String(v.booking_id), source === "phone" ? "cleaner" : source,
    source === "phone" ? "reclean_access_confirmed" : source === "client" ? "client_access_confirmed" : "email_access_confirmed",
    { date: gate.reclean ? v.reclean_date : v.visit_date });
  return accessState(row, entry).confirmed;
}

export async function confirmRecleanByPhone(row: object, entry: AccessRow | null | undefined, version: unknown) {
  return version === accessState(row, entry).revision && grantAccess(row, entry, "phone");
}

export function unsafeEntryNote(note: string, secret = "", saved?: AccessRow | null) {
  if (!note.trim()) return false;
  const old = saved?.entry_secret && decryptEntrySecret(saved.entry_secret);
  const contains = (value: string | null | undefined) =>
    !!value?.trim() && note.toLowerCase().includes(value.trim().toLowerCase());
  return contains(secret) || contains(old) ||
    /(?:^|[^\w])\d{3,}|(?:\b(?:pin|passcode|password|combo|combination|code)\b\s*(?:is\s+|[:=#-]\s*)\S+)|\b(?:spare\s+)?key\s+(?:is\s+)?(?:under|inside|behind|beneath|in|by|at)\b/i.test(note);
}

// One row lock protects the encrypted arrangement and the visit projection.
// Never retry a conflict against a different schedule or silently clear a code.
export async function writeEntry(row: object, changes: {
  action: "save" | "delete" | "later" | "note"; method?: EntryMethod; note?: string;
  secret?: string; secretAction?: SecretAction; lockup?: string | null;
}) {
  const v = fields(row);
  const reclean = v.reclean_status === "scheduled";
  const date = reclean ? v.reclean_date : v.visit_date;
  const cleaner = reclean ? v.reclean_cleaner_id || v.cleaner_id : v.cleaner_id;
  const action = changes.secretAction ?? "keep";
  const encrypted = action === "replace" ? encryptEntrySecret(changes.secret?.trim() || "") : null;
  if (action === "replace" && (!encrypted || !changes.secret?.trim())) return "entry_key_missing";
  const result = await dbRpc<{ok:boolean;epoch:string;updated_at:string;error?:string}>("gh_write_visit_entry", {
    p_id: v.id, p_version: v.updated_at, p_action: changes.action, p_method: changes.method ?? null,
    p_note: changes.note?.trim() || null, p_secret: encrypted, p_secret_action: action,
    p_expires: entryExpiresAt(typeof date === "string" ? date : null),
    p_cleaner: cleaner || null, p_lockup: changes.lockup ?? null,
  });
  if (!result?.ok || !result.epoch || !result.updated_at) return result?.error === "entry_changed" ? "entry_changed" : "db_error";
  const checklist = { ...fields(v.checklist) };
  delete checklist.email_access;
  delete checklist.email_access_source;
  Object.assign(row, { entry_epoch: result.epoch, entry_phone_epoch: null, updated_at: result.updated_at,
    entry_changed_after_start: !!checklist.started_at && !reclean, checklist });
  return null;
}
