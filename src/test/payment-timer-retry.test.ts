// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chargeVisit } from "../../api/_payment_obligation";
import { hydratedGhState } from "../../api/auto-charge";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const SENT = "2026-12-02T12:00:00.000Z";
const BID = "timer-retry-readiness";
type Row = Record<string, unknown>;
let row: Row;
let events: Row[];
let status: "requires_action" | "requires_payment_method" | "succeeded";
let intent: Row | null;
let creates: number;
let confirms: number;
let chargedMethods: string[];
const deps = { setCustomerMeta: vi.fn(), sendReceipt: vi.fn(), sendPaymentFailedEmail: vi.fn() };
const response = (data: unknown, code = 200) => ({
  ok: code < 400, status: code,
  json: async () => data, text: async () => JSON.stringify(data),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service");
  row = { id: "retry-row", booking_id: BID, status: "report_sent", report_status: "sent", report_sent_at: SENT,
    amount_cents: 14900, client_email: "client@example.com", visit_date: "2026-12-02",
    issue_open: false, issue_ever: false, report_bounced: false, payment_intent_id: null };
  events = [{ event: "report_sent", detail: { email_sent: true, version: 1 }, created_at: SENT }];
  intent = null; creates = 0; confirms = 0; chargedMethods = []; status = "requires_action";
  deps.setCustomerMeta.mockReset().mockResolvedValue(undefined);
  deps.sendReceipt.mockReset().mockResolvedValue(true);
  deps.sendPaymentFailedEmail.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.host === "test.supabase.co") {
      if (url.pathname.endsWith("gh_visits")) {
        if (method === "PATCH") Object.assign(row, JSON.parse(String(init?.body)));
        return response([{ ...row }]);
      }
      if (url.pathname.endsWith("gh_events")) {
        if (method === "POST") events.unshift({ ...JSON.parse(String(init?.body)), created_at: new Date().toISOString() });
        const cardQuery = url.searchParams.get("event") === "eq.card_confirmed";
        return response(cardQuery ? events.filter(e => e.event === "card_confirmed").slice(0, 1) : events.slice(0, 60));
      }
    }
    if (url.pathname.endsWith("/payment_intents/search")) return response({ data: intent ? [intent] : [] });
    if (url.pathname.endsWith("/payment_intents") || url.pathname.endsWith("/confirm")) {
      if (url.pathname.endsWith("/confirm")) confirms++; else creates++;
      chargedMethods.push(new URLSearchParams(String(init?.body)).get("payment_method") ?? "");
      intent = { id: "pi_readiness", status, amount: 14900, currency: "usd", customer: "cus_readiness",
        created: NOW / 1000, metadata: { gh_booking_id: BID }, client_secret: "pi_readiness_secret_test" };
      if (status === "requires_payment_method") return response({ error: { message: "Card declined", payment_intent: intent } }, 402);
      return response(intent);
    }
    if (url.pathname.endsWith("/payment_intents/pi_readiness")) return response(intent);
    return response({}, 404);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const charge = (source: "timer_24h" | "client_approve" = "timer_24h") => chargeVisit({
  secretKey: "sk_test_readiness", bookingId: BID, customerId: "cus_readiness", customerEmail: "client@example.com",
  paymentMethod: "pm_readiness", source, allowedBases: source === "timer_24h" ? ["timer_rule"] : ["client_approved"],
  nowMs: NOW, deps,
});

it("waits on a delayed final reminder and ignores recovery for a different email", async () => {
  status = "succeeded";
  const add = (event: string, email_id: string) => events.unshift({ event, detail: { email_id }, created_at: new Date(NOW - 5000).toISOString() });
  add("reminder_sent", "current");
  add("reminder_delayed", "current");
  add("reminder_delivered", "old");
  expect(await charge()).toMatchObject({ outcome: "blocked" });
  expect(creates).toBe(0);
  add("reminder_delivered", "current");
  expect(await charge()).toMatchObject({ outcome: "paid" });
  expect(creates).toBe(1);
});

describe("combined report eligibility", () => {
  const teamWork = () => ({ lead_done: SENT, partner_done: SENT, rooms: ["Kitchen", "Garage"].map(name => ({
    name, result: "complete", items: [{ label: "Floor", done: true }],
  })) });

  it.each(["partial", "task", "entry", "photo exception"])("requires explicit approval after owner review: %s", async reason => {
    const team = teamWork();
    if (reason === "partial") team.rooms[1].result = "partial";
    if (reason === "task") team.rooms[1].items[0].done = false;
    row.checklist = { ...team, team_access_review: reason === "entry",
      team_photo_review: reason === "photo exception" ? ["Garage"] : [] };
    status = "succeeded";
    expect(await charge()).toMatchObject({ outcome: "blocked", error: "visit_not_chargeable" });
    expect(creates).toBe(0);
    events.unshift({ event: "report_approved", detail: {}, created_at: new Date(NOW).toISOString() });
    expect(await charge("client_approve")).toMatchObject({ outcome: "paid" });
    expect(creates).toBe(1);
  });

  it("runs a single timer from the combined publication and still requires delivery", async () => {
    row.checklist = teamWork();
    status = "succeeded";
    const recent = new Date(NOW - 23 * 3600000).toISOString();
    row.report_sent_at = recent;
    events[0].created_at = recent;
    expect(await charge()).toMatchObject({ outcome: "blocked" });
    row.report_sent_at = SENT;
    events[0].created_at = SENT;
    row.report_bounced = true;
    expect(await charge()).toMatchObject({ outcome: "blocked" });
    row.report_bounced = false;
    expect(creates).toBe(0);
    expect(await charge()).toMatchObject({ outcome: "paid" });
    expect(await charge()).toMatchObject({ outcome: "blocked" });
    expect(creates).toBe(1);
  });
});

describe("payment attention after an automatic attempt", () => {
  it.each(["requires_action", "requires_payment_method"] as const)("notifies once for %s and waits for an explicit retry", async result => {
    status = result;
    expect(await charge()).toMatchObject({ outcome: "failed", error: result === "requires_action" ? "payment_requires_action" : "payment_failed" });
    expect(deps.sendPaymentFailedEmail).toHaveBeenCalledTimes(1);
    expect(deps.setCustomerMeta).toHaveBeenCalledWith({ gh_state: "payment_failed" });
    expect(await charge()).toMatchObject({ outcome: "blocked", error: "payment_retry_required" });
    expect(creates).toBe(1);
    expect(confirms).toBe(0);
    expect(deps.sendPaymentFailedEmail).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("report_sent");

    // The customer returns through the emailed visit link and explicitly
    // retries. The same intent settles; no second intent is created.
    events.unshift({ event: "report_approved", detail: {}, created_at: new Date(NOW).toISOString() });
    status = "succeeded";
    expect(await charge("client_approve")).toMatchObject({ outcome: "paid", payment_intent: "pi_readiness" });
    expect(creates).toBe(1);
    expect(confirms).toBe(1);
    expect(row.status).toBe("paid");
  });

  it("uses the active customer browser for 3DS without a duplicate email", async () => {
    events.unshift({ event: "report_approved", detail: {}, created_at: new Date(NOW).toISOString() });
    expect(await charge("client_approve")).toMatchObject({ error: "payment_requires_action", client_secret: "pi_readiness_secret_test" });
    expect(deps.sendPaymentFailedEmail).not.toHaveBeenCalled();
  });

  it("does not carry an old publication's failure into a new report", async () => {
    events.push({ event: "payment_failed", detail: {}, created_at: "2026-12-01T12:00:00.000Z" });
    status = "succeeded";
    expect(await charge()).toMatchObject({ outcome: "paid" });
    expect(creates).toBe(1);
    expect(hydratedGhState({ rowStatus: "report_sent", cancelled: false, issueOpen: false, approvedAt: null,
      failedAt: "2026-12-01T12:00:00.000Z", reportSentAt: SENT, fallbackState: "payment_failed" })).toBe("report_sent");
  });

  it("keeps the booking's saved card after its choice leaves the activity window", async () => {
    events.push(...Array.from({ length: 65 }, (_, index) => ({ event: "photo_uploaded", detail: {},
      created_at: new Date(Date.parse(SENT) - index * 1000).toISOString() })));
    events.push({ event: "card_confirmed", detail: { payment_method_id: "pm_original_booking_card" }, created_at: "2026-12-01T12:00:00.000Z" });
    status = "succeeded";
    expect(await charge()).toMatchObject({ outcome: "paid" });
    expect(chargedMethods).toEqual(["pm_original_booking_card"]);
  });
});
