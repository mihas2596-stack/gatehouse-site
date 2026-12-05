// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { cleanupExpiredPhotos, loadPhotoPublications } from "../../api/_photo_retention";
import { PHOTO_RETENTION_MS, photoDownloadTtl, photoPublicationSentAt, photoRetentionExpiresAt } from "../../api/_photo_policy";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const day = 86400000;
const ago = (days: number) => new Date(NOW - days * day).toISOString();
type Photo = { id: string; visit_id: string; storage_path: string; created_at: string; kind: string; gh_visits: Record<string, unknown> | null };
type Event = { id: string; visit_id: string | null; booking_id?: string; event: string; created_at: string; detail?: Record<string, unknown> };
const photo = (id: number, over: Partial<Photo> = {}): Photo => ({
  id: String(id).padStart(6, "0"), visit_id: `visit-${id}`, storage_path: `visits/visit-${id}/Kitchen/work.jpg`,
  created_at: ago(100), kind: "after", gh_visits: { booking_id: `booking-${id}`, report_sent_at: ago(95), status: "paid" }, ...over,
});
function fixture(initial: Photo[], initialEvents: Event[] = []) {
  let photos = [...initial];
  const events = [...initialEvents];
  const removed: string[] = [];
  const requests: URL[] = [];
  const failedStorage = new Set<string>();
  const failedRows = new Set<string>();
  let failHistory = false;
  let failPhotoRead = false;
  vi.stubEnv("SUPABASE_URL", "https://retention.test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "local-fixture-key");
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input)); requests.push(url);
    if (url.hostname !== "retention.test.supabase.co") throw new Error("unexpected provider");
    const method = init?.method ?? "GET";
    const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.pathname === "/storage/v1/object/report-photos" && method === "DELETE") {
      const path = JSON.parse(String(init?.body)).prefixes[0];
      if (failedStorage.has(path)) return response({}, 503);
      removed.push(path); return response([]);
    }
    if (url.pathname.endsWith("/gh_photos")) {
      if (method === "DELETE") {
        const id = (url.searchParams.get("id") ?? "").slice(3);
        if (failedRows.has(id)) return response({}, 503);
        photos = photos.filter((p) => p.id !== id); return response([]);
      }
      if (failPhotoRead) return response({}, 503);
      const cutoff = (url.searchParams.get("created_at") ?? "").slice(4);
      const cursor = (url.searchParams.get("id") ?? "").slice(3);
      return response(photos.filter((p) => p.created_at <= cutoff && (!cursor || p.id > cursor)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 200));
    }
    if (url.pathname.endsWith("/gh_events")) {
      if (method === "POST") {
        const event = JSON.parse(String(init?.body)); events.push({ ...event, id: String(events.length + 1), created_at: new Date(NOW + events.length).toISOString() });
        return response([event], 201);
      }
      const filter = url.searchParams.get("event") ?? "";
      if (filter === "eq.photo_retention_cursor") return response(events.filter((e) => e.event === "photo_retention_cursor").slice(-1));
      if (failHistory) return response({}, 503);
      const visit = (url.searchParams.get("visit_id") ?? "").slice(3);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return response(events.filter((e) => e.visit_id === visit && ["report_sent", "reminders_rearmed"].includes(e.event)).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(offset, offset + 500));
    }
    throw new Error(`unexpected database path ${url.pathname}`);
  }));
  return { remaining: () => photos, removed, events, requests, failedStorage, failedRows, historyFailure: (value: boolean) => { failHistory = value; }, photoReadFailure: () => { failPhotoRead = true; } };
}
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("90-day photo lifetime for every visit", () => {
  it("deletes exactly-expired paid, unpaid, cancelled, refunded, disputed and draft photos, but retains late uploads", async () => {
    const statuses = ["paid", "report_sent", "cancelled", "refunded", "requested", "issue_open"];
    const rows = statuses.map((status, i) => photo(i, { created_at: ago(90), gh_visits: { status, issue_open: true, issue_ever: true, report_sent_at: null } }));
    rows.push(photo(20, { created_at: ago(89), kind: "client", gh_visits: { report_sent_at: ago(100), issue_open: true } }));
    rows.push(photo(21, { created_at: ago(10), gh_visits: { report_sent_at: ago(100) } }));
    const f = fixture(rows);
    const result = await cleanupExpiredPhotos(NOW);
    expect(result).toMatchObject({ deleted: 6, failed: 0, truncated: false });
    expect(f.remaining().map((p) => p.id)).toEqual(["000020", "000021"]);
  });
  it("uses the first own publication, not another visit sharing the booking, a resend or latest republication", async () => {
    const p = photo(1, { gh_visits: { booking_id: "shared", report_sent_at: ago(5) } });
    const f = fixture([p], [
      { id: "foreign", visit_id: "another-visit", booking_id: "shared", event: "report_sent", created_at: ago(99) },
      { id: "own", visit_id: p.visit_id, booking_id: "shared", event: "reminders_rearmed", created_at: ago(94), detail: { report_sent_at: ago(95) } },
      { id: "retry", visit_id: p.visit_id, event: "report_sent", created_at: ago(50), detail: { retry: true } },
      { id: "repair", visit_id: p.visit_id, event: "report_sent", created_at: ago(40), detail: { journal_repaired: true } },
    ]);
    expect(await loadPhotoPublications(p.visit_id)).toEqual({ ok: true, publications: [ago(95)] });
    expect((await cleanupExpiredPhotos(NOW)).deleted).toBe(1);
    expect(f.remaining()).toEqual([]);
  });
  it("extends only photos explicitly included in a publication; excluded uploads keep their original deadline", async () => {
    const included = photo(1, { visit_id: "one-visit", gh_visits: { report_sent_at: ago(89) } });
    const excluded = photo(2, { visit_id: "one-visit", gh_visits: { report_sent_at: ago(89) } });
    const f = fixture([included, excluded], [{ id: "publication", visit_id: "one-visit", event: "reminders_rearmed", created_at: ago(89), detail: { report_sent_at: ago(89), photo_ids: [included.id] } }]);
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 1, kept: 1 });
    expect(f.remaining()).toEqual([included]);
    expect(f.removed).toEqual([excluded.storage_path]);
  });
  it("uses a repaired immutable publication manifest at its original date", async () => {
    const p = photo(1, { gh_visits: { report_sent_at: ago(95) } });
    fixture([p], [{ id: "repair", visit_id: p.visit_id, event: "report_sent", created_at: ago(1), detail: { journal_repaired: true, report_sent_at: ago(95), photo_ids: [p.id] } }]);
    expect(await loadPhotoPublications(p.visit_id)).toEqual({ ok: true, publications: [{ sent_at: ago(95), photo_ids: [p.id] }] });
  });
  it("a delivery retry's payment timestamp cannot extend an excluded photo's lifetime", () => {
    const publication = { sent_at: ago(95), report_sent_at: ago(89), photo_ids: ["included"] };
    expect(photoPublicationSentAt(ago(100), "after", ago(89), [publication], "excluded")).toBeNull();
    expect(photoPublicationSentAt(ago(100), "after", ago(89), [publication], "included")).toBe(ago(95));
  });
  it("never revives a draft first published on or after its upload deadline", async () => {
    const p = photo(1, { created_at: ago(100), gh_visits: { report_sent_at: ago(10) } });
    const f = fixture([p], [{ id: "late", visit_id: p.visit_id, event: "report_sent", created_at: ago(9) }]);
    expect(photoPublicationSentAt(ago(100), "after", ago(10), [ago(9)])).toBeNull();
    expect((await cleanupExpiredPhotos(NOW)).deleted).toBe(1);
    expect(f.removed).toEqual([p.storage_path]);
  });
  it("gives a timely publication 90 days and a client attachment only its own upload lifetime", async () => {
    const published = photo(1, { created_at: ago(100), gh_visits: { report_sent_at: ago(89) } });
    const complaint = photo(2, { created_at: ago(91), kind: "client", gh_visits: { report_sent_at: ago(1), issue_open: true } });
    const f = fixture([published, complaint]);
    expect((await cleanupExpiredPhotos(NOW))).toMatchObject({ deleted: 1, kept: 1 });
    expect(f.remaining()).toEqual([published]);
  });
  it("does not treat unreadable publication history or an absent embedded visit as unpublished", async () => {
    const f = fixture([photo(1), photo(2, { gh_visits: null })]); f.historyFailure(true);
    expect((await cleanupExpiredPhotos(NOW))).toMatchObject({ deleted: 0, failed: 1, kept: 1 });
    expect(f.removed).toEqual([]);
  });
  it("advances past 2,000 retained photos with identical timestamps, then wraps for retry", async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => photo(i, { created_at: ago(100), kind: "after", gh_visits: { report_sent_at: ago(89) } }));
    rows.push(photo(2000));
    const f = fixture(rows);
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 0, kept: 2000, truncated: true });
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 1, truncated: false });
    expect(f.remaining()).toHaveLength(2000);
    expect(f.events.filter((e) => e.event === "photo_retention_cursor").at(-1)?.detail?.last_id).toBe("");
  });
  it("preserves pointers after storage failure and retries DB removal without exposing expired rows", async () => {
    const p = photo(1); const f = fixture([p]); f.failedStorage.add(p.storage_path);
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 0, failed: 1 });
    expect(f.remaining()).toHaveLength(1);
    f.failedStorage.clear(); f.failedRows.add(p.id);
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 0, failed: 1 });
    expect(f.remaining()).toHaveLength(1);
    expect(photoDownloadTtl(p.created_at, String(p.gh_visits?.report_sent_at), 86400, NOW)).toBe(0);
    f.failedRows.clear();
    expect(await cleanupExpiredPhotos(NOW)).toMatchObject({ deleted: 1, failed: 0 });
    expect(f.remaining()).toEqual([]);
  });
  it("caps signed URLs at the exact deadline and fails closed for unknown dates", () => {
    expect(photoDownloadTtl(ago(90), null, 86400, NOW)).toBe(0);
    expect(photoDownloadTtl(new Date(NOW - PHOTO_RETENTION_MS + 1500).toISOString(), null, 86400, NOW)).toBe(1);
    expect(photoDownloadTtl(null, null, 86400, NOW)).toBe(0);
    expect(photoRetentionExpiresAt(ago(1), ago(10))).toBe(NOW + 89 * day);
  });
});
