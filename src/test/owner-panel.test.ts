// @vitest-environment node
// O3/O4/O5 (owner panel, server side):
// - payment_failed is current only until a later success or payment;
// - can_charge follows the same payment-basis rule the charge action
//   enforces, so the panel never offers a retry the server refuses;
// - cleaner_link_opened_at binds to the row's current link issuance,
//   not to the whole visit history.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import handler from "../../api/owner";

const VISIT_ID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const BID = "bid-owner-panel";

type Row = Record<string, unknown>;
type Ev = { visit_id: string; event: string; detail: Record<string, unknown> | null; created_at: string };

let rows: Row[];
let events: Ev[];

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000).toISOString();
const ev = (event: string, detail: Record<string, unknown> | null, created_at: string, visitId: string = VISIT_ID): Ev =>
  ({ visit_id: visitId, event, detail, created_at });

function makeRow(overrides: Row = {}): Row {
  return {
    id: VISIT_ID, booking_id: BID, status: "report_sent", amount_cents: 20000,
    client_email: "client@example.com", report_sent_at: hoursAgo(30),
    report_bounced: false, report_status: "sent", issue_open: false, issue_ever: false,
    cleaner_name: null, cleaner_link_issuance: "newiss", cleaner_token_hash: "hash",
    cleaner_token_expires: new Date(Date.now() + 86400000).toISOString(),
    cleaner_link_version: "v2", visit_date: "2026-11-10", window: "midday",
    service: "Standard", client_name: "Casey Client", address: "1 Test Way",
    checklist: null, created_at: hoursAgo(50),
    ...overrides,
  };
}

function res() {
  return {
    code: 0,
    body: {} as Record<string, unknown>,
    status(code: number) { this.code = code; return this; },
    json(body: Record<string, unknown>) { this.body = body; },
    setHeader: vi.fn(),
    end: vi.fn(),
  };
}

beforeEach(() => {
  vi.stubEnv("ADMIN_TOKEN", "adm-secret");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  rows = [makeRow()];
  events = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = new URL(String(url));
    const okRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (u.pathname.includes("/storage/v1/object/sign/")) return okRes({ signedURL: "https://test.supabase.co/signed/x.jpg" });
    if (u.pathname.includes("/rest/v1/gh_visits")) {
      const qId = u.searchParams.get("id");
      if (qId && qId.startsWith("eq.")) {
        return okRes(rows.filter((r) => r["id"] === decodeURIComponent(qId.slice(3))));
      }
      return okRes(rows);
    }
    if (u.pathname.includes("/rest/v1/gh_photos")) return okRes([]);
    if (u.pathname.includes("/rest/v1/gh_visit_access")) return okRes([]);
    if (u.pathname.includes("/rest/v1/gh_events")) {
      const qVisit = u.searchParams.get("visit_id");
      const qEv = u.searchParams.get("event");
      let out = [...events];
      if (qVisit && qVisit.startsWith("eq.")) {
        out = out.filter((e) => e.visit_id === decodeURIComponent(qVisit.slice(3)));
      }
      if (qVisit && qVisit.startsWith("in.(")) {
        const ids = qVisit.slice(4, -1).split(",");
        out = out.filter((e) => ids.includes(e.visit_id));
      }
      if (qEv && qEv.startsWith("eq.")) out = out.filter((e) => e.event === decodeURIComponent(qEv.slice(3)));
      if (qEv && qEv.startsWith("in.(")) out = out.filter((e) => qEv.slice(4, -1).split(",").includes(e.event));
      out = out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? out.length);
      return okRes(out.slice(offset, offset + limit));
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "{}" };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const detail = async () => {
  const r = res();
  await handler(
    { method: "GET", headers: { authorization: "Bearer adm-secret" }, query: { view: "detail", visit_id: VISIT_ID } },
    r as never,
  );
  return r;
};
const list = async () => {
  const r = res();
  await handler(
    { method: "GET", headers: { authorization: "Bearer adm-secret" }, query: { view: "list" } },
    r as never,
  );
  return r;
};

describe("O3: payment_failed is current, not historical", () => {
  it("surfaces card confirmation required and clears it after a successful payment", async () => {
    events = [ev("payment_requires_action", {}, hoursAgo(1))];
    expect((await detail()).body.visit).toMatchObject({ payment_failed: true, payment_requires_action: true });
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ payment_failed: true, payment_requires_action: true });
    events.push(ev("payment_succeeded", {}, hoursAgo(0)));
    expect((await detail()).body.visit).toMatchObject({ payment_failed: false, payment_requires_action: false });
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ payment_failed: false, payment_requires_action: false });
  });
  it("a lone failure lights up", async () => {
    events = [ev("payment_failed", {}, hoursAgo(1))];
    const r = await detail();
    expect((r.body["visit"] as Row)["payment_failed"]).toBe(true);
  });
  it("a later success clears it", async () => {
    events = [ev("payment_failed", {}, hoursAgo(2)), ev("payment_succeeded", {}, hoursAgo(1))];
    const r = await detail();
    expect((r.body["visit"] as Row)["payment_failed"]).toBe(false);
  });
  it("a paid row clears it", async () => {
    rows = [makeRow({ status: "paid" })];
    events = [ev("payment_failed", {}, hoursAgo(1))];
    const r = await detail();
    expect((r.body["visit"] as Row)["payment_failed"]).toBe(false);
  });
  it("list: failed-then-succeeded is clear, failed-only is not", async () => {
    const v2id = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    rows = [rows[0], makeRow({ id: v2id, booking_id: "bid-other" })];
    events = [
      ev("payment_failed", {}, hoursAgo(2)),
      ev("payment_succeeded", {}, hoursAgo(1)),
      ev("payment_failed", {}, hoursAgo(1), v2id),
    ];
    const r = await list();
    const visits = r.body["visits"] as Row[];
    expect(visits).toHaveLength(2);
    const byId = new Map(visits.map((v) => [v["id"], v]));
    expect(byId.get(VISIT_ID)?.["payment_failed"]).toBe(false);
    expect(byId.get(v2id)?.["payment_failed"]).toBe(true);
  });
});

describe("O5: opened binds to the current issuance", () => {
  it("an old-issuance open does not count for a new link", async () => {
    events = [ev("cleaner_link_opened", { issuance: "oldiss" }, hoursAgo(1))];
    const r = await detail();
    expect((r.body["visit"] as Row)["cleaner_link_opened_at"]).toBeNull();
  });
  it("a current-issuance open counts", async () => {
    const t = hoursAgo(1);
    events = [
      ev("cleaner_link_opened", { issuance: "oldiss" }, hoursAgo(3)),
      ev("cleaner_link_opened", { issuance: "newiss" }, t),
    ];
    const r = await detail();
    expect((r.body["visit"] as Row)["cleaner_link_opened_at"]).toBe(t);
  });
});

describe("O4: can_charge follows the payment basis", () => {
  it.each(["paid", "refunded", "cancelled"])("never offers another charge for a %s visit", async (status) => {
    rows = [makeRow({ status })];
    events = [ev("report_approved", {}, hoursAgo(1))];
    const r = await detail();
    expect((r.body.visit as Row).can_charge).toBe(false);
  });
  it("client approval is a basis", async () => {
    rows = [makeRow({ report_sent_at: hoursAgo(5) })];
    events = [ev("report_approved", {}, hoursAgo(1))];
    const r = await detail();
    expect((r.body["visit"] as Row)["can_charge"]).toBe(true);
  });
  it("no basis under 24h without approval", async () => {
    rows = [makeRow({ report_sent_at: hoursAgo(5) })];
    events = [];
    const r = await detail();
    expect((r.body["visit"] as Row)["can_charge"]).toBe(false);
  });
  it("timer rule after 24h with no issue is a basis", async () => {
    events = [];
    const r = await detail();
    expect((r.body["visit"] as Row)["can_charge"]).toBe(true);
  });
});

describe("owner state survives long visit histories", () => {
  it("removes the saved-card signal after a detach and restores it for a new card", async () => {
    events = [
      ev("card_removed", { payment_method_id: "pm_old" }, hoursAgo(1)),
      ev("card_confirmed", { payment_method_id: "pm_old" }, hoursAgo(2)),
    ];
    expect((await detail()).body.visit).toMatchObject({ card_confirmed: false });
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ card_confirmed: false });
    events.push(ev("card_confirmed", { payment_method_id: "pm_new" }, hoursAgo(0)));
    expect((await detail()).body.visit).toMatchObject({ card_confirmed: true });
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ card_confirmed: true });
  });

  it("a delayed removal of the old card does not clear a replacement card", async () => {
    events = [
      ev("card_removed", { payment_method_id: "pm_old" }, hoursAgo(0)),
      ev("card_confirmed", { payment_method_id: "pm_new" }, hoursAgo(1)),
    ];
    expect((await detail()).body.visit).toMatchObject({ card_confirmed: true });
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ card_confirmed: true });
  });
  it("keeps scheduling, card and approval signals older than the activity window", async () => {
    rows = [makeRow({ report_sent_at: hoursAgo(5), visit_date: "2026-01-01" })];
    events = [
      ...Array.from({ length: 501 }, (_, index) => ev("photo_uploaded", { index }, hoursAgo(index / 1000))),
      ev("report_approved", {}, hoursAgo(1)),
      ev("visit_confirmed", { date: "2026-01-01" }, hoursAgo(6)),
      ev("card_confirmed", {}, hoursAgo(7)),
      ev("request_approved", {}, hoursAgo(8)),
    ];
    const r = await detail();
    expect(r.code).toBe(200);
    expect(r.body.visit).toMatchObject({ visit_confirmed: true, card_confirmed: true, request_approved: true, can_charge: true });
    expect(r.body.events).toHaveLength(100);
  });

  it("a declined date no longer appears confirmed in either view", async () => {
    events = [
      ev("date_proposed", { alt_dates: "2027-01-20" }, hoursAgo(1)),
      ev("visit_confirmed", { date: "2027-01-15" }, hoursAgo(2)),
    ];
    expect(((await detail()).body.visit as Row).visit_confirmed).toBe(false);
    expect(((await list()).body.visits as Row[])[0].visit_confirmed).toBe(false);
  });

  it("surfaces a customer date request while preserving the current confirmation", async () => {
    events = [
      ev("date_proposed", { date: "2027-01-20" }, hoursAgo(1)),
      ev("visit_confirmed", { date: "2027-01-15" }, hoursAgo(2)),
    ];
    const expected = { visit_confirmed: true, proposed_pending: true, proposed_date: "2027-01-20" };
    expect((await detail()).body.visit).toMatchObject(expected);
    expect(((await list()).body.visits as Row[])[0]).toMatchObject(expected);
  });

  it("shows the current post-payment complaint instead of a prior resolved complaint", async () => {
    rows = [makeRow({ status: "paid", issue_open: true })];
    events = [
      ev("postpay_issue", { reason: "A newer problem", room: "Kitchen" }, hoursAgo(1)),
      ev("issue_resolved", {}, hoursAgo(2)),
      ev("issue_opened", { reason: "An older problem", room: "Bedroom" }, hoursAgo(3)),
    ];
    expect(((await list()).body.visits as Row[])[0]).toMatchObject({ issue_reason: "A newer problem", issue_room: "Kitchen" });
  });

  it("detail retains the same review deadline as the list", async () => {
    const listed = ((await list()).body.visits as Row[])[0];
    const opened = (await detail()).body.visit as Row;
    expect(opened.auto_charge_deadline).toBe(listed.auto_charge_deadline);
    expect(opened.auto_charge_deadline).not.toBeNull();
  });
});


describe("visit-scoped client contact", () => {
  it("returns this visit's latest phone, never another client's phone", async () => {
    events = [
      ev("client_contact", { phone: "4045550100" }, hoursAgo(2)),
      ev("client_contact", { phone: "7705550123" }, hoursAgo(1)),
      ev("client_contact", { phone: "6785550199" }, hoursAgo(0), "other-visit"),
    ];
    const r = await detail();
    expect((r.body.visit as Row).client_phone).toBe("+17705550123");
  });
  it("does not return contact data to an unauthenticated request", async () => {
    events = [ev("client_contact", { phone: "7705550123" }, hoursAgo(1))];
    const r = res();
    await handler({ method: "GET", headers: {}, query: { view: "detail", visit_id: VISIT_ID } }, r as never);
    expect(r.code).toBe(401);
    expect(JSON.stringify(r.body)).not.toContain("7705550123");
  });
});

// Extension bug #1: the owner saw \"Auto-charge at <sent + 24h>\"
// even when the report went out BEFORE the visit date — the same
// wrong deadline the client saw on /visit and /report. The list now
// returns auto_charge_deadline = max(visit-date start NY, sent + 24h),
// the same server-side value /api/report returns to the client.
describe("auto-charge deadline matches the client deadline", () => {
  const atlantaToday = (nowMs = Date.now()): string =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(nowMs));
  const shiftDate = (iso: string, days: number): string => {
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const nyDateHour = (ms: number) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value;
    return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")), minute: Number(get("minute")) };
  };

  it("report sent before the visit date -> deadline is the visit date", async () => {
    const visitDate = shiftDate(atlantaToday(), 5);
    rows = [makeRow({ visit_date: visitDate, report_sent_at: hoursAgo(30) })];
    events = [];
    const r = await list();
    const visits = r.body["visits"] as Row[];
    expect(visits).toHaveLength(1);
    const deadline = visits[0]["auto_charge_deadline"] as string | null;
    expect(deadline).not.toBeNull();
    const sentMs = Date.parse(String(visits[0]["report_sent_at"]));
    const deadlineMs = Date.parse(deadline as string);
    // The bug: deadline was sent + 24h, days before the visit.
    expect(deadlineMs).toBeGreaterThan(sentMs + 24 * 3600 * 1000);
    const p = nyDateHour(deadlineMs);
    expect(p.date).toBe(visitDate);
    expect(p.hour).toBe(0);
    expect(p.minute).toBe(0);
  });

  it("report sent after the visit date -> deadline is sent + 24h", async () => {
    const visitDate = shiftDate(atlantaToday(), -5);
    rows = [makeRow({ visit_date: visitDate, report_sent_at: hoursAgo(30) })];
    events = [];
    const r = await list();
    const visits = r.body["visits"] as Row[];
    const sentMs = Date.parse(String(visits[0]["report_sent_at"]));
    const deadlineMs = Date.parse(String(visits[0]["auto_charge_deadline"]));
    expect(Math.abs(deadlineMs - (sentMs + 24 * 3600 * 1000))).toBeLessThan(2000);
  });

  it("no sent report -> no deadline", async () => {
    rows = [makeRow({ report_sent_at: null, report_status: "none" })];
    events = [];
    const r = await list();
    const visits = r.body["visits"] as Row[];
    expect(visits[0]["auto_charge_deadline"]).toBeNull();
  });
});
