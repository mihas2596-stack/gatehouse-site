// Per-visit entry arrangements — SEPARATE from general notes and from
// Stripe customer metadata (spec A §6).
//
// Model: one gh_visit_access row per visit (see
// supabase/migrations/20261026_visit_access.sql). The row holds the
// client's chosen method, a non-secret note (intercom/parking) and, for
// the "arrange entry" method only, an entry secret encrypted at rest
// with AES-256-GCM under a server-only key derived from
// VISIT_ACCESS_KEY or ADMIN_TOKEN. Nothing here is ever written to
// Stripe metadata, to gh_events detail, to emails, or to logs: journal
// events record only that an entry was saved/deleted/revoked, never
// its content. The secret is never returned to the client UI — the
// client sees only has_secret — and is returned to the cleaner only
// on the assigned lead’s authorized visit day. Owner sees status only.
//
// Retention rule (fixed, automatic): the row is deleted when the visit
// is cancelled, when the cleaner finishes (report submitted/sent), and
// when it expires — visit date + 2 days, or 14 days after saving when
// the visit has no date. Expired rows are also removed lazily on read
// and by the auto-charge cron's retention pass. Nothing is kept
// indefinitely for future visits by default.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { dbConfigured, dbSelect, dbInsert, dbUpdate, dbDelete, dbDeleteCount } from "./_db.js";

export type EntryMethod = "home" | "someone" | "arrange";
export const ENTRY_METHODS: EntryMethod[] = ["home", "someone", "arrange"];
export const ENTRY_METHOD_LABEL: Record<EntryMethod, string> = {
  home: "I’ll be home to let the cleaner in.",
  someone: "Someone else will meet the cleaner.",
  arrange: "I’ll arrange entry before the visit.",
};

export type AccessRow = {
  id: string;
  visit_id: string;
  booking_id: string;
  entry_method: EntryMethod | null;
  entry_note: string | null;
  entry_secret: string | null;
  assigned_cleaner_id: string | null;
  expires_at: string | null;
  created_at?: string | null;
  // Last save (dbUpdate stamps it). A re-save for a re-clean updates
  // this while created_at stays at the original save — freshness
  // checks must read updated_at first (H5).
  updated_at?: string | null;
};

/** A saved preference or parking note cannot replace a missing code. */
export function entryIsSettled(acc: AccessRow | null | undefined, row: Record<string, unknown>): boolean {
  if (acc && isAccessExpired(acc)) return false;
  if (acc?.entry_method === "home" || acc?.entry_method === "someone") return true;
  const instructions = row.entry_detail === "other" && Boolean(acc?.entry_note?.trim() ||
    (typeof row.entry_notes === "string" && row.entry_notes.trim()));
  if (acc?.entry_method === "arrange") return Boolean(acc.entry_secret) || instructions;
  return row.entry_method === "home" || row.entry_method === "other_person" ||
    (row.entry_method === "arrange_before" && instructions);
}

export type ClientEntryView = {
  available: boolean;
  method: EntryMethod | null;
  note: string;
  has_secret: boolean;
  expires_at: string | null;
};

function accessKey(): Buffer | null {
  const raw = process.env["VISIT_ACCESS_KEY"] ?? process.env["ADMIN_TOKEN"] ?? "";
  if (!raw) return null;
  return createHash("sha256").update(`gatehouse-visit-access:${raw}`).digest();
}

export function encryptEntrySecret(plain: string): string | null {
  const key = accessKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${Buffer.concat([tag, ct]).toString("base64url")}`;
}

export function decryptEntrySecret(stored: string | null): string | null {
  if (!stored) return null;
  const key = accessKey();
  if (!key) return null;
  try {
    const parts = stored.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const iv = Buffer.from(parts[1], "base64url");
    const buf = Buffer.from(parts[2], "base64url");
    const tag = buf.subarray(0, 16);
    const ct = buf.subarray(16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Expiry for a saved entry: visit date + 2 days, else 14 days after saving. */
export function entryExpiresAt(visitDate: string | null, nowMs = Date.now()): string {
  if (visitDate) {
    const d = new Date(`${visitDate}T12:00:00Z`);
    if (!Number.isNaN(d.getTime())) return new Date(d.getTime() + 2 * 24 * 3600 * 1000).toISOString();
  }
  return new Date(nowMs + 14 * 24 * 3600 * 1000).toISOString();
}

export function isAccessExpired(row: AccessRow, nowMs = Date.now()): boolean {
  return Boolean(row.expires_at && Date.parse(row.expires_at) <= nowMs);
}

export async function loadAccess(visitId: string): Promise<AccessRow | null> {
  if (!dbConfigured()) return null;
  const rows = await dbSelect<AccessRow>(
    "gh_visit_access",
    `visit_id=eq.${encodeURIComponent(visitId)}&limit=1`,
  );
  const row = rows[0] ?? null;
  if (row && isAccessExpired(row)) {
    await dbDelete("gh_visit_access", `visit_id=eq.${encodeURIComponent(visitId)}&expires_at=eq.${encodeURIComponent(row.expires_at!)}`);
    return null;
  }
  return row;
}

/**
 * Save (or update) the client's entry arrangement. Home/someone never
 * carry a secret: any secret sent with them is rejected by the caller.
 * Returns ok:false with entry_key_missing when a secret cannot be
 * encrypted (no server key) — the method/note are still saved, the
 * secret is not stored in cleartext anywhere.
 */
export type SecretAction = "keep" | "replace" | "delete";
export async function saveAccess(args: {
  visitId: string;
  bookingId: string;
  method: EntryMethod;
  note: string;
  secret: string;
  secretAction?: SecretAction;
  cleanerId: string | null;
  visitDate: string | null;
}): Promise<{ ok: boolean; error?: string; row: AccessRow | null }> {
  if (!dbConfigured()) return { ok: false, error: "db_not_configured", row: null };
  // N11: "keep" / "replace" / "delete" are DISTINCT actions. The old
  // code treated an empty secret field as "delete": after a reload
  // the client form holds no secret, so editing only the note silently
  // wiped a saved code. Now an absent/empty secret with no explicit
  // action KEEPS the stored ciphertext; deletion happens only via
  // the explicit delete_entry action (secretAction "delete").
  const action: SecretAction = args.secretAction
    ?? (args.secret ? "replace" : "keep");
  const existing = await loadAccess(args.visitId);
  let encrypted: string | null | undefined;
  if (action === "delete") {
    encrypted = null;
  } else if (action === "replace") {
    if (!args.secret) {
      return { ok: false, error: "secret_required", row: null };
    }
    encrypted = encryptEntrySecret(args.secret);
    if (!encrypted) {
      // Save method/note, but NEVER the cleartext secret — and never
      // wipe the previously stored secret on an encryption failure
      // either: keep it untouched and report the failure honestly.
      const patch = {
        entry_method: args.method,
        entry_note: args.note || null,
        assigned_cleaner_id: args.cleanerId,
        expires_at: entryExpiresAt(args.visitDate),
      };
      if (existing) {
        await dbUpdate("gh_visit_access", `id=eq.${existing.id}`, patch);
      } else {
        await dbInsert("gh_visit_access", {
          visit_id: args.visitId, booking_id: args.bookingId, ...patch, entry_secret: null,
        });
      }
      return { ok: false, error: "entry_key_missing", row: null };
    }
  } else {
    encrypted = undefined; // keep whatever is stored
  }
  const base: Record<string, unknown> = {
    entry_method: args.method,
    entry_note: args.note || null,
    assigned_cleaner_id: args.cleanerId,
    expires_at: entryExpiresAt(args.visitDate),
  };
  if (encrypted !== undefined) base["entry_secret"] = encrypted;
  if (existing) {
    const ok = await dbUpdate("gh_visit_access", `id=eq.${existing.id}`, base);
    return { ok, row: ok ? { ...existing, ...(base as Partial<AccessRow>) } : null };
  }
  const created = await dbInsert<AccessRow>("gh_visit_access", {
    visit_id: args.visitId, booking_id: args.bookingId, ...base,
    entry_secret: encrypted ?? null,
  });
  return { ok: created !== null, row: created };
}

/** Update only the non-secret note, preserving method and secret. */
export async function saveAccessNote(
  visitId: string,
  bookingId: string,
  note: string,
  assignment?: { cleanerId: string | null; visitDate: string | null },
): Promise<boolean> {
  if (!dbConfigured()) return false;
  const existing = await loadAccess(visitId);
  if (existing) return dbUpdate("gh_visit_access", `id=eq.${existing.id}`, {
    entry_note: note || null,
    // Older owner-created note rows had no assignment. Rebind only a
    // non-secret note; editing a note must never grant a saved code to
    // another cleaner or extend that code's lifetime.
    ...(assignment && !existing.entry_secret ? {
      assigned_cleaner_id: assignment.cleanerId,
      expires_at: entryExpiresAt(assignment.visitDate),
    } : {}),
  });
  return (await dbInsert("gh_visit_access", {
    visit_id: visitId, booking_id: bookingId,
    entry_method: null, entry_note: note || null, entry_secret: null,
    // A note alone is useful to the assigned cleaner. It does not choose
    // an entry method, supply a code, or settle access for this visit.
    assigned_cleaner_id: assignment?.cleanerId ?? null,
    expires_at: entryExpiresAt(assignment?.visitDate ?? null),
  })) !== null;
}

// N09: deletion is VERIFIED. Returns true only when the DB
// confirms the row is gone (deleted count >= 0 covers "already
// gone", which is the idempotent success); false on any DB error,
// so callers never report a false "deleted".
export async function deleteAccess(visitId: string): Promise<boolean> {
  if (!dbConfigured()) return false;
  const n = await dbDeleteCount("gh_visit_access", `visit_id=eq.${encodeURIComponent(visitId)}`);
  return n >= 0;
}

/**
 * Cleaner change revokes the previous cleaner's access: the secret is
 * cleared and the row is re-bound to the new roster cleaner. The chosen
 * method is kept (it is not a secret); the client is prompted to add
 * details for the new cleaner when the method is "arrange".
 */
// N09: revoke is VERIFIED and must run BEFORE the assignment it
// protects. Returns false on any DB failure, so the caller aborts
// the cleaner change instead of leaving the old secret bound to the
// old cleaner (re-exposable by a later reassignment to them).
export async function revokeAccessForCleanerChange(
  visitId: string,
  newCleanerId: string | null,
): Promise<boolean> {
  if (!dbConfigured()) return false;
  const existing = await loadAccess(visitId);
  if (!existing) return true;
  if (existing.assigned_cleaner_id === newCleanerId) return true;
  return dbUpdate("gh_visit_access", `id=eq.${existing.id}`, {
    entry_secret: null,
    assigned_cleaner_id: newCleanerId,
  });
}

export function clientEntryView(row: AccessRow | null, available: boolean): ClientEntryView {
  if (!available || !row) {
    return { available, method: null, note: "", has_secret: false, expires_at: null };
  }
  return {
    available,
    method: row.entry_method,
    note: row.entry_note ?? "",
    has_secret: Boolean(row.entry_secret),
    expires_at: row.expires_at,
  };
}

/**
 * Cleaner visibility, checked on EVERY cleaner GET: the visit must be
 * confirmed, not cancelled, not finished (report not submitted/sent),
 * not expired, and the visit's current roster cleaner_id must equal
 * the id the client saved the entry under. Same name, different
 * cleaner_id → no secret. A name-only assignment (no roster id) never
 * exposes a secret.
 */
export function cleanerEntryView(
  row: AccessRow | null,
  visit: {
    status: string; report_status: string; cleaner_id: string | null;
    // H5: a scheduled re-clean reopens entry for the re-clean cleaner.
    reclean?: { status: string | null; cleanerId: string | null; arrangedAt: string | null } | null;
  },
  confirmed: boolean,
  events?: Array<{ event: string; created_at: string }>,
): { method: EntryMethod | null; note: string; secret: string | null; secret_undecryptable: boolean } | null {
  if (!row || !confirmed) return null;
  if (visit.status === "cancelled") return null;
  // H5: once the cleaner has finished the job (report submitted/sent),
  // entry details are never shown again — EXCEPT for a scheduled
  // re-clean, where the cleaner needs the code again. The access row
  // must be FRESH: saved after the re-clean was arranged. A leftover
  // row from the original visit (saved before the arrangement, or a
  // delete that failed) never re-exposes the old secret.
  const reclean = visit.reclean ?? null;
  const lastSavedAt = row.updated_at ?? row.created_at ?? "";
  const recleanOpen = Boolean(
    reclean && reclean.status === "scheduled" && reclean.arrangedAt
      && lastSavedAt && lastSavedAt >= reclean.arrangedAt,
  );
  if ((visit.report_status === "submitted" || visit.report_status === "sent") && !recleanOpen) return null;
  if (isAccessExpired(row)) return null;
  // N09: even if a cleanup delete failed, a cancel or a Finish
  // journaled AFTER this access row was last saved still revokes it:
  // the view gate, not only the delete, protects the secret. The
  // last-save time (not created_at) is the anchor: a re-save for a
  // re-clean must not be revoked by the ORIGINAL report submission.
  if (events && lastSavedAt) {
    const revoked = events.some(
      (e) => (e.event === "visit_cancelled" || e.event === "report_submitted")
        && e.created_at >= lastSavedAt,
    );
    if (revoked) return null;
  }
  // The entry belongs to the cleaner who does the work: the re-clean
  // cleaner for a scheduled re-clean, else the assigned cleaner.
  const effectiveCleanerId = recleanOpen && reclean!.cleanerId ? reclean!.cleanerId : visit.cleaner_id;
  if (!effectiveCleanerId || !row.assigned_cleaner_id || effectiveCleanerId !== row.assigned_cleaner_id) return null;
  // LB-47: a stored secret that no longer decrypts (key rotated) is
  // not the same as "no secret saved" — say so explicitly instead of
  // returning secret: null and letting the cleaner guess.
  const secret = decryptEntrySecret(row.entry_secret);
  return {
    method: row.entry_method,
    note: row.entry_note ?? "",
    secret,
    secret_undecryptable: row.entry_secret !== null && secret === null,
  };
}
