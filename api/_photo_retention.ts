import { dbConfigured, dbSelectStrict, dbDelete, logEvent, logEventStrict, storageRemove } from "./_db.js";
import { PHOTO_RETENTION_MS, photoPublicationSentAt, photoRetentionExpiresAt, type PhotoPublication } from "./_photo_policy.js";

/** Publication history is independent of the 24-hour payment timer. Reading
 * only these events avoids a busy issue thread hiding the first publication. */
export async function loadPhotoPublications(
  visitId: string,
): Promise<{ ok: boolean; publications: PhotoPublication[] }> {
  if (!dbConfigured()) return { ok: false, publications: [] };
  const scope = `visit_id=eq.${encodeURIComponent(visitId)}`;
  const publications: PhotoPublication[] = [];
  // Publication events are append-only; offset paging does not race with
  // retention deletes, and an unreadable page never becomes an empty history.
  for (let offset = 0; offset < 10000; offset += 500) {
    const result = await dbSelectStrict<{ created_at: string; detail?: Record<string, unknown> | null }>(
      "gh_events", `${scope}&event=in.(report_sent,reminders_rearmed)&select=created_at,detail&order=created_at.asc,id.asc&limit=500&offset=${offset}`,
    );
    if (!result.ok) return { ok: false, publications: [] };
    for (const event of result.rows) {
      if ((event.detail?.retry === true || event.detail?.journal_repaired === true)
        && !(Array.isArray(event.detail?.photo_ids) && typeof event.detail?.report_sent_at === "string")) continue;
      const current = typeof event.detail?.report_sent_at === "string" ? event.detail.report_sent_at : event.created_at;
      const value = Array.isArray(event.detail?.photo_ids) && typeof event.detail?.photo_report_sent_at === "string" ? event.detail.photo_report_sent_at : current;
      if (Number.isFinite(Date.parse(value))) {
        const ids = event.detail?.photo_ids;
        publications.push(Array.isArray(ids) && ids.every((id) => typeof id === "string")
          ? { sent_at: value, photo_ids: ids as string[], ...(current !== value ? { report_sent_at: current } : {}) } : value);
      }
    }
    if (result.rows.length < 500) return { ok: true, publications: [...new Set(publications)] };
  }
  return { ok: false, publications: [] };
}

type RetentionPhoto = {
  id: string; visit_id: string; storage_path: string; created_at: string; kind?: string;
  gh_visits?: { booking_id?: string | null; report_sent_at?: string | null } | null;
};
export type PhotoRetentionResult = { deleted: number; failed: number; kept: number; truncated: boolean };

/** Visit status and issue flags intentionally have no part in photo expiry.
 * A durable ID cursor advances past retained/failed rows and timestamp ties;
 * wrap-around retries failures without starving the tail of a large table. */
export async function cleanupExpiredPhotos(nowMs = Date.now()): Promise<PhotoRetentionResult> {
  const result: PhotoRetentionResult = { deleted: 0, failed: 0, kept: 0, truncated: false };
  if (!dbConfigured()) return result;
  const checkpoint = await dbSelectStrict<{ detail?: { last_id?: string } }>(
    "gh_events", "event=eq.photo_retention_cursor&select=detail&order=created_at.desc,id.desc&limit=1",
  );
  if (!checkpoint.ok) return { ...result, failed: 1 };
  const initialCursor = checkpoint.rows[0]?.detail?.last_id ?? "";
  let cursor = initialCursor;
  const cutoff = new Date(nowMs - PHOTO_RETENTION_MS).toISOString();
  const contexts = new Map<string, Awaited<ReturnType<typeof loadPhotoPublications>>>();
  for (let page = 0; page < 10; page++) {
    const read = await dbSelectStrict<RetentionPhoto>("gh_photos",
      `select=id,visit_id,storage_path,created_at,kind,gh_visits(booking_id,report_sent_at)&created_at=lte.${encodeURIComponent(cutoff)}&order=id.asc&limit=200${cursor ? `&id=gt.${encodeURIComponent(cursor)}` : ""}`,
    );
    if (!read.ok) { result.failed++; break; }
    const photos = read.rows;
    for (const photo of photos) {
      if (!photo.id || !photo.storage_path || !photo.created_at || !photo.gh_visits) { result.kept++; continue; }
      let publications: PhotoPublication[] = [];
      if (photo.kind !== "client" && photo.gh_visits) {
        let history = contexts.get(photo.visit_id);
        if (!history) {
          history = await loadPhotoPublications(photo.visit_id);
          contexts.set(photo.visit_id, history);
        }
        if (!history.ok) { result.failed++; continue; }
        publications = history.publications;
      }
      const anchor = photoPublicationSentAt(photo.created_at, photo.kind, photo.gh_visits?.report_sent_at, publications, photo.id);
      const expires = photoRetentionExpiresAt(photo.created_at, anchor);
      if (expires === null || expires > nowMs) { result.kept++; continue; }
      if (!await storageRemove(photo.storage_path)) { result.failed++; continue; }
      let rowGone = false;
      for (let attempt = 0; attempt < 3 && !rowGone; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        rowGone = await dbDelete("gh_photos", `id=eq.${encodeURIComponent(photo.id)}&storage_path=eq.${encodeURIComponent(photo.storage_path)}`);
      }
      if (!rowGone) {
        result.failed++;
        console.error(`[photo-retention] storage_path ${photo.storage_path}: bytes removed; database row removal failed and will retry`);
        continue;
      }
      result.deleted++;
      await logEvent(photo.visit_id, photo.gh_visits?.booking_id ?? null, "system", "photos_retention_deleted", { count: 1, kind: photo.kind ?? "unknown" });
    }
    if (photos.length < 200) { cursor = ""; break; }
    const next = photos[photos.length - 1]?.id;
    if (!next || next === cursor) { result.failed++; break; }
    cursor = next;
    if (page === 9) result.truncated = true;
  }
  if (cursor !== initialCursor && !await logEventStrict(null, null, "system", "photo_retention_cursor", { last_id: cursor })) result.failed++;
  return result;
}
