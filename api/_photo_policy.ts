/** Shared photo policy — the one place photo lifetimes and kinds live.
 * (LB-43 / DA-50: the policy used to be scattered — retention 90d in
 * api/auto-charge.ts, signed-URL expiry per call site, kind:"client"
 * handling in three files. The values below are the policy; the call
 * sites import them instead of hard-coding their own copies.)
 *
 * Shared with the client through its pure re-export. Keep API imports
 * in api/ — this file must stay dependency-free. */
const normalZone = (value: string) => value.toLowerCase().replace(/[’']/g, "").replace(/\s+/g, " ").trim();
export const zoneParts = (zones?: string | null) => (zones ?? "").split(/[,;\n]/).map(v => v.trim()).filter(Boolean);
const familyOf = (name: string) => normalZone(name).replace(/ \d+$/, "").replace(/s$/, "");
const allZones = /^(all|any|everywhere|no photos|no photography|all rooms|every room|whole (house|home)|entire (house|home)|no photos anywhere)$/;
const bedrooms = /^(?:(?:the|my) )?(?:nursery|nurseries|(?:kids?|childs?|childrens?|main|primary|master|baby|babys|guest) (?:bed)?rooms?)$/;
function matchesZone(zone: string, room: string): boolean {
  const family = familyOf(room);
  return zone === normalZone(room) || zone === family || zone === family + "s" ||
    (family === "bedroom" && bedrooms.test(zone));
}

// Preserve the customer's original words. Never guess a numbered room from
// a nickname. Unknown free text pauses photography throughout this visit.
export function unrecognizedZone(zones: string | null | undefined, names: string[]): boolean {
  return zoneParts(zones).some(part => {
    const zone = normalZone(part);
    return !allZones.test(zone) && !names.some(name => matchesZone(zone, name));
  });
}

export function photoBlocked(zones: string | null | undefined, room: string, names?: string[]): boolean {
  if (!zones?.trim()) return false;
  if (names?.length && unrecognizedZone(zones, names)) return true;
  // A generic add-on photo could include any excluded room.
  if (["additional agreed work", "other areas"].includes(normalZone(room))) return true;
  return zoneParts(zones).some(part => {
    const zone = normalZone(part);
    if (allZones.test(zone) || matchesZone(zone, room)) return true;
    // Older callers may lack a room list. Recognize standard room names,
    // otherwise keep the restriction rather than silently discarding it.
    return !names?.length && !bedrooms.test(zone) &&
      !/^(?:kitchen|living room|(?:half )?bathrooms?|bedrooms?)(?: \d+)?$/.test(zone);
  });
}

/** Photo kinds. "before"/"after" are the cleaner's work photos;
 * "client" is a photo the client attached to an issue (complaint).
 * Client photos are evidence: the cleaner must never see or delete
 * them (api/cleaner.ts). The same 90-day maximum applies to every visit. */
export const isClientPhotoKind = (kind: string): boolean => kind === "client";
export const isCleanerPhotoKind = (kind: string): boolean => kind === "before" || kind === "after";

/** Photos expire after 90 days for every visit, regardless of payment,
 * cancellation, refund or complaint. Published work photos use their first
 * corresponding publication; unpublished and client issue photos use upload.
 * A later upload always gets its own full 90 days. */
export const PHOTO_RETENTION_DAYS = 90;
export const PHOTO_RETENTION_MS = PHOTO_RETENTION_DAYS * 24 * 3600 * 1000;

const timestamp = (value: string | null | undefined): number | null => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

export type PhotoPublication = string | { sent_at: string; photo_ids: string[]; report_sent_at?: string };

/** The first publication containing this photo, never a later republication.
 * The row date is a compatibility fallback for incomplete historical journals.
 * Client issue attachments are never part of the published work-photo report. */
export function photoPublicationSentAt(
  createdAt: string | null | undefined,
  kind: string | null | undefined,
  reportSentAt: string | null | undefined,
  publications: readonly PhotoPublication[],
  photoId?: string,
): string | null {
  if (kind === "client") return null;
  const uploaded = timestamp(createdAt);
  const inWindow = (value: string): boolean => {
    const sent = timestamp(value);
    return sent !== null && (uploaded === null || (sent >= uploaded && sent < uploaded + PHOTO_RETENTION_MS));
  };
  const eligible = publications.filter((publication) =>
    inWindow(typeof publication === "string" ? publication : publication.sent_at)
    && (typeof publication === "string" || !photoId || publication.photo_ids.includes(photoId)),
  ).map((publication) => Date.parse(typeof publication === "string" ? publication : publication.sent_at));
  const fallback = timestamp(reportSentAt);
  // An explicit membership list proves which photos were in that report;
  // the generic visit timestamp cannot turn an excluded upload into a member.
  const excludedFromFallback = photoId && publications.some((publication) =>
    typeof publication !== "string" && (timestamp(publication.sent_at) === fallback || timestamp(publication.report_sent_at) === fallback) && !publication.photo_ids.includes(photoId));
  if (!excludedFromFallback && fallback !== null && inWindow(reportSentAt!)) eligible.push(fallback);
  return eligible.length ? new Date(Math.min(...eligible)).toISOString() : null;
}

export function photoRetentionExpiresAt(
  createdAt: string | null | undefined,
  reportSentAt: string | null | undefined,
): number | null {
  const anchors = [timestamp(createdAt), timestamp(reportSentAt)].filter((t): t is number => t !== null);
  return anchors.length ? Math.max(...anchors) + PHOTO_RETENTION_MS : null;
}

/** Never mint a link beyond retention. Unknown dates fail closed for access;
 * deletion callers also require a known expiry before removing any bytes. */
export function photoDownloadTtl(
  createdAt: string | null | undefined,
  reportSentAt: string | null | undefined,
  maxTtlSeconds: number,
  nowMs = Date.now(),
): number {
  const expires = photoRetentionExpiresAt(createdAt, reportSentAt);
  return expires === null ? 0 : Math.max(0, Math.min(maxTtlSeconds, Math.floor((expires - nowMs) / 1000)));
}

/** Signed download URLs handed to the cleaner view last 24 hours: a
 * cleaning day runs long and the page stays open with the screen on,
 * and the only re-sign is on return to the tab (visibilitychange) —
 * a 1-hour TTL let the photos expire mid-visit. 24 hours covers the
 * full visit day plus the report review, and matches the client TTL.
 * A forwarded link still stops working the same day, and the cleaner
 * link itself is bearer with a 14-day life, revocable by the owner
 * (revoke_cleaner_link) — revoking it kills the entry point, not just
 * the photo URLs. Used by api/cleaner.ts. */
export const CLEANER_PHOTO_URL_TTL_SECONDS = 24 * 3600;

/** Signed download URLs handed to the client report last 24 hours —
 * the same length as the review window, so the report a client opens
 * stays readable while they decide. Used by api/report.ts (defined
 * here so the two TTLs are chosen in one place, not per call site). */
export const CLIENT_PHOTO_URL_TTL_SECONDS = 24 * 3600;

/** An unregistered upload may sit for a day while the cleaner retries
 * registration; older than this, it is abandoned, not in-flight, and
 * the orphan cleanup in api/_storage-cleanup.ts may delete it. */
export const ORPHAN_MIN_AGE_MS = 24 * 3600 * 1000;
