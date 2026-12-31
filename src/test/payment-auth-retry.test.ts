// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chargeVisit } from "../../api/_payment_obligation";
import { confirmAttemptKey } from "../../api/_payment_intent";

type Row = Record<string, unknown>;
const BID = "authentication-retry";
const NOW = Date.parse("2026-12-04T15:00:00Z");
let row: Row, intent: Row & { id: string }, events: Row[];
let confirmResults: Array<"succeeded" | "declined" | "validation" | "timeout" | "unavailable">;
let requests: Array<{ key: string; params: Record<string, string> }>;
let race: "none" | "issue" | "waived";
const deps = { setCustomerMeta: vi.fn(), sendReceipt: vi.fn(), sendPaymentFailedEmail: vi.fn() };
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("SUPABASE_URL", "https://fixture.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-only");
  row = { id: "auth-row", booking_id: BID, status: "report_sent", report_status: "sent", report_sent_at: "2026-12-04T12:00:00Z",
    amount_cents: 14900, client_email: "client@example.test", visit_date: "2026-12-04", payment_intent_id: "pi_auth",
    issue_open: false, issue_ever: false, report_bounced: false };
  intent = { id: "pi_auth", status: "requires_payment_method", amount: 14900, currency: "usd", customer: "cus_auth",
    metadata: { gh_booking_id: BID }, created: NOW / 1000, client_secret: "pi_auth_secret_fixture", payment_method: null,
    last_payment_error: { code: "card_declined", payment_method: { id: "pm_auth" } } };
  events = [
    { event: "report_approved", detail: {}, created_at: "2026-12-04T13:00:00Z" },
    { event: "report_sent", detail: { version: 1, email_sent: true }, created_at: row.report_sent_at },
  ];
  confirmResults = ["succeeded"]; requests = []; race = "none";
  deps.setCustomerMeta.mockReset().mockResolvedValue(undefined);
  deps.sendReceipt.mockReset().mockResolvedValue(true);
  deps.sendPaymentFailedEmail.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input)), method = init.method ?? "GET";
    if (url.host === "fixture.supabase.co" && url.pathname.endsWith("/gh_visits")) {
      if (method === "PATCH") {
        const expected = url.searchParams.get("status");
        if (expected?.startsWith("eq.") && row.status !== expected.slice(3)) return response([]);
        Object.assign(row, JSON.parse(String(init.body)));
      }
      return response([row]);
    }
    if (url.host === "fixture.supabase.co" && url.pathname.endsWith("/gh_events")) {
      if (method === "POST") events.unshift({ ...JSON.parse(String(init.body)), created_at: new Date().toISOString() });
      return response(url.searchParams.get("event") === "eq.card_confirmed" ? [] : events);
    }
    if (url.pathname === "/v1/payment_intents/search") return response({ data: [intent] });
    if (url.pathname === "/v1/payment_intents/pi_auth" && method === "GET") {
      if (race === "issue") { row.issue_open = true; row.issue_ever = true; }
      if (race === "waived") row.charge_waived = true;
      return response(intent);
    }
    if (url.pathname === "/v1/payment_intents/pi_auth/confirm" && method === "POST") {
      const params = Object.fromEntries(new URLSearchParams(String(init.body)));
      requests.push({ key: new Headers(init.headers).get("Idempotency-Key")!, params });
      const result = confirmResults.shift();
      if (result === "timeout") throw new Error("fixture response lost");
      if (result === "unavailable") return response({ error: { message: "fixture unavailable" } }, 503);
      if (result === "validation" || params.off_session !== "true") return response({ error: {
        type: "invalid_request_error", message: "This PaymentIntent accepts Dashboard payment methods. You must provide a return_url.",
      } }, 400);
      if (result === "declined") return response({ error: { code: "card_declined", message: "Your card was declined.", payment_intent: intent } }, 402);
      expect(result).toBe("succeeded");
      intent.status = "succeeded"; intent.payment_method = params.payment_method;
      return response(intent);
    }
    throw new Error(`Unmocked request: ${method} ${url.pathname}`);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const charge = (paymentMethod = "pm_auth") => chargeVisit({
  secretKey: "sk_test_fixture", bookingId: BID, customerId: "cus_auth", customerEmail: "client@example.test", paymentMethod,
  source: "client_approve", allowedBases: ["client_approved"], nowMs: NOW, deps,
});
function legacyUnknown(startedOnly = false) {
  const { key } = confirmAttemptKey(BID, intent.id, "pm_auth", []);
  row.status = "payment_pending";
  events.unshift({ event: startedOnly ? "payment_confirm_started" : "payment_confirm_attempt", created_at: "2026-12-04T14:00:00Z",
    detail: { pi: intent.id, key, payment_method: "pm_auth", attempt: 1, ...(startedOnly ? {} : { outcome: "unknown" }) } });
  return key;
}

describe("existing PaymentIntent authentication and card retries", () => {
  it.each(["requires_action", "requires_payment_method"])("uses the selected replacement card for %s instead of resuming the old card's challenge", async status => {
    intent.status = status;
    intent.payment_method = status === "requires_action" ? "pm_old" : null;
    intent.last_payment_error = { code: "authentication_required", payment_method: { id: "pm_old" } };
    expect(await charge()).toMatchObject({ outcome: "paid", payment_intent: "pi_auth" });
    expect(requests).toEqual([{ key: expect.stringContaining("_off_session_v1"), params: { payment_method: "pm_auth", off_session: "true" } }]);
    expect(row.payment_intent_id).toBe("pi_auth");
  });

  it("retries an ordinary decline on the same intent with stable off-session parameters", async () => {
    confirmResults = ["declined", "declined"];
    expect(await charge()).toMatchObject({ outcome: "failed", error: "payment_failed", detail: "Your card was declined." });
    expect(await charge()).toMatchObject({ outcome: "failed", error: "payment_failed", detail: "Your card was declined." });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].params).toEqual({ payment_method: "pm_auth", off_session: "true" });
  });

  it.each([false, true])("recovers legacy unknown parameters before migrating a proven return_url validation failure (started only=%s)", async startedOnly => {
    const key = legacyUnknown(startedOnly);
    confirmResults = ["validation", "succeeded"];
    expect(await charge()).toMatchObject({ outcome: "paid", payment_intent: "pi_auth" });
    expect(requests).toEqual([
      { key, params: { payment_method: "pm_auth" } },
      { key: `${key}_off_session_v1`, params: { payment_method: "pm_auth", off_session: "true" } },
    ]);
  });

  it("keeps a legacy request unknown when replay does not establish its result", async () => {
    const key = legacyUnknown();
    confirmResults = ["unavailable"];
    expect(await charge()).toMatchObject({ outcome: "unknown", error: "payment_unknown" });
    expect(requests).toEqual([{ key, params: { payment_method: "pm_auth" } }]);
    expect(row.status).toBe("payment_pending");
  });

  it("reuses the new key and exact body after a lost response", async () => {
    confirmResults = ["timeout", "succeeded"];
    expect(await charge()).toMatchObject({ outcome: "unknown", error: "payment_unknown" });
    expect(await charge()).toMatchObject({ outcome: "paid", payment_intent: "pi_auth" });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].key).toContain("_off_session_v1");
  });

  it.each(["issue", "waived"] as const)("does not expose a resumable challenge after a fresh %s gate closes", async gate => {
    intent.status = "requires_action"; intent.payment_method = "pm_auth"; race = gate;
    const result = await charge();
    expect(result).toMatchObject({ outcome: "blocked", error: gate === "issue" ? "issue_open" : "charge_waived" });
    expect(result).not.toHaveProperty("client_secret");
    expect(requests).toHaveLength(0);
  });
});
