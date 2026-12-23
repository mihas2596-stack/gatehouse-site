// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import action from "../../api/booking-action";

type Row = Record<string, unknown>;
const booking = "fixture-team";
const visitId = "2c71ee41-d1bb-4f64-b7a5-d4918c229dbc";
const customer = { id: "cus_pair", email: "pair@example.test", metadata: { gh_booking_id: booking, gh_state: "card_ready" } };
const fixture = [
  { id: "a", name: "Alex", phone: "7705550100", photo_url: null, active: true },
  { id: "b", name: "Bea", phone: "7705550101", photo_url: null, active: true },
  { id: "c", name: "Casey", phone: null, photo_url: null, active: true },
  { id: "d", name: "Dev", phone: null, photo_url: null, active: false },
];
const assign = { action: "assign_confirm", cleaner_id: "a", partner_id: "b", confirmed_date: "2099-12-28", confirmed_window: "midday" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
let visit: Row;
let scenario = 0;
let collide: string | null;
let concurrentChange: boolean;
let emitted: string[];

async function call(fields: Row) {
  let code = 0, body: Row = {};
  await action({ method: "POST", headers: { authorization: "Bearer fixture-owner", "x-forwarded-for": `192.0.2.${scenario}` }, body: { booking_id: booking, ...fields } }, {
    setHeader() {}, end() {}, status(n: number) { code = n; return this; }, json(output: Row) { body = output; },
  });
  return { code, ...body } as Row;
}

describe("one visit, two roster assignments", () => {
  beforeEach(() => {
    scenario++;
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
    vi.stubEnv("ADMIN_TOKEN", "fixture-owner");
    vi.stubEnv("SUPABASE_URL", "https://db.example.test");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture");
    vi.stubEnv("RESEND_API_KEY", "fixture");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    visit = {
      id: visitId, booking_id: booking, status: "requested", visit_no: 1,
      visit_date: assign.confirmed_date, window: "midday", report_status: "none",
      job_response: null, cleaner_profile: null, cleaner_id: null, cleaner_name: null,
      checklist: { rooms: [{ name: "Kitchen" }, { name: "Bedroom" }] },
      updated_at: "2026-12-23T12:00:00.000Z",
    };
    collide = null;
    concurrentChange = false;
    emitted = [];
    vi.stubGlobal("fetch", vi.fn(async (target: string, options?: RequestInit) => {
      const url = new URL(target);
      const query = url.searchParams;
      if (url.hostname === "api.stripe.com") {
        if (url.pathname.endsWith("/search")) return json({ data: [customer] });
        if (url.pathname.endsWith("/payment_methods")) return json({ data: [] });
        return json(customer);
      }
      if (url.hostname === "api.resend.com") {
        emitted.push(String(options?.body));
        return json({ id: "fixture-confirmation" });
      }
      if (url.hostname !== "db.example.test") return json({}, 404);
      if (url.pathname.endsWith("/gh_cleaners")) return json(fixture.filter(c => query.get("id") === "eq." + c.id));
      if (url.pathname.endsWith("/gh_visits")) {
        if (options?.method === "PATCH") {
          if (concurrentChange) visit.updated_at = "2026-12-23T12:00:02.000Z";
          if (query.has("updated_at") && query.get("updated_at") !== "eq." + visit.updated_at) return json([]);
          Object.assign(visit, JSON.parse(String(options.body)));
          return json([visit]);
        }
        if (query.has("visit_date")) {
          const clauses = query.get("or")?.slice(1, -1).split(",");
          return json(collide && clauses?.includes(collide)
            ? [{ id: "other", status: "confirmed", window: "12 PM–2 PM", job_response: null }] : []);
        }
        return json([visit]);
      }
      if (url.pathname.endsWith("/gh_events") || url.pathname.endsWith("/gh_visit_access")) return json([]);
      return json({}, 404);
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("publishes both names, keeps only the lead contact, and replaces both links on a changed partner", async () => {
    const first = await call(assign);
    expect(first).toMatchObject({ code: 200, cleaner_name: "Alex & Bea" });
    expect(visit.cleaner_profile).toEqual({ lead_name: "Alex", phone: "7705550100", photo: null, partner: { id: "b", name: "Bea" } });
    expect(first.partner_url).toBeTruthy();
    expect(first.partner_url).not.toBe(first.url);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).not.toContain("/cleaner?");
    expect(emitted[0]).not.toContain("7705550101");
    const repeat = await call(assign);
    expect(repeat.already_confirmed).toBe(true);
    expect(emitted).toHaveLength(1);
    visit.job_response = { answer: "accepted", access: "confirmed" };
    const changed = await call({ action: "set_cleaner", cleaner_id: "a", partner_id: "c" });
    expect(changed).toMatchObject({ code: 200, cleaner_name: "Alex & Casey" });
    expect(visit.job_response).toBeNull();
    expect(changed.url).not.toBe(first.url);
    expect(changed.partner_url).not.toBe(first.partner_url);
    const read = await call({ action: "get_cleaner_link" });
    expect(read).toMatchObject({ code: 200, url: changed.url, partner_url: changed.partner_url });
  });

  it("keeps the partner on a phone edit and removes them only on explicit solo selection", async () => {
    const first = await call(assign);
    expect((await call({ action: "set_cleaner", cleaner_name: "Alex & Bea", cleaner_phone: "7705550109" })).code).toBe(200);
    expect(visit.cleaner_profile).toMatchObject({ phone: "7705550109", partner: { id: "b" } });
    expect((await call({ action: "get_cleaner_link" })).partner_url).toBe(first.partner_url);
    const solo = await call({ action: "set_cleaner", cleaner_id: "a", partner_id: "" });
    expect(solo).toMatchObject({ code: 200, cleaner_name: "Alex" });
    expect(solo.url).not.toBe(first.url);
    expect(visit.cleaner_profile).not.toHaveProperty("partner");
    expect(await call({ action: "get_cleaner_link" })).not.toHaveProperty("partner_url");
  });

  it.each([["a", "duplicate_cleaner"], ["d", "cleaner_inactive"], ["unknown", "cleaner_not_found"]])(
    "refuses invalid partner %s before assigning or notifying", async (partner_id, error) => {
      expect((await call({ ...assign, partner_id })).error).toBe(error);
      expect(visit.cleaner_id).toBeNull();
      expect(emitted).toHaveLength(0);
    });

  it.each(["cleaner_id.eq.b", "cleaner_profile->partner->>id.eq.b", "cleaner_profile->partner->>id.eq.a"])(
    "checks an overlapping visit in either role (%s)", async clause => {
      collide = clause;
      expect(await call(assign)).toMatchObject({ code: 409, error: "schedule_conflict" });
      expect(visit.cleaner_id).toBeNull();
      expect(emitted).toHaveLength(0);
    });

  it("checks a solo lead against another job’s partner, and both roles on a team reschedule", async () => {
    collide = "cleaner_profile->partner->>id.eq.a";
    expect(await call({ ...assign, partner_id: "" })).toMatchObject({ code: 409, error: "schedule_conflict" });
    collide = null;
    expect((await call(assign)).code).toBe(200);
    collide = "cleaner_id.eq.b";
    const moved = { confirmed_date: "2099-12-29", confirmed_window: "12 PM–2 PM" };
    expect((await call({ ...assign, ...moved })).error).toBe("schedule_conflict");
    expect((await call({ action: "confirm", ...moved })).error).toBe("schedule_conflict");
    expect((await call({ ...assign, ...moved, repair: true })).error).toBe("schedule_conflict");
    expect(visit.visit_date).toBe(assign.confirmed_date);
    expect(emitted).toHaveLength(1);
  });

  it.each(["confirm", "assign_confirm"])("renews both links atomically on a later date via %s", async (action) => {
    const old = await call(assign);
    const moved = await call({ ...assign, action, confirmed_date: "2100-01-08" });
    expect(moved.code).toBe(200);
    const read = await call({ action: "get_cleaner_link" });
    expect(read.code).toBe(200);
    expect(read.partner_url).toBeTruthy();
    expect(read.partner_url).not.toBe(old.partner_url);
    expect(read.url).not.toBe(old.url);
    expect(visit.cleaner_token_expires).toBe("2100-01-10T23:59:59.000Z");
    const moves = vi.mocked(fetch).mock.calls.filter(([url, options]) =>
      String(url).includes("gh_visits?") && options?.method === "PATCH" && String(options.body).includes("2100-01"));
    expect(moves).toHaveLength(1);
    expect(moves[0][1]?.body).toContain("cleaner_link_issuance");
  });

  it("does not issue partner access for returned and re-clean reports", async () => {
    expect((await call(assign)).code).toBe(200);
    for (const state of ["returned", "scheduled", "submitted", "completed"]) {
      visit.reclean_status = state === "returned" ? null : state;
      visit.report_status = state === "returned" ? "returned" : "draft";
      const read = await call({ action: "get_cleaner_link" });
      expect(read.code).toBe(200);
      expect(read).not.toHaveProperty("partner_url");
    }
  });

  it("rejects stale views and competing writes without exposing links", async () => {
    await call(assign);
    for (const name of ["get_cleaner_link", "cleaner_link", "revoke_cleaner_link", "set_cleaner"]) {
      const stale = await call({ action: name, cleaner_id: "c", expected_cleaner_id: "a", expected_partner_id: "" });
      expect(stale).toMatchObject({ code: 409, error: "visit_state_changed" });
      expect(stale).not.toHaveProperty("url");
    }
    concurrentChange = true;
    const raced = await call({ ...assign, partner_id: "c" });
    expect(raced).toMatchObject({ code: 409, error: "visit_state_changed" });
    expect(visit.cleaner_profile).toMatchObject({ partner: { id: "b" } });
    expect(emitted).toHaveLength(1);
  });

  it("refuses splits of one room and changes after submission or return", async () => {
    visit.checklist = { rooms: [{ name: "Kitchen" }] };
    expect((await call(assign)).error).toBe("team_scope_too_small");
    for (const report_status of ["draft", "submitted", "sent", "returned"]) {
      visit.report_status = report_status;
      expect((await call({ ...assign, action: "set_cleaner" })).error).toBe("report_locked");
    }
    expect(emitted).toHaveLength(0);
  });
});
