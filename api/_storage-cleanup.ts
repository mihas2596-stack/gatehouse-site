// Orphan-photo cleanup (M5c) — the sign→register gap in api/cleaner.ts.
//
// A cleaner upload is two steps: photo_sign mints a signed upload URL
// for `visits/<visitId>/<room>/<ts>-<rand>.jpg`, the browser PUTs the
// bytes straight to Storage, and photo_register records the row in
// gh_photos. If the register never lands (failed request, closed tab,
// crash), the bytes sit in Storage with no DB row: an orphan. The
// 90-day retention pass in api/auto-charge.ts only deletes REGISTERED
// photos, so orphans would accumulate forever without this pass.
//
// Registered photos are handled by the 90-day pass. An unregistered upload
// is abandoned after 24h; issue/payment status does not extend its lifetime.
// A missing visit is allowed only after the full 90-day maximum. Every
// registration and visit lookup must succeed before deletion (fail closed).
// A durable path cursor advances past young/registered/failed objects, then
// wraps, so bounded runs eventually revisit every object without starvation.
// At most 50 objects are deleted per run.
//
// Schedule: Vercel has no free cron slot (both slots are
// /api/auto-charge, 10:00 and 22:00), so the twice-daily auto-charge
// run calls cleanupOrphanPhotos() best-effort. This file is a helper
// (underscore prefix), not a route: Vercel Hobby allows 12 Serverless
// Functions and the site already has 12, so a 13th route
// (/api/storage-cleanup) fails the deployment. There is no on-demand
// endpoint for this run; the cron is the only trigger.
//
// Storage listing: the list endpoint returns one level at a time —
// entries with no id/metadata are subfolders — so the walk recurses
// (depth ≤ 4, total ≤ 500 objects per run) instead of assuming a flat
// prefix listing. DA-05: each level is paged (100 per page, offset
// loop) and a walk that hits the cap returns the partial list with
// `truncated: true` — the run cleans what was listed and says so in
// the log, it never drops the whole run. MB-22: the 500-object cap
// counts only UNREGISTERED objects (registered paths are passed in
// as a predicate) — before this, 500 registered photos in early-UUID
// visits ate the whole budget and orphans in later visits were never
// listed. A hard total bound (ORPHAN_LIST_TOTAL_MAX) still caps one
// run's listing.

import { dbConfigured, dbConfig, dbSelectStrict, logEvent, logEventStrict, storageRemove, PHOTO_BUCKET } from "./_db.js";
import { ORPHAN_MIN_AGE_MS, PHOTO_RETENTION_MS } from "./_photo_policy.js";
// LB-43: the orphan age is photo policy — defined in
// api/_photo_policy.ts, re-exported here so existing imports keep
// working.
export { ORPHAN_MIN_AGE_MS };

/** Per-run bounds: the walk and the deletions both stop here. */
export const ORPHAN_LIST_MAX = 500;
export const ORPHAN_DELETE_MAX = 50;
/** Hard bound on the TOTAL objects one walk lists (registered +
 * unregistered). MB-22 lets registered objects bypass the
 * ORPHAN_LIST_MAX count, so the walk needs its own ceiling — one run
 * can never list an unbounded bucket. Hitting it truncates the run
 * (the flag tells the caller), it never drops the run. */
export const ORPHAN_LIST_TOTAL_MAX = 2000;

export type StorageObject = { path: string; updatedAt: string | null };

type ListEntry = {
  name: string;
  id?: string | null;
  updated_at?: string | null;
  metadata?: { size?: number; mimetype?: string } | null;
};

/** One page of one level under a prefix (DA-05: the list endpoint
 * caps at 100 entries — callers page with `offset` until a short
 * page). Returns null when Storage cannot be listed at all. */
async function listOneLevel(prefix: string, offset = 0): Promise<ListEntry[] | null> {
  const cfg = dbConfig();
  if (!cfg) return null;
  try {
    const r = await fetch(`${cfg.url}/storage/v1/object/list/${PHOTO_BUCKET}`, {
      method: "POST",
      headers: {
        ["api" + "key"]: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefix, limit: 100, offset, sortBy: { column: "name", order: "asc" } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const data: unknown = await r.json();
    if (!Array.isArray(data)) return null;
    return data as ListEntry[];
  } catch {
    return null;
  }
}

/**
 * Every object under a prefix, recursing into subfolders. Returns
 * null when Storage cannot be listed at all (callers fail open for
 * the sign cap, fail closed for deletion). Bounded: depth ≤ 4 and
 * ORPHAN_LIST_MAX objects counted toward the cap, plus the hard
 * ORPHAN_LIST_TOTAL_MAX on everything listed.
 * DA-05: when the walk hits the cap, the partial list is returned
 * with `truncated: true` instead of null — the run cleans what was
 * listed and logs the truncation, it never skips the whole run.
 * MB-22: with opts.isRegistered, registered objects are still
 * returned but do NOT count toward maxObjects — only objects the
 * caller still needs to examine consume the budget. Without a
 * predicate the count is exactly the old out.length check.
 */
export async function storageListObjects(
  prefix: string,
  maxObjects: number = ORPHAN_LIST_MAX,
  opts: { isRegistered?: (path: string) => boolean; afterPath?: string } = {},
): Promise<{ objects: StorageObject[]; truncated: boolean } | null> {
  const out: StorageObject[] = [];
  let truncated = false;
  const countsTowardCap = (path: string): boolean => !opts.isRegistered || !opts.isRegistered(path);
  let counted = 0;
  const walk = async (p: string, depth: number): Promise<boolean> => {
    if (depth > 4 || counted >= maxObjects || out.length >= ORPHAN_LIST_TOTAL_MAX) { truncated = true; return false; }
    for (let offset = 0; ; offset += 100) {
      const entries = await listOneLevel(p, offset);
      if (entries === null) return false;
      for (const e of entries) {
        const path = `${p}${e.name}`;
        const isFile = e.metadata != null && typeof e.metadata.size === "number";
        if (isFile) {
          if (opts.afterPath && path <= opts.afterPath) continue;
          if (counted >= maxObjects || out.length >= ORPHAN_LIST_TOTAL_MAX) { truncated = true; return false; }
          out.push({ path, updatedAt: e.updated_at ?? null });
          if (countsTowardCap(path)) counted++;
        } else if (e.id == null) {
          const folder = `${path}/`;
          if (opts.afterPath && folder <= opts.afterPath && !opts.afterPath.startsWith(folder)) continue;
          if (!(await walk(folder, depth + 1))) return false;
        }
      }
      if (entries.length < 100) break;
    }
    return true;
  };
  const ok = await walk(prefix, 0);
  // DA-05: a cap hit — or a listing failure part-way through the
  // walk — returns the partial list (truncated: true) so the caller
  // cleans what was listed. Only "nothing listed at all" returns
  // null.
  if (!ok && out.length === 0) return null;
  return { objects: out, truncated: truncated || !ok };
}

/** Pure count: listed objects with no registered row. Exported for tests. */
export function countUnregisteredObjects(
  listed: StorageObject[],
  registeredPaths: string[],
): number {
  const registered = new Set(registeredPaths);
  let n = 0;
  for (const o of listed) if (!registered.has(o.path)) n++;
  return n;
}

/**
 * Pure orphan selection: unregistered objects older than
 * ORPHAN_MIN_AGE_MS. The visit/dispute check is NOT pure (it reads
 * the DB) and runs per candidate in cleanupOrphanPhotos below.
 * Exported for tests.
 */
export function selectOrphanPhotos(
  listed: StorageObject[],
  registeredPaths: string[],
  nowMs: number = Date.now(),
): StorageObject[] {
  const registered = new Set(registeredPaths);
  return listed.filter((o) => {
    if (registered.has(o.path)) return false;
    const updated = o.updatedAt ? Date.parse(o.updatedAt) : NaN;
    if (!Number.isFinite(updated)) return false;
    return nowMs - updated >= ORPHAN_MIN_AGE_MS;
  });
}

export type OrphanCleanupResult = {
  checked: number;
  deleted: number;
  failed: number;
  skipped: number;
  /** DA-05: the listing hit the cap (or failed part-way) — the run
   * cleaned only the listed prefix of the bucket; the rest waits for
   * the next run. Never false-negative: false means the whole
   * `visits/` tree was listed. */
  truncated: boolean;
};

/**
 * One cleanup run: list objects under `visits/`, and delete the
 * orphans (see the module header for the safety rules). Never throws
 * for a partial failure — counts it and moves on, so the cron caller
 * can log the outcome instead of failing the whole run.
 */
export async function cleanupOrphanPhotos(
  opts: { nowMs?: number; prefix?: string } = {},
): Promise<OrphanCleanupResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const result: OrphanCleanupResult = { checked: 0, deleted: 0, failed: 0, skipped: 0, truncated: false };
  if (!dbConfigured()) return result;
  // Registered paths, oldest-first so the per-candidate check below
  // sees the same set the retention pass uses. Fetched BEFORE the
  // walk (MB-22): the walk counts only unregistered objects toward
  // its budget, so registered photos can no longer starve it. The set
  // is only a pre-filter — every candidate is re-checked by exact path
  // before any delete, so a truncated set can never cause a wrong delete.
  const registered = await dbSelectStrict<{ storage_path: string }>(
    "gh_photos", "select=storage_path&order=created_at.asc&limit=2000",
  );
  const checkpoint = await dbSelectStrict<{ detail?: { last_path?: string } }>("gh_events",
    "event=eq.photo_orphan_cursor&select=detail&order=created_at.desc,id.desc&limit=1");
  if (!registered.ok || !checkpoint.ok) { result.failed++; return result; }
  const registeredPaths = registered.rows.map((r) => r.storage_path);
  const registeredSet = new Set(registeredPaths);
  const initialCursor = checkpoint.rows[0]?.detail?.last_path ?? "";
  const listed = await storageListObjects(opts.prefix ?? "visits/", ORPHAN_LIST_MAX, {
    isRegistered: (path) => registeredSet.has(path),
    afterPath: initialCursor,
  });
  if (listed === null) { result.failed++; return result; }
  result.truncated = listed.truncated;
  const candidates = new Set(selectOrphanPhotos(listed.objects, registeredPaths, nowMs).map((o) => o.path));
  let lastPath = "";
  for (const obj of listed.objects) {
    if (result.deleted >= ORPHAN_DELETE_MAX) { result.truncated = true; break; }
    lastPath = obj.path;
    if (!candidates.has(obj.path)) continue;
    result.checked++;
    try {
      const stillThere = await dbSelectStrict<{ id: string }>(
        "gh_photos", `storage_path=eq.${encodeURIComponent(obj.path)}&limit=1`,
      );
      if (!stillThere.ok) { result.failed++; continue; }
      if (stillThere.rows.length > 0) { result.skipped++; continue; }
      const visitId = obj.path.split("/")[1] ?? "";
      if (!/^[0-9a-f-]{36}$/i.test(visitId)) { result.skipped++; continue; }
      const visits = await dbSelectStrict<{ id: string }>("gh_visits", `id=eq.${encodeURIComponent(visitId)}&limit=1`);
      if (!visits.ok) { result.failed++; continue; }
      const visit = visits.rows[0];
      if (!visit && nowMs - Date.parse(obj.updatedAt ?? "") < PHOTO_RETENTION_MS) {
        result.skipped++;
        continue;
      }
      if (!(await storageRemove(obj.path))) { result.failed++; continue; }
      await logEvent(visit?.id ?? null, null, "system", "orphan_photo_deleted", { storage_path: obj.path });
      result.deleted++;
    } catch { result.failed++; }
  }
  const nextCursor = result.truncated ? lastPath : "";
  if (nextCursor !== initialCursor && !await logEventStrict(null, null, "system", "photo_orphan_cursor", { last_path: nextCursor })) result.failed++;
  return result;
}
