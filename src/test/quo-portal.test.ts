// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chargeVisit } from "../../api/_payment_obligation";
import bookingAction from "../../api/booking-action";
import card from "../../api/card-status";
import checkout from "../../api/create-checkout-session";
import report from "../../api/report";
import visit from "../../api/visit";
import { authorizeSmsVisitScope, clientVisitLink } from "../../api/_booking_links";
import { loadQuoNotices } from "../../api/_quo_owner";

const identity = { bid: "booking-fixture", email: "test@example.test", visit: "57d76f7c-bbf6-43f9-8cc4-f26ce4cd97b1", sms_link: "exampleFixturePrivateLink" };
const answer = () => ({
  code: 0, body: {} as Record<string, unknown>, status(n: number) { this.code = n; return this; },
  json(body: Record<string, unknown>) { this.body = body; }, setHeader() {}, end() {},
});
beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubEnv("BOOKING_LINK_SECRET", "test-booking-secret");
  vi.stubEnv("SUPABASE_URL", "https://db.example.test");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("a redeemed text link authorizes only the original live visit", () => {
  it.each([["visit", visit, "GET", ""], ["report", report, "GET", ""], ["approve", report, "POST", "approve"],
    ["cancel", visit, "POST", "cancel"], ["card options", card, "GET", ""], ["confirm card", card, "POST", "confirm_card"],
    ["save card", checkout, "POST", ""]] as const)("refuses a revoked %s link before accessing any customer service", async (_, handler, method, action) => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(String(url));
      return Response.json({});
    });
    const bt = new URL(clientVisitLink("sk_test_fixture", identity)).searchParams.get("bt")!;
    const res = answer();
    await handler({ method, headers: {}, query: { bt }, body: { bt, action } }, res);
    expect(res.code).toBe(403);
    expect(res.body).toMatchObject({ ok: false, state: "invalid_link" });
    expect(calls).toEqual(["https://db.example.test/rest/v1/rpc/gh_quo_open_link"]);
  });

  it.each([visit, report])("checks the same revocation on a private GET and rejects mixed credentials", async handler => {
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const bt = new URL(clientVisitLink("sk_test_fixture", identity)).searchParams.get("bt")!;
    const headers = { authorization: "Bearer " + bt };
    const revoked = answer();
    await handler({ method: "GET", headers }, revoked);
    expect(revoked.code).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(1);
    const mixed = answer();
    await handler({ method: "GET", headers, query: { bt } }, mixed);
    expect(mixed.body.ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a sibling report action, even when the booking and text link are valid", async () => {
    const fetch = vi.fn(async () => Response.json({ booking: identity.bid, email: identity.email, visit: identity.visit }));
    vi.stubGlobal("fetch", fetch);
    const bt = new URL(clientVisitLink("sk_test_fixture", identity)).searchParams.get("bt")!;
    const res = answer();
    await report({ method: "POST", headers: {}, body: {
      bt, action: "view_report", visit_id: "57d76f7c-bbf6-43f9-8cc4-f26ce4cd97b2",
      seen_publication_id: "2026-12-11T13:00:00Z",
    } }, res);
    expect(res.code).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("pins the payment lookup to the same visit when the booking changes during the request", async () => {
    const reads: URL[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const u = new URL(url);
      reads.push(u);
      return Response.json([]);
    });
    const result = await chargeVisit({ secretKey: "sk_test_fixture", bookingId: identity.bid, expectedVisitId: identity.visit,
      customerId: "cus_fixture", paymentMethod: "pm_fixture", nowMs: Date.now(), source: "client_approve", allowedBases: ["client_approved"],
      deps: { setCustomerMeta: async () => {}, sendReceipt: async () => false, sendPaymentFailedEmail: async () => {} } });
    expect(result).toEqual({ outcome: "blocked", error: "no_row" });
    expect(reads.filter(u => u.pathname.endsWith("/gh_visits")).map(u => u.searchParams.get("id"))).toEqual(["eq." + identity.visit, "eq." + identity.visit]);
    expect(reads.every(u => u.hostname === "db.example.test")).toBe(true);
  });

  it("keeps an outage retryable, and leaves ordinary booking-email tokens working", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const res = answer();
    expect(await authorizeSmsVisitScope(identity, res)).toBe(false);
    expect(res.code).toBe(503);
    expect(await authorizeSmsVisitScope({ bid: identity.bid, email: identity.email }, answer())).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("owner text follow-up", () => {
  it("shows HELP and unknown delivery, suppresses reviewed items, and omits provider and customer data", async () => {
    vi.stubEnv("QUO_PHONE_NUMBER_ID", "fixture");
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url);
      expect(path.searchParams.get("visit_id")).toBe("in.(visit-1)");
      return Response.json(path.pathname.endsWith("/gh_events") ? [
        { id: 1, visit_id: "visit-1", event: "quo_attention_reviewed", detail: { key: "j:B:failed" }, created_at: "2026-12-10" },
        { id: 2, visit_id: "visit-1", event: "quo_help_requested", detail: { message: "PRIVATE" }, created_at: "2026-12-11" },
      ] : [
        { id: "A", visit_id: "visit-1", kind: "report", state: "unknown", updated_at: "2026-12-10", private: "PRIVATE" },
        { id: "B", visit_id: "visit-1", kind: "confirmed", state: "failed", updated_at: "2026-12-10" },
      ]);
    });
    const { notices, available } = await loadQuoNotices(["visit-1"]);
    expect(available).toBe(true);
    expect(notices.get("visit-1")?.map(n => n.key)).toEqual(["h:2", "j:A:unknown"]);
    expect(JSON.stringify(notices.get("visit-1"))).not.toContain("PRIVATE");
  });

  it("reports lookup failures without blocking owner access to bookings", async () => {
    vi.stubEnv("QUO_PHONE_NUMBER_ID", "fixture");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    expect((await loadQuoNotices(["visit-1"])).available).toBe(false);
  });
});

describe("owner-recorded text opt-out", () => {
  it("requires owner authentication and the same visit, booking and current phone", async () => {
    vi.stubEnv("ADMIN_TOKEN", "owner-fixture");
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe("/rest/v1/rpc/gh_quo_owner_stop");
      expect(JSON.parse(String(init.body))).toEqual({ p_visit: identity.visit, p_booking: identity.bid, p_expected: "+14045550100" });
      return Response.json({ stopped: false });
    });
    vi.stubGlobal("fetch", fetch);
    const body = { action: "stop_customer_texts", visit_id: identity.visit, booking_id: identity.bid, client_phone: "(404) 555-0100" };
    const blocked = answer();
    await bookingAction({ method: "POST", headers: {}, body }, blocked);
    expect(blocked.code).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    const stale = answer();
    await bookingAction({ method: "POST", headers: { authorization: "Bearer owner-fixture" }, body }, stale);
    expect(stale.code).toBe(409);
    expect(stale.body.error).toBe("sms_contact_changed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
