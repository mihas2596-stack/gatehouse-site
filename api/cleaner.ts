import { accessState, confirmRecleanByPhone, readEntry } from "./_entry_gate.js";
import { jobDispatch, dispatchChoices, dispatchWindow } from "./_job_response.js";
import { readPriority } from "./_visit_priority.js";
import { notifyVisitProgress } from "./_visit_notices.js";
import { sendReportEmail } from "./_report_delivery.js";
import { loadBookingFrequency } from "./_booking_frequency.js";
import { gatehouseSiteOrigin } from "./_origin.js";
// Cleaner cabinet API — one token-scoped visit per link.
//   GET  /api/cleaner?ct=...            → visit view (scope, checklist, photos)
//   POST /api/cleaner {ct, action}     → checklist | photo_sign | photo_register
//                                         | photo_delete | submit
//
// Legacy tokens are random (32 bytes); v2 tokens are deterministic HMAC
// derivations (see api/_cleaner_link.ts). Either way only the SHA-256 hash
// is stored on the visit row, with an expiry. A link opens exactly one visit: the cleaner
// cannot see other bookings, prices beyond the visit scope, or any payment
// data. Photos live in a private Supabase bucket; the page receives
// short-lived signed URLs, and uploads go straight to Storage with a
// signed upload URL (bytes never pass through this function).

import { reportReplyAddress } from "./_report_reply.js";
import { ownerNotificationEmail, ownerPanelUrl } from "./_owner_email.js";
import {
  dbConfigured,
  dbSelect,
  dbSelectStrict,
  dbInsert,
  dbRpc,
  dbUpsert,
  dbUpdate,
  dbUpdateCount,
  dbUpdateReturning,
  logEvent,
  storageSignUpload,
  storageSignDownload,
  storageRemove,
  storageObjectInfo,
  ALLOWED_PHOTO_TYPES,
  MAX_PHOTO_BYTES,
  hashToken,
  tokenHashEquals,
} from "./_db.js";
// G3: isFutureVisitDate lives in api/_visit_date.ts — the shared,
// calendar-validated copy (an impossible date like "2026-13-40" is
// never future). The regex-only local copy used to read it as future.
// Re-exported so existing imports keep working.
import { activeVisitConfirmation, confirmedDateOf, effectiveVisitDate, isFutureVisitDate, todayInNewYork, visitDateStartNYMs } from "./_visit_date.js";
export { isFutureVisitDate };
// M5: orphan accounting — objects signed for upload but never
// registered are listed from Storage and counted against the cap.
import { countUnregisteredObjects, storageListObjects, ORPHAN_LIST_MAX } from "./_storage-cleanup.js";
import { submittedBy, partnerIssuance, teamScope, combineTeamWork, type TeamRole, type TeamProfile } from "./_team.js";
import { cleanerLinkSecretCandidates, mintCleanerLinkV2, verifyCleanerLinkV2 } from "./_cleaner_link.js";
import { photoBlocked, isCleanerPhotoKind, CLEANER_PHOTO_URL_TTL_SECONDS, photoDownloadTtl, photoPublicationSentAt } from "./_photo_policy.js";
import { loadPhotoPublications } from "./_photo_retention.js";
import { buildWorkRooms } from "./_work_scope.js";
import { allRoomsSkipped, scopeReviewRooms, teamReviewRooms, teamApprovalOnly, roomNeeds, skipNeedsOwner, roomPhotosBlocked, type Checklist, type ChecklistRoom, type CleanerConcern } from "./_room_report.js";
import { emailReviewDeadline, reportEmail } from "./_email_copy.js";
import { cleanerEntryView, deleteAccess } from "./_visit_access.js";
import { createHash, createCipheriv, randomBytes } from "node:crypto";

type Req = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

type ChecklistItem = { label: string; done: boolean };
type VisitRow = {
  id: string;
  booking_id: string;
  client_name: string | null;
  service: string | null;
  visit_date: string | null;
  window: string | null;
  address: string | null;
  access_notes: string | null;
  no_photo_zones: string | null;
  checklist: Checklist;
  report_status: string;
  report_sent_at?: string | null;
  report_bounced?: boolean | null;
  issue_open?: boolean | null;
  issue_ever?: boolean | null;
  amount_cents?: number | null;
  client_email?: string | null;
  is_test?: boolean | null;
  lockup_on?: string | null;
  entry_changed_after_start?: boolean;
  entry_method?: string | null; entry_detail?: string | null; entry_notes?: string | null;
  cleaner_profile?: TeamProfile | null;
  cleaner_id?: string | null;
  cleaner_token_hash: string | null;
  cleaner_token_expires: string | null;
  cleaner_link_version?: string | null;
  cleaner_link_issuance?: string | null;
  status: string;
  // M2: the row's updated_at is the checklist revision token —
  // dbUpdate/dbUpdateCount stamp it on every write, so a client that
  // echoes the value it loaded gets a 409 when another writer moved
  // the row first. No new column needed.
  updated_at?: string | null;
  // Re-clean (task 4, 12.11.2026): the `reclean_*` columns
  // (migration 20261112_reclean_fields). Absent (not yet migrated) =
  // undefined at runtime, which reads as "no re-clean arranged" and
  // the journal (issue_resolved / issue_decision) is the fallback.
  reclean_date?: string | null;
  reclean_cleaner_id?: string | null;
  reclean_cleaner_name?: string | null;
  reclean_status?: string | null;
};

type PhotoRow = {
  id: string;
  room: string;
  storage_path: string;
  kind: string;
  note: string | null;
  created_at: string;
};

const FROM_EMAIL = "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>";
const EDITABLE = new Set(["none", "draft", "returned"]);

// M5 / LB-16: at most this many signed-but-UNREGISTERED cleaner
// uploads may pile up for one visit. This is a bound on the orphan
// pile-up (sign-then-abandon), NOT a cap on signatures and NOT a cap
// on photos: registered photos do not count (they are capped at 60
// on register instead), and unregistered client-issue objects
// (visits/<id>/client-issue/...) are excluded from the count — they
// are the client's evidence, not the cleaner's uploads. The periodic
// cleanup in api/_storage-cleanup.ts removes the rest.
const MAX_UNREGISTERED_CLEANER_UPLOADS = 10;

const roomSlug = (room: string): string =>
  room.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "room";

export function sanitizeChecklist(raw: unknown): Checklist | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { rooms?: unknown; problem_note?: unknown };
  if (!Array.isArray(c.rooms) || c.rooms.length === 0 || c.rooms.length > 64) return null;
  const rooms: ChecklistRoom[] = [];
  for (const r of c.rooms as Array<Record<string, unknown>>) {
    // B7: a one-letter "room" is never a real room — it is a split-string
    // corruption ("Home off…" → "H","o","m","e",…) that blocks the cleaner
    // from ever submitting the report (every room needs an after photo
    // or a skip reason). Reject the whole payload, like any malformed one.
    if (!r || typeof r.name !== "string" || r.name.trim().length < 2 || !Array.isArray(r.items) || r.items.length > 40) return null;
    const items: ChecklistItem[] = [];
    for (const it of r.items as Array<Record<string, unknown>>) {
      if (!it || typeof it.label !== "string") return null;
      items.push({ label: it.label.slice(0, 120), done: it.done === true });
    }
    const room: ChecklistRoom = { name: r.name.trim().slice(0, 60), items };
    if (typeof r.skip_reason === "string" && r.skip_reason.trim()) {
      room.skip_reason = r.skip_reason.slice(0, 200);
    }
    if (r.result !== undefined) {
      if (r.result !== "complete" && r.result !== "partial" && r.result !== "skipped") return null;
      room.result = r.result;
    }
    if (room.result === "skipped" && r.client_requested_skip === true) room.client_requested_skip = true;
    if (r.no_photos === true) room.no_photos = true;
    if (rooms.some((other) => other.name.toLowerCase() === room.name.toLowerCase())) return null;
    rooms.push(room);
  }
  const out: Checklist = { rooms };
  if (typeof c.problem_note === "string") out.problem_note = c.problem_note.slice(0, 1000);
  if (JSON.stringify(out).length > 64_000) return null;
  return out;
}

// A published report gets a separate, single-cleaner follow-up. Before
// publication only the person responsible for a returned room may edit it.
function hasPair(v: VisitRow) {
  return !!v.cleaner_profile?.partner?.id && !v.reclean_status?.match(/^(scheduled|submitted|completed)$/) &&
    (v.report_status !== "returned" || !!v.checklist?.team_correction) && !v.checklist?.previous_report;
}

// One cleaner can be assigned a return visit after a complaint. The
// original room split and all work outside the correction stay immutable.
function workFor(all: Checklist, role?: TeamRole): Checklist {
  if (role) return teamScope(all, role);
  if (!all.lead_done || !all.previous_report || !all.correction) return all;
  const room = all.correction.room;
  return { ...all, rooms: all.rooms.filter(r => r.name === room), problem_note: all.correction_note,
    concerns: all.concerns?.filter(c => c.room === room) };
}

function mergeSingleWork(all: Checklist, scope: Checklist, edits: Checklist): Checklist {
  const part = mergeRoomWork(scope, edits);
  if (scope === all) return part;
  return { ...all, rooms: all.rooms.map(room => part.rooms.find(r => r.name === room.name) ?? room),
    correction_note: part.problem_note };
}

function revisionFor(v: VisitRow, role?: TeamRole) {
  return role ? (v.checklist?.team_revisions?.[role] ?? "team-initial-" + role) : v.updated_at ?? null;
}

async function resolveVisit(
  token: string,
): Promise<{ visit: VisitRow; restricted?: boolean; role?: TeamRole } | { error: string; status: number }> {
  if (!dbConfigured()) return { error: "db_not_configured", status: 501 };
  if (!token || token.length < 20 || token.length > 200) {
    return { error: "invalid_link", status: 200 };
  }
  // v2 deterministic tokens: strict verification — structure, HMAC under
  // the server secret, issuance recorded on the row, and the stored hash
  // of the finished token. A v2 token never falls through to the legacy
  // hash lookup, and a missing secret fails closed (legacy links still
  // work below).
  if (token.startsWith("ct2.")) {
    // Try every candidate secret (env first, derived fallback) so links
    // minted before the env secret was added keep opening afterwards.
    let verified: ReturnType<typeof verifyCleanerLinkV2> = null;
    let verifiedSecret = "";
    for (const secret of cleanerLinkSecretCandidates()) {
      verified = verifyCleanerLinkV2(secret, token);
      if (verified) { verifiedSecret = secret; break; }
    }
    if (!verified) return { error: "invalid_link", status: 200 };
    // H7: a DB read error is a 502, never "invalid link" — a dead
    // database must not tell the cleaner their link is bad.
    const v2Rows = await dbSelectStrict<VisitRow>(
      "gh_visits",
      `id=eq.${verified.visitId}&limit=1`,
    );
    if (!v2Rows.ok) return { error: "db_unavailable", status: 502 };
    const visit = v2Rows.rows[0];
    if (!visit) return { error: "invalid_link", status: 200 };
    const issuance = visit.cleaner_link_issuance;
    const partner = visit.cleaner_profile?.partner;
    const second = hasPair(visit) && partner && issuance &&
      verified.issuanceId === partnerIssuance(verifiedSecret, issuance, partner.id);
    const leadToken = second ? mintCleanerLinkV2(verifiedSecret, visit.id, issuance!) : token;
    if (
      visit.cleaner_link_version !== "v2" ||
      (!second && issuance !== verified.issuanceId) ||
      !visit.cleaner_token_hash ||
      !tokenHashEquals(hashToken(leadToken), visit.cleaner_token_hash)
    ) {
      return { error: "invalid_link", status: 200 };
    }
    if (visit.cleaner_token_expires && !(Date.parse(visit.cleaner_token_expires) > Date.now())) {
      return { error: "link_expired", status: 410 };
    }
    // C12: a paid or cancelled visit no longer needs a working
    // cleaner link — but the link lives until expiry, so a leaked or
    // forwarded token would still show the client's address. The
    // token still resolves (the owner preview and the cleaner's own
    // history keep working), but the view is a summary only: no
    // address, no entry, no phone, no photos (see view()).
    return { visit, role: hasPair(visit) ? second ? "partner" : "lead" : undefined, restricted: visit.status === "paid" || visit.status === "cancelled" || visit.status === "refunded" };
  }
  // H7: a DB read error is a 502, never "invalid link" — a dead
  // database must not tell the cleaner their link is bad.
  const legacyRows = await dbSelectStrict<VisitRow>(
    "gh_visits",
    `cleaner_token_hash=eq.${hashToken(token)}&limit=1`,
  );
  if (!legacyRows.ok) return { error: "db_unavailable", status: 502 };
  const visit = legacyRows.rows[0];
  if (!visit) return { error: "invalid_link", status: 200 };
  if (hasPair(visit)) return { error: "invalid_link", status: 200 };
  if (visit.cleaner_token_expires && !(Date.parse(visit.cleaner_token_expires) > Date.now())) {
    return { error: "link_expired", status: 410 };
  }
  return { visit, restricted: visit.status === "paid" || visit.status === "cancelled" || visit.status === "refunded" };
}

/** M1: validate a cleaner-supplied checklist against the stored
 * work-scope rooms. The row's checklist IS the booking-time scope
 * (buildWorkRooms in api/send-contact-email.ts); every save was
 * validated against the stored scope before it, so the scope can only
 * ever change by a validated write — a fake one-room checklist can
 * never become the scope. The room-name SET must match exactly: no
 * dropped rooms, no invented rooms. An empty stored scope (legacy row
 * with no rooms) has nothing to check against and fails open. */
export function checklistRoomMismatch(
  stored: Checklist | null | undefined,
  incoming: Checklist,
): { missing: string[]; unknown: string[] } {
  const expectedByLower = new Map<string, string>();
  for (const r of stored?.rooms ?? []) {
    const key = r.name.trim().toLowerCase();
    if (key && !expectedByLower.has(key)) expectedByLower.set(key, r.name.trim());
  }
  if (expectedByLower.size === 0) return { missing: [], unknown: [] };
  const incomingByLower = new Map<string, string>();
  for (const r of incoming.rooms) {
    const key = r.name.trim().toLowerCase();
    if (key && !incomingByLower.has(key)) incomingByLower.set(key, r.name.trim());
  }
  return {
    missing: [...expectedByLower.entries()]
      .filter(([key]) => !incomingByLower.has(key))
      .map(([, name]) => name),
    unknown: [...incomingByLower.entries()]
      .filter(([key]) => !expectedByLower.has(key))
      .map(([, name]) => name),
  };
}

/** MB-09 / DA-35: validate checklist item LABELS against the visit's
 * task-list scope — the STORED checklist, the same authority M1 uses
 * for room names. sanitizeChecklist only bounds lengths — a cleaner
 * could otherwise rename/add items and have them published verbatim
 * in the client's report. A label is valid only when the same-named
 * room of the scope carries exactly that label (per room, not union:
 * a kitchen task does not belong in a bathroom). Rooms absent from
 * the scope are skipped here — the M1 room-set check owns those.
 * An empty scope fails open, like M1: a legacy row stores no
 * checklist, so there is nothing to check against (the MA-03 seed is
 * a display/healing fallback, not a validation authority for a row
 * whose real scope is unknown — and seed labels are canonical
 * buildWorkRooms labels, so a UI-driven submit of the seeded
 * checklist passes any scope it is checked against). */
export function findUnknownChecklistLabels(
  scope: Checklist | null | undefined,
  incoming: Checklist,
): string[] {
  const scopeByLower = new Map<string, Set<string>>();
  for (const r of scope?.rooms ?? []) {
    const key = r.name.trim().toLowerCase();
    if (!key) continue;
    if (!scopeByLower.has(key)) scopeByLower.set(key, new Set());
    for (const it of r.items) scopeByLower.get(key)!.add(it.label);
  }
  if (scopeByLower.size === 0) return [];
  const unknown: string[] = [];
  for (const r of incoming.rooms) {
    const allowed = scopeByLower.get(r.name.trim().toLowerCase());
    if (!allowed) continue;
    for (const it of r.items) {
      if (!allowed.has(it.label)) unknown.push(it.label);
    }
  }
  return unknown;
}

/** MA-03 / DA-17: the effective work scope for a visit. The stored
 * checklist IS the scope for normal rows, but a pre-checklist row
 * stores null (or an empty room list) — it has no scope to check
 * against, and the old submit code dereferenced it at
 * `checklist.submitted_at` (500, before the CAS) while GET showed 0
 * rooms with Finish enabled. Seed the standard scope — the same
 * buildWorkRooms call booking-action uses for new rows (no dimensions
 * are stored in booking metadata, so this is Kitchen + Bathroom(s) +
 * Bedroom(s) + Living room; deep / move-in-out adds the extra tasks).
 * The seed is derived, never written by GET: the first checklist save
 * or the submit CAS stores it on the row, healing the legacy row. */
export function effectiveChecklist(visit: { checklist?: Checklist | null; service?: string | null }): Checklist {
  if (visit.checklist?.rooms?.length) return visit.checklist;
  return { rooms: buildWorkRooms({ deep: /deep|move-in/i.test(visit.service ?? "") }) };
}

/** M2: optimistic-concurrency check for checklist saves. The client
 * sends the checklist_revision it loaded (the row's updated_at, as
 * returned by GET); a different stored value means another writer
 * saved first and this write is stale. No revision sent (old clients)
 * or an unparseable value fails open — the save proceeds, as before. */
export function checklistRevisionStale(
  storedUpdatedAt: string | null | undefined,
  expectedRevision: unknown,
): boolean {
  if (typeof expectedRevision !== "string" || !expectedRevision) return false;
  const storedMs = Date.parse(storedUpdatedAt ?? "");
  const expectedMs = Date.parse(expectedRevision);
  if (!Number.isFinite(storedMs) || !Number.isFinite(expectedMs)) return false;
  return storedMs !== expectedMs;
}

/** M4: the re-clean date from the journal, the fallback for rows
 * arranged before migration 20261112_reclean_fields — the row's
 * reclean_* columns may not exist yet. DA-01: the date lives on the
 * issue_decision event (issue_arrange_reclean logs reclean_date
 * there); the legacy resolve path logs it on issue_resolved instead.
 * A date counts only when the latest decision was a re-clean (or no
 * decision event survives in the journal window); any other decision
 * means no re-clean was arranged. When both events exist, the NEWER
 * agreement wins — the arrange path leaves the issue open, so a
 * later legacy resolve can re-agree the date; a dateless newer
 * agreement means no date is agreed. */
/** MB-06: the journal read for the re-clean date is strict — a DB
 * failure returns null (journal unreadable) instead of "" (no
 * re-clean). The submit gate fails closed on null (502) rather than
 * letting the cleaner submit before a re-clean date it cannot see. */
async function journalRecleanDate(visitId: string): Promise<string | null> {
  const decisionRes = await dbSelectStrict<{ detail: { decision?: string; reclean_date?: string } | null; created_at: string }>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.issue_decision&order=created_at.desc&limit=1`,
  );
  if (!decisionRes.ok) return null;
  const decision = decisionRes.rows;
  const decided = decision[0]?.detail?.decision;
  if (typeof decided === "string" && decided !== "reclean") return "";
  const resolvedRes = await dbSelectStrict<{ detail: { reclean_date?: string } | null; created_at: string }>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.issue_resolved&order=created_at.desc&limit=1`,
  );
  if (!resolvedRes.ok) return null;
  const resolved = resolvedRes.rows;
  const valid = (d: unknown): string =>
    typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
  const dValid = valid(decision[0]?.detail?.reclean_date);
  const rValid = valid(resolved[0]?.detail?.reclean_date);
  if (decision[0] && resolved[0]) {
    return resolved[0].created_at > decision[0].created_at ? rValid : dValid;
  }
  return dValid || rValid;
}

export function missingRooms(checklist: Checklist, photos: { room: string; kind: string }[], zones: string | null = null): string[] {
  const names = checklist.rooms.map(r => r.name);
  return checklist.rooms.filter((r) => roomNeeds(r, photos, zones, names)).map((r) => r.name);
}

// Keep the booked tasks and the owner's decisions when a phone saves an older draft.
function mergeRoomWork(scope: Checklist, edits: Checklist): Checklist {
  return { ...scope, problem_note: edits.problem_note, rooms: scope.rooms.map((r) => {
    const edit = edits.rooms.find((item) => item.name.toLowerCase() === r.name.toLowerCase())!;
    return { ...edit, name: r.name, items: r.items.map((it) => ({
      ...it, done: edit.items.find((incoming) => incoming.label === it.label)?.done ?? it.done,
    })) };
  }) };
}

function submissionState(visit: VisitRow) {
  return { ok: true, already: true, report_status: visit.report_status,
    published: visit.report_status === "sent", email_sent: visit.report_status === "sent" && visit.report_bounced === false,
    held: visit.report_status === "submitted" && (teamReviewRooms(visit.checklist).length > 0 || !!visit.checklist?.team_access_review || visit.issue_open === true || !!visit.checklist?.previous_report || visit.reclean_status === "submitted") };
}

async function photosOf(visitId: string): Promise<PhotoRow[]> {
  return dbSelect<PhotoRow>(
    "gh_photos",
    `visit_id=eq.${visitId}&order=created_at.asc&limit=200`,
  );
}

/** LB-15 / DA-33: magic-byte check for a claimed photo type. The
 * Content-Type the register path checks comes from a Storage HEAD —
 * the uploader sets it on PUT, so it proves nothing about the bytes.
 * Mirror of the JPEG SOI check for client issue photos (api/report.ts):
 * require the file's own leading bytes to match its claimed type.
 * Pure — exported for tests. */
export function photoMagicMatches(contentType: string, head: Uint8Array): boolean {
  const startsWith = (bytes: number[]): boolean =>
    bytes.every((b, i) => head[i] === b);
  switch (contentType) {
    case "image/jpeg":
      // SOI marker FF D8 FF.
      return head.length >= 3 && startsWith([0xff, 0xd8, 0xff]);
    case "image/png":
      return head.length >= 8 && startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/webp":
      // RIFF....WEBP (WEBP tag at offset 8).
      return head.length >= 12 && startsWith([0x52, 0x49, 0x46, 0x46]) &&
        head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
    case "image/heic":
    case "image/heif": {
      // ftyp box at offset 4 + a still-image brand.
      if (head.length < 12) return false;
      if (!(head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70)) return false;
      const brand = String.fromCharCode(head[8], head[9], head[10], head[11]);
      return ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"].includes(brand);
    }
    default:
      return false;
  }
}

/** Sniff the first bytes of a stored object through a short-lived
 * signed URL (Range request — 16 bytes are enough for every type
 * above). Returns true (bytes match the claimed type), false (bytes
 * positively mismatch — reject the file), or null (the bytes could
 * not be read at all — the caller fails OPEN to the HEAD check, so a
 * transient Storage read never blocks the cleaner's work). */
async function sniffPhotoMagicBytes(storagePath: string, contentType: string): Promise<boolean | null> {
  try {
    const signed = await storageSignDownload(storagePath, 120);
    if (!signed) return null;
    const r = await fetch(signed, {
      headers: { Range: "bytes=0-15" },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length === 0) return null;
    return photoMagicMatches(contentType, buf);
  } catch {
    return null;
  }
}

/** A visit counts as confirmed only when the owner confirmed it: the
 * visit_confirmed journal event is the proof. Row status alone cannot
 * prove it — submit overwrites status to report_submitted, so a
 * submitted row may or may not have been confirmed first. */
async function visitConfirmed(visitId: string): Promise<boolean | null> {
  type ConfirmationEvent = { id?: number; detail: Record<string, unknown> | null; created_at: string };
  const confirmations = await dbSelectStrict<ConfirmationEvent>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.visit_confirmed&order=created_at.desc,id.desc&limit=1`,
  );
  if (!confirmations.ok) return null;
  if (!confirmations.rows.length) return false;
  const proposals = await dbSelectStrict<ConfirmationEvent>(
    "gh_events",
    `visit_id=eq.${visitId}&event=eq.date_proposed&detail->>alt_dates=not.is.null&order=created_at.desc,id.desc&limit=1`,
  );
  if (!proposals.ok) return null;
  return activeVisitConfirmation([
    ...confirmations.rows.map((row) => ({ ...row, event: "visit_confirmed" })),
    ...proposals.rows.map((row) => ({ ...row, event: "date_proposed" })),
  ]) !== null;
}

// Payment-date gate (B): a visit may be reported on or after its date,
// never before. The rule itself is the shared isFutureVisitDate from
// api/_visit_date.ts (calendar-validated); the date it is applied to
// is effectiveGateDate below — the SAME rule as the client approve
// gate in api/report.ts (G3): the re-clean date when one is scheduled,
// else the effective visit date (confirmed date when set, else the
// scheduled date). A future date means the cleaning has not happened
// yet, so no report and no payment may exist for it.
export function effectiveGateDate(
  recleanDate: string,
  confirmedDate: string,
  visitDate: string | null | undefined,
): string {
  return recleanDate || effectiveVisitDate(confirmedDate, visitDate);
}

async function view(visit: VisitRow, restricted: boolean, role: TeamRole | undefined, token: string, preview: boolean) {
  const full = effectiveChecklist(visit);
  const scope = workFor(full, role);
  const second = role === "partner";
  const done = !!role && !!(submittedBy(full, role) || full.submitted_at && !EDITABLE.has(visit.report_status));
  const otherRooms = role ? full.rooms.filter(r => !scope.rooms.includes(r)) : [];
  const teammateSubmitted = !!role && !!submittedBy(full, second ? "lead" : "partner");
  const unfinished = teammateSubmitted ? scopeReviewRooms(otherRooms).map(r => r.name) : [];
  const team = role ? {
    role, submitted: done, teammate_submitted: teammateSubmitted, partner_done: !!full.partner_done,
    review_required: unfinished.length > 0,
    ...(unfinished.length ? { unfinished_rooms: unfinished } : {}),
    your_name: second ? visit.cleaner_profile?.partner?.name : visit.cleaner_profile?.lead_name,
    teammate: second ? visit.cleaner_profile?.lead_name : visit.cleaner_profile?.partner?.name,
    own_rooms: scope.rooms.map(r => r.name),
    other_rooms: otherRooms.map(r => r.name),
    completed: full.rooms.filter(r => r.result).length, total: full.rooms.length,
  } : undefined;
  const firstName = (visit.client_name ?? "").trim().split(/\s+/)[0] ?? "";
  const confirmation = await visitConfirmed(visit.id);
  if (confirmation === null) return { ok: false, error: "db_unavailable" };
  const confirmed = confirmation === true;
  const dispatch = jobDispatch(visit);
  const held = dispatch?.answer === "declined" || dispatch?.access === "cancel_requested";
  const access = restricted || held || !EDITABLE.has(visit.report_status) ? null : await readEntry(visit.id);
  const gate = accessState(visit, access);
  const emailPending = !restricted && !held && gate.emailOnly && !gate.started && EDITABLE.has(visit.report_status) &&
    (!confirmed || !gate.confirmed);
  if (restricted || done || held || emailPending || (second && !confirmed)) {
    // C12: paid/cancelled visit — summary only. No address, no entry,
    // no phone, no client notes, no photos, no checklist: a forwarded
    // link must not hand a stranger the client's home details after
    // the job is done. The client report itself is untouched — it
    // lives behind the client's own /report link, not this one.
    return {
      ok: true,
      restricted: true,
      ...(done && !restricted ? { team, report_held: submissionState(visit).held } : {}),
      ...(emailPending ? { email_pending: true, email_only: true, team } : {}),
      ...((held || (emailPending && !second)) ? { dispatch } : {}),
      confirmed,
      visit: {
        service: visit.service,
        date: gate.reclean ? visit.reclean_date : visit.visit_date,
        window: gate.reclean ? null : visit.window,
        address: null,
        access_notes: null,
        entry_choice: { method: null, detail: null, notes: null },
        entry: null,
        client_notes: null,
        no_photo_zones: null,
        client_name: done || held || emailPending ? null : visit.client_name,
        client_first_name: done || held || emailPending ? "" : firstName,
        client_phone: null,
      },
      checklist: { rooms: [] },
      photos: [],
      report_status: visit.report_status,
      report_bounced: visit.report_bounced ?? false,
      cancelled: visit.status === "cancelled",
      editable: false,
      owner_note: null,
    };
  }
  const { loadClientPhone } = await import("./_client_contact.js");
  // MB-06: secondary reads are strict — a DB failure must not
  // silently render as "no photos / no issue / no re-clean". Each
  // failed read falls back to its empty value (fail closed: rooms
  // look not ready, no issue shown) and marks the view degraded, so
  // the client can say so instead of showing an empty state as fact.
  let degraded = access === undefined;
  const strictSelect = async <T>(table: string, query: string): Promise<T[]> => {
    const r = await dbSelectStrict<T>(table, query);
    if (!r.ok) degraded = true;
    return r.rows;
  };
  // MB-08: the view signs only the cleaner's own photos. Client
  // issue photos (kind: "client") are the client's evidence — the UI
  // filtered them, but the signed URLs were still handed to whoever
  // holds the cleaner link.
  const storedPhotos = (await strictSelect<PhotoRow>(
    "gh_photos",
    `visit_id=eq.${visit.id}&order=created_at.asc&limit=200`,
  )).filter((p) => (scope === full || scope.rooms.some(r => r.name === p.room)) &&
    !(scope !== full && full.previous_report?.paths.includes(p.storage_path)) && isCleanerPhotoKind(p.kind) && !roomPhotosBlocked(visit.checklist, visit.no_photo_zones, p.room));
  const publications = storedPhotos.length ? await loadPhotoPublications(visit.id) : { ok: true, publications: [] };
  if (!publications.ok) degraded = true;
  const ttl = (p: PhotoRow) => photoDownloadTtl(p.created_at,
    photoPublicationSentAt(p.created_at, p.kind, visit.report_sent_at, publications.publications, p.id), CLEANER_PHOTO_URL_TTL_SECONDS);
  const photos = publications.ok ? storedPhotos.filter((p) => ttl(p) > 0) : [];
  const withUrls = await Promise.all(
    photos.map(async (p) => {
      const seconds = ttl(p);
      if (seconds <= 0) return null;
      const url = await storageSignDownload(p.storage_path, seconds);
      // Cabinets audit (fix 6): the grid loads a small variant; the
      // full size is requested only for zoom. A failed transform sign
      // falls back to the full URL.
      const thumbSeconds = ttl(p);
      if (thumbSeconds <= 0) return null;
      const thumb = url && thumbSeconds > 0 ? await storageSignDownload(p.storage_path, thumbSeconds, { width: 480 }) : null;
      return {
        id: p.id,
        room: p.room,
        kind: p.kind,
        note: p.note,
        created_at: p.created_at,
        url,
        ...(thumb ? { thumb_url: thumb } : {}),
      };
    }),
  );
  const events = await strictSelect<{ detail: { note?: string } | null }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=eq.report_returned&order=created_at.desc&limit=1`,
  );
  // The owner's latest issue decision (a re-clean) and the client's
  // original complaint — the cleaner needs both to target a re-clean.
  // DA-01: the re-clean date lives on the issue_decision event
  // (issue_arrange_reclean logs reclean_date there); the
  // issue_resolved event carries it only for the legacy resolve path.
  const decisionEvents = await strictSelect<{ detail: { decision?: string; resolution?: string; reclean_date?: string } | null; created_at: string }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=eq.issue_decision&order=created_at.desc&limit=1`,
  );
  const resolvedEvents = await strictSelect<{ detail: { reclean_date?: string } | null; created_at: string }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=eq.issue_resolved&order=created_at.desc&limit=1`,
  );
  const issueEvents = await strictSelect<{ actor?: string | null; detail: { reason?: string; room?: string; via?: string } | null }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=eq.issue_opened&order=created_at.desc&limit=1`,
  );
  const recleanDecision = decisionEvents[0]?.detail?.decision === "reclean" ? decisionEvents[0] : null;
  // Task 4 (12.11.2026): the re-clean lives on the row now (its own
  // date, cleaner, status) — the journal is only the fallback until
  // migration 20261112_reclean_fields is applied. A row re-clean
  // shows even when the decision event rotated out of the journal.
  // DA-01: when both journal events exist, the NEWER agreement wins
  // (see journalRecleanDate); a non-reclean latest decision cancels
  // any earlier re-clean.
  const latestDecision = decisionEvents[0]?.detail?.decision;
  const validDate = (d: unknown): string =>
    typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
  const decisionDate =
    latestDecision === "reclean" ? validDate(decisionEvents[0]?.detail?.reclean_date) : "";
  const resolvedDate = validDate(resolvedEvents[0]?.detail?.reclean_date);
  const journalRecleanDate =
    typeof latestDecision === "string" && latestDecision !== "reclean"
      ? ""
      : decisionEvents[0] && resolvedEvents[0]
        ? resolvedEvents[0].created_at > decisionEvents[0].created_at
          ? resolvedDate
          : decisionDate
        : decisionDate || resolvedDate;
  const recleanDate = typeof visit.reclean_date === "string" && visit.reclean_date ? visit.reclean_date : journalRecleanDate;
  const recleanStatus = typeof visit.reclean_status === "string" && visit.reclean_status
    ? visit.reclean_status
    : recleanDecision
      ? "scheduled"
      : "";
  const recleanCleanerName = typeof visit.reclean_cleaner_name === "string" && visit.reclean_cleaner_name
    ? visit.reclean_cleaner_name
    : (visit as unknown as { cleaner_name?: string | null }).cleaner_name ?? "";
  // H5: the re-clean arrangement time — the freshness anchor for
  // entry: only an access row saved AFTER this moment may be shown
  // to the re-clean cleaner. A re-clean report submitted after the
  // arrangement closes entry again (the N09 gate handles that).
  // Fallback anchor: the original report publication. Entry was
  // closed between the send and the arrangement, so any save after
  // the send is necessarily for the re-clean.
  const recleanArrangedAt = recleanDecision
    ? (decisionEvents[0]?.created_at ?? null)
    : journalRecleanDate
      ? (resolvedEvents[0]?.created_at ?? null)
      : null;
  const recleanForEntry = recleanStatus === "scheduled" || recleanDecision
    ? {
        status: recleanStatus || "scheduled",
        cleanerId: typeof visit.reclean_cleaner_id === "string" && visit.reclean_cleaner_id
          ? visit.reclean_cleaner_id
          : ((visit as unknown as { cleaner_id?: string | null }).cleaner_id ?? null),
        arrangedAt: recleanArrangedAt
          ?? (typeof (visit as unknown as { report_sent_at?: string | null }).report_sent_at === "string"
            ? (visit as unknown as { report_sent_at?: string | null }).report_sent_at
            : null),
      }
    : null;
  const issueEv = issueEvents[0] ?? null;
  // C10 (mirrored from /report): only a client-filed issue (actor
  // "client", not via the report-email auto-issue) is the client's own
  // words; anything else is an operator note.
  const clientIssue = issueEv?.detail?.reason
    ? {
        reason: issueEv.detail.reason,
        room: typeof issueEv.detail.room === "string" ? issueEv.detail.room : "",
        source: issueEv.actor === "client" && issueEv.detail?.via !== "report_email" ? "client" : "operator",
      }
    : null;
  // The customer's general comments (booking form "Notes") — kept separate
  // from access instructions so the two never merge into one dump again.
  const noteEvents = await strictSelect<{ detail: { text?: string } | null }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=eq.client_note&order=created_at.desc&limit=1`,
  );
  // N09: journal gate for entry visibility — a cancel or Finish
  // recorded after the access row was saved revokes it even if the
  // cleanup delete itself failed.
  const revokeEvents = await strictSelect<{ event: string; created_at: string }>(
    "gh_events",
    `visit_id=eq.${visit.id}&event=in.(visit_cancelled,report_submitted)&order=created_at.desc&limit=20`,
  );
  const clientPhone = !second && !gate.emailOnly && confirmed && EDITABLE.has(visit.report_status)
    ? await loadClientPhone(visit.id) : null;
  // Photo signing and journal reads can outlive a reassignment, cancellation,
  // or access edit. Recheck the signed capability and the instructions after
  // those awaits, before allowing departure or decrypting a guest code.
  const granted = !preview && !degraded && confirmed && gate.confirmed && EDITABLE.has(visit.report_status);
  let entryUntil: number | undefined;
  if (granted) {
    const current = await readEntry(visit.id);
    const fresh = await resolveVisit(token);
    if ("error" in fresh) return { ok: false, error: fresh.error };
    const latest = accessState(fresh.visit, current);
    if (fresh.restricted || fresh.role !== role || fresh.visit.updated_at !== visit.updated_at ||
        !latest.confirmed || latest.revision !== gate.revision || current?.entry_secret !== access?.entry_secret) {
      return { ok: false, error: "visit_state_changed" };
    }
    // A stale tab must not display access past local midnight, token
    // expiry, or the lifetime of the instruction itself.
    const tomorrow = new Date(Date.parse(todayInNewYork(Date.now())) + 86400000).toISOString().slice(0, 10);
    entryUntil = Math.min(visitDateStartNYMs(tomorrow),
      visit.cleaner_token_expires ? Date.parse(visit.cleaner_token_expires) : Infinity,
      current?.expires_at ? Date.parse(current.expires_at) : Infinity);
    if (!(entryUntil > Date.now())) return { ok: false, error: "visit_state_changed" };
  }
  if (dispatch?.access === "confirmed" && !granted) dispatch.access = null;
  const showSecret = granted && gate.requiresCode;
  const entry = second ? null : cleanerEntryView(
    access && !showSecret ? { ...access, entry_secret: null } : access ?? null, {
      status: visit.status, report_status: visit.report_status,
      cleaner_id: visit.cleaner_id ?? null, reclean: recleanForEntry,
    }, confirmed, revokeEvents);
  if (showSecret && !second && !entry?.secret) return { ok: false, error: "visit_state_changed" };
  return {
    ok: true,
    confirmed,
    ...(role ? { team } : {}),
    ...(!role && scope !== full ? { team_follow_up: true, photo_room_names: full.rooms.map(r => r.name) } : {}),
    ...(gate.emailOnly ? { email_only: true, client_confirmed_entry: granted && gate.source === "client" } : {}),
    entry_authorized: granted,
    ...(!second ? { entry_ready: gate.ready, entry_requires_code: gate.requiresCode } : {}),
    entry_valid_until: entryUntil,
    entry_changed_after_start: gate.changedAfterStart,
    ...(gate.reclean && !gate.emailOnly && !second && confirmed && gate.today && gate.ready && !granted && !preview && !degraded
      ? { reclean_entry_revision: gate.revision } : {}),
    ...(!second && dispatch ? { dispatch } : {}),
    visit: {
      service: visit.service,
      date: visit.visit_date,
      window: visit.window,
      address: done ? null : visit.address,
      access_notes: null,
      lockup_on: !second && confirmed && EDITABLE.has(visit.report_status) && visit.lockup_on &&
        visit.lockup_on === (recleanStatus === "scheduled" ? recleanDate : visit.visit_date) ? visit.lockup_on : null,
      entry_choice: second ? null : {
        method: visit.entry_method ?? null,
        detail: visit.entry_detail ?? null,
        notes: visit.entry_notes ?? null,
      },
      entry,
      client_notes: noteEvents[0]?.detail?.text ?? null,
      ...(role && !done && !preview && !degraded && confirmed && EDITABLE.has(visit.report_status) &&
        !gate.reclean && (granted || gate.started) && full.team_note ? { team_note: full.team_note } : {}),
      no_photo_zones: visit.no_photo_zones,
      // A4: the full client name — the header must show the whole name,
      // not just the first word (client_first_name truncates it).
      client_name: visit.client_name,
      client_first_name: firstName,
      // The existing signed cleaner-link gate scopes this contact to one job.
      client_phone: clientPhone,
    },
    // MA-03: a legacy row with no stored checklist gets the standard
    // scope seeded (derived, not written) — see effectiveChecklist.
    checklist: {
      rooms: scope.rooms, problem_note: scope.problem_note, concerns: scope.concerns,
      correction: scope.correction, visit_priority: scope.visit_priority, priority_reviewed: scope.priority_reviewed,
      free_cancellation: scope.free_cancellation, started_at: scope.started_at, submitted_at: scope.submitted_at,
    },
    // M2: the revision the next checklist save must echo back, or a
    // 409 tells it the row moved first.
    checklist_revision: revisionFor(visit, role),
    photos: withUrls.filter((p) => p !== null),
    report_status: visit.report_status,
    // A "sent" row whose client email bounced must not render as
    // "published" to the cleaner: the client never got the report.
    report_bounced: visit.report_bounced ?? false,
    // A submitted report held for owner review (an open issue) must
    // not look like a normal submission: the cleaner would think the
    // job is done while the report may still come back.
    report_held: submissionState(visit).held || (visit.report_status === "submitted" && !!recleanDate),
    // C2: a client-cancelled visit must not look editable. The POST gate
    // already rejects it (409 visit_not_confirmed); the GET now uses the
    // same rule so the form and the server can never disagree.
    cancelled: visit.status === "cancelled",
    editable: !done && !(second && dispatch?.access === "unreachable") && EDITABLE.has(visit.report_status) && visit.status !== "cancelled",
    owner_note: scope.correction ? `${scope.correction.room} — ${scope.correction.task}` : role ? null : events[0]?.detail?.note ?? null,
    // A re-clean the owner agreed (date + the decision text), and the
    // client's original complaint — the cleaner needs both to target
    // the re-clean. Null when no re-clean was agreed / no issue filed.
    // The row is the authority; the journal decision is the fallback
    // for rows arranged before the reclean columns existed.
    reclean: recleanDecision || recleanDate
      ? {
          date: recleanDate,
          note: typeof recleanDecision?.detail?.resolution === "string" ? recleanDecision.detail.resolution : "",
          cleaner_name: recleanCleanerName,
          status: recleanStatus,
        }
      : null,
    client_issue: clientIssue,
    // MB-06: one or more secondary reads failed — the view above is
    // a fail-closed partial (rooms look not ready, no issue shown),
    // not a confirmed empty state. Present only when degraded, so
    // existing clients see no new field on a healthy read.
    ...(degraded ? { degraded: true } : {}),
  };
}

const STRIPE_API = "https://api.stripe.com/v1";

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
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${STRIPE_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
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

async function findCustomerByBooking(
  secretKey: string,
  bookingId: string,
): Promise<{ id: string } | null> {
  const q = `metadata['gh_booking_id']:'${bookingId}'`;
  const res = await stripeGet(secretKey, `/customers/search?${new URLSearchParams({ query: q, limit: "1" })}`);
  if (res.ok && Array.isArray(res.data["data"]) && res.data["data"].length > 0) {
    const c = res.data["data"][0] as { id?: string };
    if (c.id) return { id: c.id };
  }
  const listRes = await stripeGet(secretKey, `/customers?${new URLSearchParams({ limit: "100" })}`);
  if (listRes.ok && Array.isArray(listRes.data["data"])) {
    for (const c of listRes.data["data"] as Array<{ id?: string; metadata?: Record<string, string> }>) {
      if (c.id && c.metadata?.["gh_booking_id"] === bookingId) return { id: c.id };
    }
  }
  return null;
}

// v2 booking-link minting (same scheme as booking-action /
// send-contact-email): the report email links the client to
// /visit?bt=...#report.
type BookingPayload = { bid: string; email: string; name: string; ts: number };

function encryptBookingPayload(secret: string, payload: BookingPayload): string {
  const key = createHash("sha256").update(`gatehouse-booking-link:${secret}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2.${Buffer.concat([iv, tag, ct]).toString("base64url")}`;
}


/** Publish a finished report straight to the client: the row moves to
 * report_sent, the 24h Terms clock starts from the publish time, and
 * the client gets the "Your cleaning report is ready" email — the same
 * email the owner's manual publish used to send. A failed email does
 * NOT start the clock: the report is marked bounced, auto-charge skips
 * it, and the owner re-sends from the panel. Returns ok:false when the
 * publish itself cannot happen (no customer, no pinned amount, an open
 * issue) — the caller then falls back to the owner review queue.
 * When the email DID go out but only the tracking write failed, the
 * failure carries email_sent: true: the client already has the report
 * link, and the owner's re-send reconciles the delivery record
 * (booking-action's N07 repair) instead of sending a duplicate. */
async function publishReportToClient(
  visit: VisitRow,
  photos: PhotoRow[],
): Promise<{ status: "published"; email_sent: boolean; version: number; sent_at: string } | { status: "already_published"; visit: VisitRow } | { status: "failed"; error: string; email_sent?: boolean }> {
  if (visit.checklist.lead_done) {
    // Verify that the combined report can actually serve the stored images.
    const available = await Promise.all(photos.map(p => storageSignDownload(p.storage_path, 1)));
    if (available.some(url => !url)) return { status: "failed", error: "report_photo_unavailable" };
  }
  const STRIPE_SECRET_KEY = process.env["STRIPE_SECRET_KEY"];
  if (!STRIPE_SECRET_KEY) return { status: "failed", error: "stripe_not_configured" };
  const customer = await findCustomerByBooking(STRIPE_SECRET_KEY, visit.booking_id);
  if (!customer) return { status: "failed", error: "customer_not_found" };
  const custRes = await stripeGet(STRIPE_SECRET_KEY, `/customers/${customer.id}`);
  const meta = (custRes.data["metadata"] ?? {}) as Record<string, string>;
  if (meta["gh_issue_open"] === "1") return { status: "failed", error: "issue_open" };
  const custEmail = typeof custRes.data["email"] === "string" ? (custRes.data["email"] as string) : "";
  const custName = typeof custRes.data["name"] === "string" ? (custRes.data["name"] as string) : "";
  const amountCents = visit.amount_cents ?? 0;
  if (!Number.isFinite(amountCents) || amountCents <= 0) return { status: "failed", error: "quote_missing" };
  const version = (parseInt(meta["gh_report_version"] ?? "0", 10) || 0) + 1;
  const sentAt = new Date().toISOString();
  // RA14: claim the publication BEFORE any email or metadata write.
  // The submit CAS above moved this row to submitted; only the
  // submitted→sent transition publishes. If the owner already
  // published from the review queue (or the visit was cancelled),
  // this claim loses and nothing is sent twice. The claim sets
  // report_bounced pessimistically: if the email step then fails,
  // the clock stays blocked instead of running on an undelivered
  // report; the success write below clears it.
  // M3: the claim also requires issue_open=false — an issue opened
  // concurrently with the submit (after the held-check read the row)
  // must make the publish lose instead of charging past the dispute.
  // `neq.true` matches both false and legacy null, like the charge
  // path in api/_payment_obligation.ts.
  const claimed = await dbUpdateCount(
    "gh_visits",
    `id=eq.${visit.id}&report_status=eq.submitted&status=eq.report_submitted&issue_open=neq.true` +
      (visit.checklist.lead_done && visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : ""),
    {
      report_status: "sent",
      report_sent_at: sentAt,
      report_email_id: null,
      report_bounced: true,
      status: "report_sent",
    },
  );
  if (claimed === 0) {
    const fresh = await dbSelect<VisitRow>(
      "gh_visits",
      `id=eq.${visit.id}`,
    );
    // M3: a lost claim because an issue opened mid-publish is not
    // "already published" — it is a held report for the owner queue.
    if (fresh[0]?.issue_open === true) return { status: "failed", error: "issue_open" };
    if (fresh[0]?.status === "cancelled") return { status: "failed", error: "visit_cancelled" };
    return fresh[0]?.report_status === "sent" ? { status: "already_published", visit: fresh[0] } : { status: "failed", error: "report_state_changed" };
  }
  if (claimed < 0) return { status: "failed", error: "db_error" };
  const photoHash = createHash("sha256").update(photos.map((p) => p.storage_path).join("|")).digest("hex").slice(0, 16);
  const params: Record<string, string> = {
    "metadata[gh_state]": "report_sent",
    "metadata[gh_issue_open]": "",
    "metadata[gh_issue_reason]": "",
    "metadata[gh_report_sent_at]": sentAt,
    "metadata[gh_report_version]": String(version),
    "metadata[gh_report_email_id]": "",
    "metadata[gh_report_amount_cents]": String(amountCents),
    "metadata[gh_report_bounced]": "",
    "metadata[gh_rp_hash]": photoHash,
    "metadata[gh_rp_source]": "db",
  };
  for (let i = 0; i < 4; i++) params[`metadata[gh_rp_${i}]`] = "";
  await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, params);
  let emailSent = false;
  let reportEmailId = "";
  const RESEND_API_KEY = process.env["RESEND_API_KEY"];
  if (RESEND_API_KEY && custEmail) {
    const firstName = custName.trim().split(/\s+/)[0] || "there";
    const token = encryptBookingPayload(process.env["BOOKING_LINK_SECRET"] || STRIPE_SECRET_KEY, {
      bid: visit.booking_id,
      email: custEmail,
      name: custName,
      ts: Math.floor(Date.now() / 1000),
    });
    const link = `${gatehouseSiteOrigin()}/visit?bt=${token}#report`;
    const renderedReportEmail = reportEmail({
      firstName, link,
      lockedUp: !!visit.visit_date && visit.checklist?.locked_on === visit.visit_date && !visit.checklist?.team_access_review,
      frequency: await loadBookingFrequency(visit.booking_id),
      amount: `$${(amountCents / 100).toFixed(2).replace(/\.00$/, "")}`,
      deadline: emailReviewDeadline(Date.parse(sentAt) + 24 * 3600 * 1000),
      autoChargeBlocked: visit.issue_ever === true || visit.issue_open === true ||
        meta["gh_issue_ever"] === "1" || (await dbSelect<{ id: number }>("gh_events", `visit_id=eq.${visit.id}&event=eq.issue_opened&limit=1`)).length > 0,
    });
    try {
      const resp = await sendReportEmail(visit.id, visit.checklist, sentAt, RESEND_API_KEY, JSON.stringify({
          from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
          to: [custEmail],
          reply_to: reportReplyAddress(visit.id) ?? "hello@gatehousehomecleaning.com",
          tags: [{ name: "gh_report", value: "1" }],
          subject: "Your cleaning report is ready",
          text: renderedReportEmail.text,
          html: renderedReportEmail.html,
        }), undefined, photos.map((photo) => photo.id));
      emailSent = resp.ok;
      if (resp.ok) {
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
  if (!emailSent) {
    // The client cannot see the report, so the 24h clock must NOT run.
    await stripePost(STRIPE_SECRET_KEY, `/customers/${customer.id}`, {
      "metadata[gh_report_bounced]": "1",
    });
  }
  if (emailSent) {
    // Provider acceptance without a message ID is not delivery proof.
    // Keep automatic payment paused until the owner reconciles the email.
    if (!reportEmailId) return { status: "failed", error: "report_email_id_missing", email_sent: true };
    const tracked = await dbUpdateCount("gh_visits",
      `id=eq.${visit.id}&report_sent_at=eq.${encodeURIComponent(sentAt)}&report_status=eq.sent`,
      { report_email_id: reportEmailId, report_bounced: false });
    if (tracked !== 1) return { status: "failed", error: "report_email_tracking_failed", email_sent: true };
  }
  // M6: a (re-)publication re-arms the auto-charge reminders. The
  // reminder passes in api/auto-charge.ts read gh_reminded_at /
  // gh_reminder_for and gh_early_reminded_at / gh_early_reminder_for
  // off the Stripe customer (rebuilt from the journal by hydration
  // only for bookings the shared customer is not bound to — and this
  // publish just bound it), so clearing them here makes the new
  // publication's 4h and 20h reminders fire again instead of the old
  // publication's flags silencing them. The journal event records
  // the re-arm for the owner panel and for any future guard that
  // keys the reminder-before-charge check to the publication.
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
  await logEvent(visit.id, visit.booking_id, "system", "reminders_rearmed", {
    version, report_sent_at: sentAt, photo_ids: photos.map((photo) => photo.id),
  });
  await logEvent(visit.id, visit.booking_id, "cleaner", "report_sent", {
    version, report_sent_at: sentAt, photo_ids: photos.map((photo) => photo.id),
    email_sent: emailSent, photos: photos.length, auto: true, reminders_rearmed: true,
  });
  return { status: "published", email_sent: emailSent, version, sent_at: sentAt };
}

async function sendOwnerEmail(visitId: string, subject: string, text: string): Promise<boolean> {
  const key = process.env["RESEND_API_KEY"];
  if (!key) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to: [ownerNotificationEmail()], subject, text: `${text}\n\nOpen visit: ${ownerPanelUrl(visitId)}` }),
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "private, no-store");
  const requestId = Math.random().toString(36).slice(2);
  const json = (status: number, body: Record<string, unknown>) =>
    res.status(status).json({ requestId, ...body });
  try {
    if (req.method === "GET") {
      const ct = typeof req.query?.["ct"] === "string" ? (req.query["ct"] as string) : "";
      const resolved = await resolveVisit(ct);
      if ("error" in resolved) return json(resolved.status, { ok: false, error: resolved.error });
      // Link-open tracking for the owner panel ("did the cleaner open
      // it?"). O5: throttled to one event per 6 hours per LINK ISSUANCE,
      // and the event carries the issuance — a new link does not inherit
      // the old link's open, and an open is never called acceptance of
      // the work. The owner's own preview carries pv=1 and never counts.
      // Legacy links carry no issuance and keep the per-visit throttle.
      if (req.query?.["pv"] !== "1" && resolved.role !== "partner") {
        try {
          const issuance = resolved.visit.cleaner_link_issuance ?? null;
          const issuanceFilter = issuance
            ? `&detail->>issuance=eq.${encodeURIComponent(issuance)}`
            : "";
          const prior = await dbSelect<{ created_at: string }>(
            "gh_events",
            `visit_id=eq.${resolved.visit.id}&event=eq.cleaner_link_opened${issuanceFilter}&order=created_at.desc&limit=1`,
          );
          const last = prior[0] ? Date.parse(prior[0].created_at) : 0;
          if (!last || Date.now() - last > 6 * 3600 * 1000) {
            await logEvent(resolved.visit.id, resolved.visit.booking_id, "cleaner", "cleaner_link_opened", issuance ? { issuance } : {});
          }
        } catch { /* tracking is best-effort */ }
      }
      const result = await view(resolved.visit, resolved.restricted ?? false, resolved.role, ct, req.query?.["pv"] === "1");
      return json(result.ok ? 200 : 502, result);
    }
    if (req.method !== "POST") return json(405, { ok: false, error: "method_not_allowed" });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const ct = typeof body["ct"] === "string" ? (body["ct"] as string) : "";
    const action = typeof body["action"] === "string" ? (body["action"] as string) : "";
    const resolved = await resolveVisit(ct);
    if ("error" in resolved) return json(resolved.status, { ok: false, error: resolved.error });
    const visit = resolved.visit;
    const role = resolved.role;
    const second = role === "partner";
    const full = effectiveChecklist(visit);
    const part = workFor(full, role);
    const expected = revisionFor(visit, role);

    // C12: a paid or cancelled visit is closed for cleaner work —
    // the link resolves only to a summary on GET, and every POST
    // action is refused here (the gate below would let a paid visit
    // through whenever its report is still in an editable state).
    if (resolved.restricted) {
      return json(409, { ok: false, error: "visit_closed" });
    }

    if (req.query?.["pv"] === "1" || body["pv"] === "1") return json(403, { ok: false, error: "preview_only" });
    const dispatch = jobDispatch(visit);
    const reconfirm = action === "confirm_reclean_entry";
    const beforeStart = !visit.checklist?.started_at || visit.reclean_status === "scheduled";
    const teamReturn = !role && part !== full && visit.reclean_status === "scheduled" && EDITABLE.has(visit.report_status);
    const checkEntry = reconfirm || teamReturn || (beforeStart && (action === "start_cleaning" ||
      (action === "job_update" && body.choice === "entry_confirmed") ||
      (visit.checklist?.email_only && EDITABLE.has(visit.report_status))));
    const access = checkEntry ? await readEntry(visit.id) : null;
    const gate = accessState(visit, access);
    if (gate.emailOnly && ((action === "job_update" && body.choice !== "accept" && body.choice !== "decline") ||
        (action !== "job_update" && beforeStart && EDITABLE.has(visit.report_status) && !gate.confirmed))) {
      return json(409, { ok: false, error: "email_access_pending" });
    }
    // Access for the original team does not authorize a return trip.
    if (teamReturn && !reconfirm && !gate.confirmed)
      return json(409, { ok: false, error: "entry_not_confirmed" });
    if (second && ["job_update", "sms_consent"].includes(action))
      return json(403, { ok: false, error: "entry_contact_only" });
    if (role && submittedBy(full, role)) {
      if (action === "submit") return json(200, { ...submissionState(visit), submitted: true, partner_done: !!full.partner_done });
      return json(409, { ok: false, error: "report_locked" });
    }
    if (part !== full && ["photo_sign", "photo_register", "contact_gatehouse"].includes(action) &&
        !part.rooms.some(r => r.name === body.room)) return json(403, { ok: false, error: "invalid_room" });
    if (action === "job_update") {
      const choice = body["choice"];
      if (typeof choice !== "string" || !dispatchChoices.includes(choice)) return json(400, { ok: false, error: "invalid_request" });
      if (choice === "entry_confirmed" && !gate.ready) return json(409, { ok: false, error: "entry_not_ready" });
      const range = dispatchWindow(visit.window);
      if (!dispatch || !range || body["version"] !== dispatch.version || dispatch.answer === "declined" ||
          dispatch.access === "cancel_requested" || (visit.visit_date ?? "") < todayInNewYork(Date.now())) {
        return json(409, { ok: false, error: "visit_state_changed" });
      }
      if (choice !== "accept" && choice !== "decline") {
        if (!dispatch.today) return json(409, { ok: false, error: "check_visit_date" });
        const confirmed = await visitConfirmed(visit.id);
        if (confirmed === null) return json(502, { ok: false, error: "db_unavailable" });
        if (!confirmed || visit.status !== "confirmed") return json(409, { ok: false, error: "visit_state_changed" });
      }
      let version = dispatch.version;
      // A pre-upgrade phone answer has no epoch. The existing RPC skips
      // identical replies. Clear that stale answer under CAS only when the
      // lead explicitly confirms again, then run the normal signed RPC.
      if (choice === "entry_confirmed" && dispatch.access === "confirmed" && !gate.confirmed) {
        const old = (visit as { job_response?: object }).job_response;
        const reset = await dbUpdateReturning<{updated_at: string}>("gh_visits",
          `id=eq.${visit.id}&updated_at=eq.${encodeURIComponent(version)}&status=eq.confirmed&report_status=eq.none`,
          { job_response: { ...old, access: null } });
        if (!reset?.[0]?.updated_at) return json(409, { ok: false, error: "visit_state_changed" });
        version = reset[0].updated_at;
      }
      const result = await dbRpc<{ ok?: boolean; dispatch?: typeof dispatch; error?: string }>("gh_record_job_response", {
        p_id: visit.id, p_link: hashToken(ct), p_version: version, p_choice: choice,
        p_start: range.start, p_end: range.end,
      });
      if (!result) return json(502, { ok: false, error: "db_unavailable" });
      if (!result.ok || !result.dispatch) return json(409, { ok: false, error: result.error ?? "visit_state_changed" });
      return json(200, { ok: true, dispatch: result.dispatch });
    }
    if (dispatch?.answer === "declined" || dispatch?.access === "cancel_requested" || dispatch?.access === "unreachable") {
      return json(409, { ok: false, error: "visit_state_changed" });
    }

    if (action === "sms_consent" && body.agreed === true) {
      const saved = await dbRpc<boolean>("gh_sms_cleaner_consent", {
        visit: visit.id, token_hash: hashToken(ct), disclosure: body.version,
      });
      return json(saved ? 200 : 409, { ok: saved === true });
    }

    // Pipeline gate: no ordinary work on an unconfirmed or cancelled
    // booking. Starting work (checklist/photos) and finishing it (submit)
    // both require the owner's confirmation first — otherwise the client
    // page ends up showing "awaiting confirmation" and "cleaning
    // complete" at the same time. Cancelled bookings never reach here
    // with a live link, but the status check keeps the gate explicit.
    const confirmed = await visitConfirmed(visit.id);
    if (confirmed === null) return json(502, { ok: false, error: "db_unavailable" });
    if (visit.status === "cancelled" || !confirmed) {
      return json(409, { ok: false, error: "visit_not_confirmed" });
    }

    if (!EDITABLE.has(visit.report_status) && action !== "submit") {
      return json(409, { ok: false, error: "report_locked", report_status: visit.report_status });
    }

    if (reconfirm) {
      if (second || gate.emailOnly || !gate.reclean || !gate.today || !gate.ready ||
          !(await confirmRecleanByPhone(visit, access, body.version))) {
        return json(409, { ok: false, error: "visit_state_changed" });
      }
      return json(200, { ok: true });
    }

    // For new bookings, entry alone is not the start of cleaning. Compete
    // with cancellation against the same confirmed visit and revision.
    const needsStart = visit.checklist?.free_cancellation === true && !visit.checklist.started_at &&
      (visit.report_status === "none" || visit.report_status === "draft");
    if (action === "start_cleaning") {
      if (visit.checklist?.started_at) return json(200, { ok: true, already: true });
      if (!needsStart || visit.status !== "confirmed" || visit.visit_date !== todayInNewYork(Date.now())) {
        return json(409, { ok: false, error: "check_visit_date" });
      }
      // Keep legacy, in-person visits without dispatch working. A stored
      // code or a dispatched visit always needs a current confirmation.
      if (access === undefined || ((role || "job_response" in visit || gate.requiresCode || gate.emailOnly) && !gate.confirmed)) {
        return json(409, { ok: false, error: "entry_not_confirmed" });
      }
      const guard = visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : "";
      const saved = await dbUpdateCount("gh_visits",
        `id=eq.${visit.id}&status=eq.confirmed&report_status=in.(none,draft)${guard}`,
        { report_status: "draft", checklist: { ...effectiveChecklist(visit), started_at: new Date().toISOString(),
          ...(role ? { team_started_by: role } : {}) } });
      if (role && saved === 0) {
        // Both cleaners can start the same confirmed visit at the door.
        const fresh = await resolveVisit(ct);
        if (!("error" in fresh) && !fresh.restricted && fresh.role === role && fresh.visit.id === visit.id &&
            fresh.visit.status === "confirmed" && fresh.visit.report_status === "draft" &&
            fresh.visit.visit_date === visit.visit_date && fresh.visit.checklist?.started_at)
          return json(200, { ok: true, already: true });
      }
      if (saved !== 1) return json(saved < 0 ? 502 : 409, { ok: false, error: "visit_state_changed" });
      await logEvent(visit.id, visit.booking_id, "cleaner", "cleaning_started", {});
      await notifyVisitProgress(visit, "cleaning_started");
      return json(200, { ok: true });
    }
    if (needsStart && ["checklist", "photo_sign", "photo_register", "submit"].includes(action)) {
      return json(409, { ok: false, error: "start_required" });
    }

    if (action === "contact_gatehouse") {
      const kind = body.kind, room = body.room;
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
      const scope = effectiveChecklist(visit);
      if ((kind !== "damage" && kind !== "room_skipped") || typeof room !== "string" ||
          !scope.rooms.some((r) => r.name === room) || !note) return json(400, { ok: false, error: "concern_details_required" });
      const concerns = scope.concerns ?? [];
      const id = typeof body.concern_id === "string" ? body.concern_id : "";
      if (!/^[a-zA-Z0-9-]{12,80}$/.test(id)) return json(400, { ok: false, error: "invalid_concern_id" });
      if (concerns.some((c) => c.id === id)) return json(200, { ok: true, already: true });
      const concern: CleanerConcern = { id, kind, room, note };
      const guard = visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : "";
      const saved = await dbUpdateCount("gh_visits", `id=eq.${visit.id}&report_status=in.(none,draft,returned)&status=neq.cancelled${guard}`,
        { checklist: { ...scope, concerns: [...concerns, concern] } });
      if (saved !== 1) return json(saved < 0 ? 502 : 409, { ok: false, error: saved < 0 ? "db_error" : "concern_changed" });
      await logEvent(visit.id, visit.booking_id, "cleaner", "cleaner_concern", { id, kind, room });
      const emailed = await sendOwnerEmail(visit.id, `Cleaner needs a decision — ${room}`,
        `${kind === "damage" ? "Item damaged during cleaning" : "Room skipped without client agreement"}\nRoom: ${room}\n${note}\nOpen the visit to send instructions. The report is on hold.`);
      return json(200, { ok: true, owner_emailed: emailed });
    }

    if (action === "checklist") {
      const checklist = sanitizeChecklist(body["checklist"]);
      if (!checklist) return json(400, { ok: false, error: "invalid_checklist" });
      // M1: the room-name set must match the stored work scope
      // exactly — a one-room fake with a skip reason never saves.
      // This coarser check runs BEFORE the MB-09 label check below,
      // so a fake checklist keeps its pinned error
      // (checklist_rooms_mismatch) instead of invalid_checklist.
      const scope = part;
      const mismatch = checklistRoomMismatch(scope, checklist);
      if (mismatch.missing.length > 0 || mismatch.unknown.length > 0) {
        return json(400, { ok: false, error: "checklist_rooms_mismatch", missing: mismatch.missing, unknown: mismatch.unknown });
      }
      // MB-09: labels must come from the visit's stored task-list
      // scope — a renamed/invented item would otherwise publish
      // verbatim in the client's report. Same authority as M1 (the
      // stored checklist); a legacy row with no stored scope fails
      // open, like M1.
      const unknownLabels = findUnknownChecklistLabels(scope, checklist);
      if (unknownLabels.length > 0) {
        return json(400, { ok: false, error: "invalid_checklist", unknown_labels: unknownLabels });
      }
      // M2: a stale revision loses — the writer must reload and retry.
      const expectedRevision = typeof body["checklist_revision"] === "string" ? (body["checklist_revision"] as string) : null;
      if (role) {
        if (expectedRevision !== expected) return json(409, { ok: false, error: "checklist_stale" });
        // A concurrent edit by the other cleaner is safe to rebase. Each
        // retry revalidates the link, assignment, scope and own revision.
        let current = visit;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (!current.updated_at || !EDITABLE.has(current.report_status) || current.status !== visit.status ||
              current.report_status !== visit.report_status && !(visit.report_status === "none" && current.report_status === "draft") ||
              revisionFor(current, role) !== expected || submittedBy(current.checklist, role)) break;
          const all = effectiveChecklist(current);
          const mine = teamScope(all, role);
          const diff = checklistRoomMismatch(mine, checklist);
          if (diff.missing.length || diff.unknown.length || findUnknownChecklistLabels(mine, checklist).length) break;
          const next = randomBytes(16).toString("hex");
          const updated = combineTeamWork(all, mergeRoomWork(mine, checklist), role, next);
          const stamp = new Date(Math.max(Date.now(), Date.parse(current.updated_at) + 1)).toISOString();
          const rows = await dbUpdateReturning("gh_visits",
            `id=eq.${visit.id}&report_status=in.(none,draft,returned)&updated_at=eq.${encodeURIComponent(current.updated_at)}`,
            { checklist: updated, report_status: current.report_status === "returned" ? "returned" : "draft" }, stamp);
          if (!rows) return json(502, { ok: false, error: "db_error" });
          if (rows.length) return json(200, { ok: true, checklist_revision: next });
          const fresh = await resolveVisit(ct);
          if ("error" in fresh || fresh.restricted || fresh.role !== role) break;
          current = fresh.visit;
        }
        return json(409, { ok: false, error: "checklist_stale" });
      }
      if (expectedRevision && checklistRevisionStale(visit.updated_at, expectedRevision)) {
        return json(409, { ok: false, error: "checklist_stale", checklist_revision: visit.updated_at ?? null });
      }
      // Keep the server-stamped submission time out of cleaner control.
      if (visit.checklist?.submitted_at) checklist.submitted_at = visit.checklist.submitted_at;
      // M2: the revision is part of the CAS itself, so two saves that
      // both loaded the same revision cannot both win — the loser
      // re-reads below and gets checklist_stale, not a silent
      // overwrite. No revision sent (old clients) keeps the old
      // report_status-only CAS.
      const casFilter = `id=eq.${visit.id}&report_status=in.(none,draft,returned)` +
        (visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : "");
      // The next editor must receive the revision of its own write, even when
      // another editor saves immediately after it.
      const previousMs = Date.parse(visit.updated_at ?? "");
      const nextRevision = new Date(Math.max(Date.now(), Number.isFinite(previousMs) ? previousMs + 1 : 0)).toISOString();
      const written = await dbUpdateReturning<{ updated_at: string }>("gh_visits", casFilter, {
        checklist: mergeSingleWork(full, scope, checklist),
        report_status: visit.report_status === "none" ? "draft" : visit.report_status,
      }, nextRevision);
      if (!written) return json(502, { ok: false, error: "db_error" });
      if (written.length === 0) {
        const fresh = await dbSelectStrict<VisitRow>("gh_visits", `id=eq.${visit.id}&limit=1`);
        if (fresh.ok && fresh.rows[0] && expectedRevision && checklistRevisionStale(fresh.rows[0].updated_at, expectedRevision)) {
          return json(409, { ok: false, error: "checklist_stale", checklist_revision: fresh.rows[0].updated_at ?? null });
        }
        return json(409, { ok: false, error: "report_locked" });
      }
      // M2: hand the writer its new revision for the next save.
      return json(200, { ok: true, checklist_revision: written[0].updated_at });
    }

    if (action === "photo_sign") {
      const room = typeof body["room"] === "string" ? (body["room"] as string).slice(0, 60) : "";
      const kind = body["kind"] === "before" ? "before" : "after";
      // MA-03: sign against the effective scope, so a legacy row can
      // take photos for its seeded rooms before any checklist save
      // has healed the stored row.
      const rooms = effectiveChecklist(visit).rooms.map((r) => r.name);
      if (!room || (!rooms.includes(room) && room !== "Other areas")) {
        return json(400, { ok: false, error: "invalid_room" });
      }
      if (roomPhotosBlocked(visit.checklist, visit.no_photo_zones, room)) return json(403, { ok: false, error: "photo_not_allowed" });
      // M5: cap unregistered uploads — objects signed for upload but
      // never registered. Listed from Storage, minus the registered
      // rows: a cleaner who keeps signing without registering cannot
      // pile up orphans without bound. A listing failure fails OPEN
      // (the sign proceeds): blocking the cleaner's work because a
      // read-only listing call failed would be worse than one more
      // orphan, and the periodic cleanup still removes it later.
      // LB-46: the listing is capped — when it reports truncated, the
      // count below is a lower bound, so the cap is treated as reached
      // (fail closed) instead of letting orphans pile up unseen. The
      // listing limit is the full orphan-list budget, not 200, so
      // truncation needs >500 objects under one visit.
      // LB-16: client-issue objects (visits/<id>/client-issue/...) are
      // the client's evidence, not cleaner uploads — they never count
      // toward the cleaner's cap.
      const listed = await storageListObjects(`visits/${visit.id}/`, ORPHAN_LIST_MAX);
      if (listed !== null) {
        if (listed.truncated) {
          return json(400, { ok: false, error: "too_many_unregistered_photos" });
        }
        const registeredPaths = (await photosOf(visit.id)).map((p) => p.storage_path);
        const cleanerUploads = listed.objects.filter((o) => !o.path.includes("/client-issue/"));
        if (countUnregisteredObjects(cleanerUploads, registeredPaths) >= MAX_UNREGISTERED_CLEANER_UPLOADS) {
          return json(400, { ok: false, error: "too_many_unregistered_photos" });
        }
      }
      const roomTag = createHash("sha256").update(room).digest("hex").slice(0, 12);
      const objectPath = `visits/${visit.id}/${roomSlug(room)}/${roomTag}-${kind}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}.jpg`;
      const signed = await storageSignUpload(objectPath);
      if (!signed) return json(502, { ok: false, error: "storage_error" });
      return json(200, { ok: true, upload_url: signed.signedUrl, storage_path: objectPath, kind });
    }

    if (action === "photo_register") {
      const room = typeof body["room"] === "string" ? (body["room"] as string).slice(0, 60) : "";
      const kind = body["kind"] === "before" ? "before" : "after";
      const storagePath = typeof body["storage_path"] === "string" ? (body["storage_path"] as string) : "";
      if (!room || !storagePath.startsWith(`visits/${visit.id}/`)) {
        return json(400, { ok: false, error: "invalid_photo" });
      }
      // L3: the room is validated against the visit's work-scope rooms
      // — the same rule as photo_sign (and the M1 checklist
      // validation, for a single room): a photo for an invented room
      // never registers.
      // MA-03: same effective-scope rule as photo_sign — a photo for
      // a seeded room registers before the stored row is healed.
      const scopeRooms = effectiveChecklist(visit).rooms.map((r) => r.name);
      if (!scopeRooms.includes(room) && room !== "Other areas") {
        return json(400, { ok: false, error: "invalid_room" });
      }
      if (roomPhotosBlocked(visit.checklist, visit.no_photo_zones, room)) return json(403, { ok: false, error: "photo_not_allowed" });
      const prefix = `visits/${visit.id}/${roomSlug(room)}/`;
      const filename = storagePath.slice(prefix.length);
      const roomTag = createHash("sha256").update(room).digest("hex").slice(0, 12);
      const tagged = filename.startsWith(`${roomTag}-${kind}-`) && /^[a-f0-9]{12}-(before|after)-[0-9]+-[a-z0-9]+\.jpg$/.test(filename);
      // In-flight uploads from the previous release retain their room.
      const legacy = /^\d+-[a-z0-9]+\.jpg$/.test(filename) && scopeRooms.filter((r) => roomSlug(r) === roomSlug(room)).length === 1;
      if (!storagePath.startsWith(prefix) || (!tagged && !legacy)) return json(400, { ok: false, error: "invalid_photo" });
      // Server-side validation of the uploaded bytes (type + size): the
      // client uploads straight to Storage, so this is the first point
      // the server sees the file. Anything else is removed again.
      const info = await storageObjectInfo(storagePath);
      if (!info) return json(502, { ok: false, error: "storage_error" });
      if (!ALLOWED_PHOTO_TYPES.includes(info.contentType) || info.size <= 0 || info.size > MAX_PHOTO_BYTES) {
        await storageRemove(storagePath);
        return json(400, { ok: false, error: "invalid_photo_file" });
      }
      // LB-15: the Content-Type above comes from a Storage HEAD — the
      // uploader sets it on PUT. Sniff the leading bytes and require
      // them to match the claimed type (a HEIC registered as JPEG
      // never renders in <img>). Only a positive mismatch rejects
      // the file; an unreadable sniff fails open to the HEAD check.
      if ((await sniffPhotoMagicBytes(storagePath, info.contentType)) === false) {
        await storageRemove(storagePath);
        return json(400, { ok: false, error: "invalid_photo_file" });
      }
      const existing = await photosOf(visit.id);
      const savedPhoto = existing.find((p) => p.storage_path === storagePath);
      if (savedPhoto) {
        return json(200, { ok: true, already: true, photo_id: savedPhoto.id });
      }
      if (existing.length >= 60) return json(400, { ok: false, error: "too_many_photos" });
      const note = typeof body["note"] === "string" ? (body["note"] as string).slice(0, 300) : null;
      const newRow = {
        visit_id: visit.id,
        room,
        storage_path: storagePath,
        kind,
        note,
      };
      // L3: the duplicate claim is atomic — a conditional upsert on
      // the photo's unique key (storage_path, migration
      // 20261113_photo_storage_path_unique). Two concurrent registers
      // of the same upload collapse into one row instead of two.
      // M5: registration is retried with backoff — a transient DB
      // failure after a successful upload used to strand the bytes as
      // an orphan. After each failed attempt the row is re-read: a row
      // that appeared meanwhile means the register already landed
      // (already:true), never a second row.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (part !== full) {
          // The upload may have started before a submission or reassignment.
          const latest = await resolveVisit(ct);
          if ("error" in latest) return json(latest.status, { ok: false, error: latest.error });
          const current = effectiveChecklist(latest.visit);
          if (latest.restricted || latest.role !== role || latest.visit.id !== visit.id ||
              !EDITABLE.has(latest.visit.report_status) || (role && submittedBy(current, role)) ||
              !workFor(current, role).rooms.some(r => r.name === room) ||
              roomPhotosBlocked(current, latest.visit.no_photo_zones, room) ||
              (teamReturn && !accessState(latest.visit, await readEntry(visit.id)).confirmed))
            return json(409, { ok: false, error: "visit_state_changed" });
        }
        const claimed = await dbUpsert<PhotoRow>("gh_photos", newRow, "storage_path");
        if (claimed) return json(200, { ok: true, photo_id: claimed.id });
        const reread = await photosOf(visit.id);
        const savedPhoto = reread.find((p) => p.storage_path === storagePath);
        if (savedPhoto) {
          return json(200, { ok: true, already: true, photo_id: savedPhoto.id });
        }
        // The upsert returns null when the unique index does not exist
        // yet (migration not applied): fall back to the plain insert
        // instead of failing a valid registration.
        const inserted = await dbInsert<PhotoRow>("gh_photos", newRow);
        if (inserted) return json(200, { ok: true, photo_id: inserted.id });
        const rereadAfterInsert = await photosOf(visit.id);
        const insertedPhoto = rereadAfterInsert.find((p) => p.storage_path === storagePath);
        if (insertedPhoto) {
          return json(200, { ok: true, already: true, photo_id: insertedPhoto.id });
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 250 : 700));
      }
      return json(502, { ok: false, error: "db_error" });
    }

    if (action === "photo_delete") {
      const photoId = typeof body["photo_id"] === "string" ? (body["photo_id"] as string) : "";
      const photos = await photosOf(visit.id);
      const target = photos.find((p) => p.id === photoId);
      if (!target) return json(404, { ok: false, error: "photo_not_found" });
      // MB-08: only the cleaner's own photos may be deleted here. A
      // client issue photo (kind: "client") is the client's evidence
      // — it must survive even while the report is editable (e.g.
      // after a return for re-clean).
      if ((part !== full && !part.rooms.some(r => r.name === target.room)) || !isCleanerPhotoKind(target.kind) || visit.checklist?.previous_report?.paths.includes(target.storage_path)) {
        return json(403, { ok: false, error: "photo_not_allowed" });
      }
      // Serialize with submit on the visit row. Never remove storage bytes
      // if another tab submitted the report or changed the visit first.
      if (role ? expected !== body.checklist_revision : checklistRevisionStale(visit.updated_at, body["checklist_revision"])) {
        return json(409, { ok: false, error: "checklist_stale" });
      }
      const result = await dbRpc<{ removed: boolean; revision?: string }>("gh_cleaner_remove_photo", {
        p_visit: visit.id, p_photo: target.id, p_path: target.storage_path,
        p_revision: visit.updated_at, p_token_hash: second ? visit.cleaner_token_hash : hashToken(ct),
      });
      if (result?.removed === false) return json(409, { ok: false, error: "report_changed" });
      if (result?.removed !== true || !result.revision) return json(502, { ok: false, error: "db_error" });
      if (!(await storageRemove(target.storage_path))) {
        return json(502, { ok: false, error: "storage_error" });
      }
      // Log only a real success — the old code logged nothing, and
      // the owner variant logs even on failure.
      await logEvent(visit.id, visit.booking_id, "cleaner", "photo_deleted", {
        photo_id: target.id, room: target.room, kind: target.kind,
      });
      return json(200, { ok: true, checklist_revision: role ? expected : result.revision });
    }

    // Retry only a lost team CAS. Resolve the capability again and
    // revalidate the submitted revision on every new snapshot.
    for (let attempt = 0; action === "submit"; attempt++) {
      if (attempt >= 5) return json(409, { ok: false, error: "team_changed" });
      const current = attempt === 0 ? resolved : await resolveVisit(ct);
      if ("error" in current) return json(current.status, { ok: false, error: current.error });
      const visit = current.visit;
      if (current.restricted || current.role !== role || visit.id !== resolved.visit.id)
        return json(409, { ok: false, error: "visit_closed" });
      const full = effectiveChecklist(visit);
      if (role && submittedBy(full, role)) return json(200, {
        ...submissionState(visit), submitted: true, partner_done: !!full.partner_done,
      });
      if (visit.report_status === "submitted" || visit.report_status === "sent") {
        return json(200, submissionState(visit));
      }
      // Payment-date gate (B): the visit has not happened yet — no
      // report may be submitted for a future date. The cleaner can
      // send the report on or after the visit date, never before.
      // Task 4: when a re-clean is scheduled, the gate is the
      // RE-CLEAN date, not the original visit date — the original
      // date is already past, so gating on it would let the cleaner
      // submit days before the re-clean happens.
      // M4: the journal is the fallback for rows arranged before the
      // reclean_* migration — a re-clean date that lives only in the
      // journal (issue_decision, or issue_resolved for the legacy
      // resolve path) gates exactly like a row one.
      const rowRecleanScheduled =
        visit.reclean_status === "scheduled" &&
        typeof visit.reclean_date === "string" &&
        !!visit.reclean_date;
      const journalDate = rowRecleanScheduled ? "" : await journalRecleanDate(visit.id);
      // MB-06: the journal could not be read — fail closed (502)
      // instead of gating on "no re-clean arranged".
      if (journalDate === null) {
        return json(502, { ok: false, error: "db_unavailable" });
      }
      const recleanScheduled = rowRecleanScheduled || !!journalDate;
      // G3: the gate date is shared with the client approve gate in
      // api/report.ts (effectiveGateDate): the re-clean date when one
      // is scheduled, else the effective visit date — the confirmed
      // date from the journal when set, else the scheduled visit
      // date. The two gates must never disagree about which date
      // allows a report.
      const recleanDate = rowRecleanScheduled ? (visit.reclean_date as string) : journalDate;
      // 16.11: the journal is append-only and confirm logs a NEW
      // visit_confirmed event on every confirmation — including a
      // date change (owner Change -> confirm). The gate must read the
      // LATEST event, not the first: the old unordered limit=1 read
      // the ORIGINAL confirmation date, so after a move 30.11 -> today
      // the submit gate still saw 30.11 (report_too_early) while the
      // whole UI showed today and enabled Finish. report.ts already
      // reads the latest event; this mirrors it.
      const confirmedDate = recleanDate
        ? ""
        : confirmedDateOf(await dbSelect<{ event: string; detail: { date?: string } | null }>(
            "gh_events",
            `visit_id=eq.${visit.id}&event=eq.visit_confirmed&order=created_at.desc&limit=1`,
          ));
      const gateDate = effectiveGateDate(recleanDate, confirmedDate, visit.visit_date);
      if (isFutureVisitDate(gateDate)) {
        return json(400, { ok: false, error: "report_too_early", visit_date: gateDate, ...(recleanScheduled ? { reclean: true } : {}) });
      }
      if (!EDITABLE.has(visit.report_status)) {
        return json(409, { ok: false, error: "report_locked", report_status: visit.report_status });
      }
      // M2: a submit that carries a stale checklist revision loses
      // like a stale save — reload and retry instead of publishing
      // over a newer checklist.
      const submitRevision = typeof body["checklist_revision"] === "string" ? (body["checklist_revision"] as string) : null;
      const expected = revisionFor(visit, role);
      const part = workFor(full, role);
      if (role && (!visit.updated_at || visit.status !== resolved.visit.status ||
          visit.visit_date !== resolved.visit.visit_date || (full.free_cancellation && !full.started_at)))
        return json(409, { ok: false, error: "visit_state_changed" });
      if (role ? submitRevision !== expected : submitRevision && checklistRevisionStale(visit.updated_at, submitRevision)) {
        return json(409, { ok: false, error: "checklist_stale", checklist_revision: visit.updated_at ?? null });
      }
      // MA-03 / DA-17: a legacy row stores no checklist and the client
      // may send none either (or an empty one) — sanitizeChecklist
      // returns null for both, and the old `?? visit.checklist` left
      // a null that crashed at submitted_at below (500, before the
      // CAS). Seed the standard scope instead: the mismatch check
      // fails open against a null stored scope, missingRooms then
      // requires an explicit result and any applicable after photo,
      // and the CAS stores the seeded checklist, healing the row.
      // MB-09: a posted checklist that fails validation is a 400, not
      // a silent fallback to the stored scope — the old `??` published
      // the stored checklist while the cleaner believed their edits
      // were submitted. Only a MISSING or EMPTY checklist seeds the
      // scope (MA-03: legacy row, nothing posted — an explicit empty
      // room list means the same as no checklist, it carries no
      // labels to poison the report).
      const postedChecklist = body["checklist"];
      const postedRooms = (postedChecklist as { rooms?: unknown } | null | undefined)?.rooms;
      const postedHasRooms = Array.isArray(postedRooms) && postedRooms.length > 0;
      const sanitized = !postedHasRooms ? null : sanitizeChecklist(postedChecklist);
      if (postedHasRooms && !sanitized) {
        return json(400, { ok: false, error: "invalid_checklist" });
      }
      const scope = part;
      let checklist = sanitized ?? scope;
      // M1: the submitted room-name set must match the stored work
      // scope exactly — a fake one-room checklist never submits.
      // This coarser check runs BEFORE the MB-09 label check below,
      // so a fake checklist keeps its pinned error
      // (checklist_rooms_mismatch) instead of invalid_checklist.
      const submitMismatch = checklistRoomMismatch(scope, checklist);
      if (submitMismatch.missing.length > 0 || submitMismatch.unknown.length > 0) {
        return json(400, { ok: false, error: "checklist_rooms_mismatch", missing: submitMismatch.missing, unknown: submitMismatch.unknown });
      }
      // MB-09: labels must come from the visit's stored task-list
      // scope (same authority as M1; a legacy row with no stored
      // scope fails open, like M1).
      const unknownLabels = findUnknownChecklistLabels(scope, checklist);
      if (unknownLabels.length > 0) {
        return json(400, { ok: false, error: "invalid_checklist", unknown_labels: unknownLabels });
      }
      checklist = role ? mergeRoomWork(scope, checklist) : mergeSingleWork(full, scope, checklist);
      if (!role && allRoomsSkipped(checklist.rooms)) {
        return json(409, { ok: false, error: "no_work_completed" });
      }
      if (checklist.concerns?.some((c) => !c.decision) || checklist.rooms.some((r) => skipNeedsOwner(r, checklist.concerns))) {
        return json(409, { ok: false, error: "owner_decision_required" });
      }
      const photoRead = await dbSelectStrict<PhotoRow>("gh_photos", `visit_id=eq.${visit.id}&order=created_at.asc&limit=200`);
      if (!photoRead.ok) return json(502, { ok: false, error: "db_unavailable" });
      const publications = await loadPhotoPublications(visit.id);
      if (!publications.ok) return json(502, { ok: false, error: "db_unavailable" });
      let photos = photoRead.rows.filter((p) => isCleanerPhotoKind(p.kind) &&
        !roomPhotosBlocked(role ? full : checklist, visit.no_photo_zones, p.room) &&
        photoDownloadTtl(p.created_at, photoPublicationSentAt(p.created_at, p.kind, visit.report_sent_at, publications.publications, p.id), 1) > 0);
      const missing = role
        ? checklist.rooms.filter(r => roomNeeds(r, photos, visit.no_photo_zones, full.rooms.map(room => room.name))).map(r => r.name)
        : missingRooms(checklist, photos, visit.no_photo_zones);
      if (!role && scope !== full && full.correction && full.previous_report) {
        const room = checklist.rooms.find(r => r.name === full.correction!.room);
        const recent = photos.filter(p => !full.previous_report!.paths.includes(p.storage_path));
        if (!room || (roomNeeds(room, recent, visit.no_photo_zones, full.rooms.map(r => r.name)) &&
            !missing.includes(room.name))) missing.push(full.correction.room);
      }
      if (missing.length > 0) {
        return json(400, { ok: false, error: "rooms_incomplete", missing });
      }
      // Read the original preference from the stored scope. Neither autosaves
      // nor a posted checklist can change it or self-certify the final review.
      const priority = readPriority(scope.visit_priority);
      if (priority && !scope.priority_reviewed) {
        if (body["reviewed_priority"] !== priority) return json(409, { ok: false, error: "priority_review_required" });
        checklist.priority_reviewed = true;
      }
      const requested = visit.lockup_on && visit.lockup_on === gateDate ? gateDate : null;
      if ((body["locked_on"] ?? null) !== (second ? null : requested)) {
        return json(409, { ok: false, error: "lockup_changed" });
      }
      if (role) {
        const names = full.rooms.map(room => room.name);
        // Freeze the client's opt-outs with this part. A new verbal waiver
        // still hides the images but needs owner confirmation before billing.
        const waivers = new Set(full.team_photo_review ?? []);
        checklist.rooms = checklist.rooms.map(room => {
          waivers.delete(room.name);
          if (photoBlocked(visit.no_photo_zones, room.name, names)) return { ...room, no_photos: true };
          if (room.no_photos) waivers.add(room.name);
          return room;
        });
        const combined = combineTeamWork(full, checklist, role, randomBytes(16).toString("hex"));
        if (waivers.size) combined.team_photo_review = [...waivers];
        else delete combined.team_photo_review;
        if (visit.entry_changed_after_start) combined.team_access_review = true;
        const now = new Date().toISOString();
        if (second) combined.partner_done = now;
        else {
          combined.lead_done = now;
          if (requested) combined.locked_on = requested;
          else if (!full.team_correction) delete combined.locked_on;
        }
        if (!combined.lead_done || !combined.partner_done) {
          const written = await dbUpdateReturning("gh_visits",
            `id=eq.${visit.id}&status=eq.${visit.status}&report_status=in.(none,draft)&updated_at=eq.${encodeURIComponent(visit.updated_at!)}`,
            { checklist: combined, report_status: "draft" },
            new Date(Math.max(Date.now(), Date.parse(visit.updated_at!) + 1)).toISOString());
          if (!written) return json(502, { ok: false, error: "db_error" });
          if (!written.length) continue;
          await logEvent(visit.id, visit.booking_id, "cleaner", role + "_finished", {});
          return json(200, { ok: true, submitted: true, partner_done: !!combined.partner_done, published: false });
        }
        // Only the last writer can claim the complete report. Recheck the
        // frozen rooms too (an owner might have removed an image meanwhile).
        if (requested && combined.locked_on !== requested) combined.team_access_review = true;
        if (priority) combined.priority_reviewed = true;
        checklist = combined;
        if (checklist.concerns?.some(c => !c.decision) || checklist.rooms.some(r => skipNeedsOwner(r, checklist.concerns)))
          return json(409, { ok: false, error: "owner_decision_required" });
        photos = photos.filter(p => !roomPhotosBlocked(combined, visit.no_photo_zones, p.room));
      } else {
        if (requested) checklist.locked_on = requested;
        else if (recleanScheduled || checklist.locked_on !== gateDate) delete checklist.locked_on;
      }
      checklist.submitted_at = new Date().toISOString();
      // R01: the submitted-transition is a compare-and-swap on the
      // expected pre-states. Two concurrent Finish clicks both pass
      // the read check above; only the CAS winner publishes — the
      // loser returns the existing result instead of a second
      // publication and a second client email.
      const changed = await dbUpdateReturning<VisitRow>(
        "gh_visits",
        `id=eq.${visit.id}&report_status=in.(none,draft,returned)&status=neq.cancelled` +
          (visit.updated_at ? `&updated_at=eq.${encodeURIComponent(visit.updated_at)}` : ""),
        {
          checklist,
          lockup_on: null,
          report_status: "submitted",
          status: "report_submitted",
        },
      );
      if (!changed) return json(502, { ok: false, error: "db_error" });
      if (!changed.length) {
        if (role) continue;
        const fresh = await dbSelectStrict<VisitRow>("gh_visits", `id=eq.${visit.id}&limit=1`);
        if (!fresh.ok) return json(502, { ok: false, error: "db_unavailable" });
        const current = fresh.rows[0];
        if (current?.status === "cancelled") return json(409, { ok: false, error: "visit_not_confirmed" });
        if (current?.report_status === "submitted" || current?.report_status === "sent") {
          return json(200, submissionState(current));
        }
        if (current && submitRevision && checklistRevisionStale(current.updated_at, submitRevision)) {
          return json(409, { ok: false, error: "checklist_stale", checklist_revision: current.updated_at });
        }
        return json(409, { ok: false, error: "report_locked" });
      }
      if (role) await logEvent(visit.id, visit.booking_id, "cleaner", role + "_finished", {});
      // Task 4: a submitted re-clean report moves the re-clean to
      // "submitted" (best-effort, separate from the CAS above — the
      // column does not exist until migration 20261112_reclean_fields,
      // and a failed write must never fail the submission itself).
      // Only for a row-tracked re-clean: a journal-only re-clean has
      // no row status to move.
      if (rowRecleanScheduled) {
        await dbUpdate("gh_visits", `id=eq.${visit.id}`, { reclean_status: "submitted" });
      }
      await logEvent(visit.id, visit.booking_id, "cleaner", "report_submitted", {
        photos: photos.length,
        problem_note: checklist.problem_note ?? null,
      });
      // Finish closes entry access: the finished cleaner no longer sees
      // the client's entry details, even if the report is held. A
      // failed delete is journaled (the submitted report_status and
      // the journal gate above still block the view).
      const accessDeleted = await deleteAccess(visit.id);
      await logEvent(visit.id, visit.booking_id, "system", accessDeleted ? "entry_revoked" : "entry_revoke_failed");
      // Auto-publish: the finished report goes straight to the client —
      // no mandatory owner step between the cleaner's finish and the
      // client's report. Exceptions stay with the owner: an open issue
      // holds the report in the review queue, and a failed publish falls
      // back to the same queue instead of starting an invisible clock.
      const review = teamReviewRooms(checklist);
      const incomplete = !!role && missingRooms(checklist, photos, visit.no_photo_zones).length > 0;
      const held = incomplete || teamApprovalOnly(checklist) || review.length > 0 || visit.issue_open === true || recleanScheduled || (visit.report_status === "returned" && !!visit.checklist?.previous_report);
      if (held) {
        if (visit.report_status !== "returned" && !recleanScheduled)
          await notifyVisitProgress(visit, "visit_finished", !!requested && checklist.locked_on === requested && !checklist.team_access_review);
        const emailed = await sendOwnerEmail(visit.id,
          `Report ready for review — ${visit.client_name ?? "client"}, ${visit.visit_date ?? ""}`,
          `The report is on hold. ${checklist.team_access_review ? "Check entry and lock-up before publishing." : incomplete ? "Check missing photos before publishing." : review.length ? "Check unfinished work in " + review.map(r => r.name).join(", ") + " and confirm the scope with the client before publishing." : "Review the issue or return visit before publishing."}\n\nClient: ${visit.client_name ?? ""}\nDate: ${visit.visit_date ?? ""}\nPhotos: ${photos.length}\nCleaner note: ${checklist.problem_note ?? "—"}\n\nOpen the owner view to review the report.`,
        );
        if (!emailed) {
          await logEvent(visit.id, visit.booking_id, "system", "owner_email_failed", {
            what: "report_submitted",
          });
        }
        return json(200, { ok: true, published: false, held: true });
      }
      const published = await publishReportToClient({ ...visit, checklist, updated_at: changed[0].updated_at }, photos);
      if (published.status === "already_published") {
        // RA14: the owner published from the review queue while this
        // Finish was in flight. One publication exists — this call
        // sends nothing more, and the cleaner sees the shared result.
        return json(200, submissionState(published.visit));
      }
      if (published.status === "failed" && published.error === "visit_cancelled") {
        return json(409, { ok: false, error: "visit_not_confirmed" });
      }
      if (published.status === "failed" && published.error === "issue_open") {
        // M3: an issue opened between the held-check and the publish
        // claim — the report stays in the owner review queue, exactly
        // as if the issue had been open at submit time. The visit has
        // ended, but no report was sent and no review clock started.
        if (visit.report_status !== "returned" && !recleanScheduled)
          await notifyVisitProgress(visit, "visit_finished", !!requested && checklist.locked_on === requested && !checklist.team_access_review);
        const emailed = await sendOwnerEmail(visit.id,
          `Report ready for review — ${visit.client_name ?? "client"}, ${visit.visit_date ?? ""}`,
          `The cleaner submitted the photo report, but it is HELD for review: an issue is open on this visit.\n\nClient: ${visit.client_name ?? ""}\nDate: ${visit.visit_date ?? ""}\nPhotos: ${photos.length}\nCleaner note: ${checklist.problem_note ?? "—"}\n\nOpen the owner view to resolve the issue and send the report.`,
        );
        if (!emailed) {
          await logEvent(visit.id, visit.booking_id, "system", "owner_email_failed", {
            what: "report_submitted",
          });
        }
        return json(200, { ok: true, published: false, held: true });
      }
      if (published.status === "failed") {
        await logEvent(visit.id, visit.booking_id, "system", "report_publish_failed", {
          error: published.error,
        });
        // A tracking-only failure means the client may already have
        // the report email: say so in the owner email, so the owner
        // re-sends to reconcile (no duplicate) instead of assuming
        // the client never got it.
        const emailMayHaveGoneOut = published.email_sent === true;
        if (!emailMayHaveGoneOut && visit.report_status !== "returned" && !recleanScheduled)
          await notifyVisitProgress(visit, "visit_finished", !!requested && checklist.locked_on === requested && !checklist.team_access_review);
        const emailed = await sendOwnerEmail(visit.id,
          `Report ready for review — ${visit.client_name ?? "client"}, ${visit.visit_date ?? ""}`,
          `${emailMayHaveGoneOut ? "The report is published, but email delivery could not be recorded. Open the visit and retry the report email." : "The report could not be published. Open the saved report in the owner panel and retry."}\n\nClient: ${visit.client_name ?? ""}\nDate: ${visit.visit_date ?? ""}\nPhotos: ${photos.length}\nCleaner note: ${checklist.problem_note ?? "—"}`,
        );
        if (!emailed) {
          await logEvent(visit.id, visit.booking_id, "system", "owner_email_failed", {
            what: "report_submitted",
          });
        }
        return json(200, { ok: true, published: emailMayHaveGoneOut, publish_error: published.error, email_sent: emailMayHaveGoneOut, delivery_unconfirmed: emailMayHaveGoneOut });
      }
      const emailed = await sendOwnerEmail(visit.id,
        `${published.email_sent ? "Report published to client" : "Report email needs attention"} — ${visit.client_name ?? "client"}, ${visit.visit_date ?? ""}`,
        `${published.email_sent ? "The cleaner finished the visit and the report email was sent." : "The report is saved. Client email delivery is unconfirmed and automatic payment is paused. Open the owner panel and retry the report email."}\n\nClient: ${visit.client_name ?? ""}\nDate: ${visit.visit_date ?? ""}\nPhotos: ${photos.length}\nCleaner note: ${checklist.problem_note ?? "—"}`,
      );
      if (!emailed) {
        await logEvent(visit.id, visit.booking_id, "system", "owner_email_failed", {
          what: "report_published",
        });
      }
      return json(200, { ok: true, published: true, email_sent: published.email_sent });
    }

    return json(400, { ok: false, error: "invalid_action" });
  } catch (err) {
    console.error(JSON.stringify({ requestId, step: "cleaner", error: err instanceof Error ? err.message : String(err) }));
    return json(500, { ok: false, error: "server_error" });
  }
}
