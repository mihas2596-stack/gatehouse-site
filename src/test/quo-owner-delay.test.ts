import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadQuoNotices } from "../../api/_quo_owner";

const { read, rpc } = vi.hoisted(() => ({ read: vi.fn(), rpc: vi.fn() }));
vi.mock("../../api/_db.js", () => ({ dbSelectStrict: read, dbRpc: rpc }));

const now = "2026-12-20T15:10:00Z"; // 10:10 Atlanta
const visit = "visit-1";
const phone = "+14045550100";
const snapshot = { date: "2026-12-21", window: "morning", cleaner: "a", start: "2026-12-21T15:00:00Z" };
const job = {
  id: "job-1", visit_id: visit, kind: "reminder", state: "pending", source_event: 5,
  due_at: "2026-12-20T15:00:00Z", expires_at: "2026-12-20T19:00:00Z", updated_at: now,
};
const active = { status: "confirmed", gh_quo_schedule: snapshot };
function fixtures(jobs = [job], current: object = active, events: object[] = [], snap: object = snapshot) {
  read.mockImplementation(async (table: string, query: string) => {
    if (table === "gh_events") return { ok: true, rows: events };
    if (table !== "gh_quo_jobs") throw new Error("Unexpected table");
    if (query.includes("gh_visits!inner")) return { ok: true, rows: [{ id: job.id, snapshot: snap, phone, gh_visits: current }] };
    expect(query).toContain("pending,expired");
    return { ok: true, rows: jobs };
  });
}
async function notices() {
  return (await loadQuoNotices([visit])).notices.get(visit) ?? [];
}
describe("owner text queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    vi.stubEnv("QUO_API_KEY", "fixture");
    rpc.mockResolvedValue(phone);
    fixtures();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

  it("waits ten sendable minutes and only reads consent; no phone or snapshot reaches the owner", async () => {
    vi.setSystemTime(Date.parse(now) - 1);
    expect(await notices()).toEqual([]);
    vi.setSystemTime(Date.parse(now));
    expect(await notices()).toEqual([{ key: "j:job-1:pending", kind: "reminder", state: "pending", at: job.due_at }]);
    expect(rpc.mock.calls).toEqual([["gh_quo_phone", { p_visit: visit }]]);
  });
  it("excludes overnight quiet hours across the spring daylight saving change", async () => {
    const late = { ...job, due_at: "2026-03-08T02:00:00Z", expires_at: "2026-03-08T15:00:00Z" };
    fixtures([late]);
    vi.setSystemTime(new Date("2026-03-08T12:09:59Z"));
    expect(await notices()).toEqual([]);
    vi.setSystemTime(new Date("2026-03-08T12:10:00Z"));
    expect(await notices()).toHaveLength(1);
  });
  it.each(["pending", "expired"])("shows expired even if the worker stopped in %s; review is per incident", async state => {
    const expired = { ...job, state, expires_at: now };
    const review = (key: string) => ({ event: "quo_attention_reviewed", visit_id: visit, detail: { key } });
    fixtures([expired], active, [review("j:job-1:pending")]);
    expect(await notices()).toMatchObject([{ key: "j:job-1:expired", state: "expired" }]);
    fixtures([expired], active, [review("j:job-1:expired")]);
    expect(await notices()).toEqual([]);
  });
  it("suppresses stale assignments, changed dates, cancellations, opt-outs and replacement successes", async () => {
    for (const change of [{ date: "2026-12-22" }, { cleaner: "b" }, { window: "afternoon" }]) {
      fixtures([job], { ...active, gh_quo_schedule: { ...snapshot, ...change } });
      expect(await notices()).toEqual([]);
    }
    fixtures([job], { ...active, status: "cancelled" });
    expect(await notices()).toEqual([]);
    fixtures();
    rpc.mockResolvedValueOnce(null);
    expect(await notices()).toEqual([]);
    fixtures([job, { ...job, id: "job-2", source_event: 6, state: "delivered" }]);
    expect(await notices()).toEqual([]);
  });
  it("tracks only the active report and switches to payment follow-up when necessary", async () => {
    const pub = { report_at: "2026-12-20T14:00:00Z" };
    const report = { status: "report_sent", report_status: "sent", report_sent_at: pub.report_at, report_email_id: "email", gh_quo_report: 7 };
    fixtures([{ ...job, kind: "report" }], report, [], pub);
    expect(await notices()).toHaveLength(1);
    fixtures([{ ...job, kind: "report" }], { ...report, issue_open: true }, [], pub);
    expect(await notices()).toEqual([]);
    fixtures([{ ...job, kind: "payment_issue" }], { ...report, gh_quo_payment_event: 8 }, [], pub);
    expect(await notices()).toHaveLength(1);
    fixtures([{ ...job, kind: "payment_issue" }], { ...report, status: "paid", gh_quo_payment_event: 8 }, [], pub);
    expect(await notices()).toEqual([]);
  });
  it("keeps HELP and carrier notices available on secondary read failure", async () => {
    read.mockResolvedValueOnce({ ok: true, rows: [job, { ...job, id: "other", state: "undelivered" }] })
      .mockResolvedValueOnce({ ok: true, rows: [{ id: 9, event: "quo_help_requested", visit_id: visit, created_at: now }] })
      .mockResolvedValueOnce({ ok: false, rows: [] });
    const result = await loadQuoNotices([visit]);
    expect(result.available).toBe(false);
    expect(result.notices.get(visit)?.map(n => n.key).sort()).toEqual(["h:9", "j:other:undelivered"]);
  });
});
