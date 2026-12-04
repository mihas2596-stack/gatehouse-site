// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendPaymentFailedEmailOnce, sendReceiptEmailOnce } from "../../api/booking-action";
import { retryPaymentActionEmails } from "../../api/auto-charge";

const BID = "email-retry-readiness";
type Row = Record<string, unknown>;
let row: Row;
let events: Row[];
let requests: Array<{ key: string; body: string }>;
let deliveries: Map<string, string>;
let loseResponse: boolean;
let snapshotDbDown: boolean;
const response = (data: unknown, code = 200) => ({ ok: code < 400, status: code,
  json: async () => data, text: async () => JSON.stringify(data) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service");
  vi.stubEnv("BOOKING_LINK_SECRET", "test-link-secret");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  row = { id: "email-row", booking_id: BID, receipt_email_id: null, client_email: "client@example.com", client_name: "Test Client" };
  events = []; requests = []; deliveries = new Map(); loseResponse = true; snapshotDbDown = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.host === "test.supabase.co") {
      if (url.pathname.endsWith("gh_visits")) {
        if (method === "PATCH") Object.assign(row, JSON.parse(String(init?.body)));
        return response([{ ...row }]);
      }
      if (url.pathname.endsWith("gh_events")) {
        if (method === "POST") {
          const event = JSON.parse(String(init?.body));
          events.push({ ...event, id: events.length + 1, created_at: new Date().toISOString() });
        }
        const eventFilter = url.searchParams.get("event");
        if (snapshotDbDown && eventFilter?.endsWith("_email_prepared")) return response({}, 503);
        return response(eventFilter?.startsWith("eq.") ? events.filter(e => e.event === eventFilter.slice(3)) : events);
      }
    }
    if (url.host === "api.stripe.com") return response({ id: "cus_email", email: "client@example.com", name: "Test Client" });
    if (url.host === "api.resend.com") {
      const key = (init?.headers as Record<string, string>)["Idempotency-Key"];
      const body = String(init?.body);
      requests.push({ key, body });
      const prior = deliveries.get(key);
      if (prior && prior !== body) return response({ message: "Idempotency key reused with different payload" }, 409);
      deliveries.set(key, body);
      if (loseResponse) { loseResponse = false; throw new Error("accepted, response lost"); }
      return response({ id: "email-original" });
    }
    return response({}, 404);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const receipt = () => sendReceiptEmailOnce("sk_test", "cus_email", { gh_report_amount_cents: "14900" }, BID);
const failure = () => sendPaymentFailedEmailOnce("sk_test", "cus_email", BID, "email-row");

describe("payment emails after a lost provider response", () => {
  it.each(["receipt", "failure"])("replays the exact %s email and records only one delivery", async kind => {
    const send = kind === "receipt" ? receipt : failure;
    expect(await send()).toBe(false);
    vi.setSystemTime(new Date("2026-12-04T12:06:00.000Z"));
    expect(await send()).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(deliveries.size).toBe(1);
    const prepared = events.filter(e => String(e.event).endsWith("_email_prepared"));
    expect(prepared).toHaveLength(1);
    expect(JSON.stringify(prepared)).not.toContain("client@example.com");
    expect(JSON.stringify(prepared)).not.toContain("/visit?bt=");
    expect(await send()).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it.each(["receipt", "failure"])("does not blindly resend the %s email after the provider forgets its key", async kind => {
    const send = kind === "receipt" ? receipt : failure;
    expect(await send()).toBe(false);
    vi.setSystemTime(new Date("2026-12-05T13:00:00.000Z"));
    expect(await send()).toBe(false);
    expect(requests).toHaveLength(1);
    expect(deliveries.size).toBe(1);
  });

  it("does not send when the durable provider request cannot be read", async () => {
    snapshotDbDown = true;
    expect(await failure()).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("the scheduled recovery retries only a known payment-action email, without charging", async () => {
    row.status = "report_sent";
    row.report_status = "sent";
    row.report_sent_at = "2026-12-02T12:00:00.000Z";
    events.push({ event: "payment_requires_action", created_at: new Date().toISOString(), detail: {} });
    expect(await failure()).toBe(false);
    vi.setSystemTime(new Date("2026-12-04T12:06:00.000Z"));
    const candidates = [{ id: "cus_email", metadata: { gh_booking_id: BID, gh_state: "payment_failed" } }];
    expect(await retryPaymentActionEmails("sk_test", candidates)).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(deliveries.size).toBe(1);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("payment_intents"))).toHaveLength(0);
  });

  it.each(["paid", "payment_pending"])("does not send a decline notice while the visit is %s", async status => {
    row.status = status;
    row.report_status = "sent";
    events.push({ event: "payment_failed", created_at: new Date().toISOString(), detail: {} });
    expect(await retryPaymentActionEmails("sk_test", [{ id: "cus_email", metadata: { gh_booking_id: BID, gh_state: "payment_failed" } }])).toBe(0);
    expect(requests).toHaveLength(0);
  });
});
