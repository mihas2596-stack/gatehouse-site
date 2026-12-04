// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import reportHandler from "../../api/report";
import { signBooking } from "../../api/create-checkout-session";

const BID = "readiness-report";
const SENT = "2026-12-01T12:00:00.000Z";
type Row = Record<string, unknown>;
let row: Row;
let events: Row[];
let token: string;
let failure: "none" | "metadata" | "network" | "consent";
let paymentWrites: number;

const response = (data: unknown, status = 200) => ({
  ok: status < 400, status,
  json: async () => data, text: async () => JSON.stringify(data),
});
const reply = () => ({
  code: 0, body: {} as Row,
  status(code: number) { this.code = code; return this; },
  json(body: Row) { this.body = body; }, setHeader: vi.fn(), end: vi.fn(),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T15:00:00.000Z"));
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_readiness");
  vi.stubEnv("BOOKING_LINK_SECRET", "readiness-link");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service");
  vi.stubEnv("RESEND_API_KEY", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
  failure = "none";
  paymentWrites = 0;
  row = {
    id: "readiness-row", booking_id: BID, visit_no: 1,
    status: "report_sent", report_status: "sent", report_sent_at: SENT,
    amount_cents: 14900, client_email: "client@example.com",
    issue_open: true, issue_ever: true, report_bounced: false,
    visit_date: "2026-12-01", payment_intent_id: null,
  };
  events = [
    { booking_id: BID, event: "issue_opened", detail: { reason: "Missed the oven" }, created_at: "2026-12-01T13:00:00.000Z" },
    { booking_id: BID, event: "report_sent", detail: { version: 1, email_sent: true }, created_at: SENT },
  ];
  token = signBooking("readiness-link", { bid: BID, email: "client@example.com", name: "Test Client" }).token;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.host === "test.supabase.co") {
      if (url.pathname.startsWith("/storage/v1/object/upload/sign/")) {
        return response(method === "POST" ? { url: url.pathname.slice("/storage/v1".length) } : {});
      }
      if (url.pathname.endsWith("gh_photos") && method === "POST") {
        return response([{ id: "issue-photo", ...JSON.parse(String(init?.body)) }]);
      }
      if (url.pathname.endsWith("gh_visits")) {
        if (method === "PATCH") Object.assign(row, JSON.parse(String(init?.body)));
        return response([{ ...row }]);
      }
      if (url.pathname.endsWith("gh_events")) {
        if (method === "POST") {
          const event = JSON.parse(String(init?.body));
          if (failure === "consent" && event.event === "report_approved") return response({}, 503);
          events.unshift({ ...event, created_at: new Date().toISOString() });
        }
        return response(events);
      }
      return response([]);
    }
    if (url.pathname.includes("payment_intents")) {
      if (method === "POST") paymentWrites++;
      return response({ data: [] });
    }
    const customer = { id: "cus_readiness", email: "client@example.com", name: "Test Client", metadata: {
      gh_booking_id: BID, gh_payment_method: "pm_readiness", gh_state: "paid",
    } };
    if (url.pathname.endsWith("/customers/search")) return response({ data: [customer] });
    if (url.pathname.includes("payment_methods")) return response({ data: [{ id: "pm_readiness" }] });
    if (url.pathname.endsWith("/customers/cus_readiness")) {
      if (method === "POST") {
        const params = new URLSearchParams(String(init?.body));
        if (params.has("metadata[gh_report_client_action]")) {
          if (failure === "network") throw new Error("network interrupted");
          if (failure === "metadata") return response({ error: { message: "unavailable" } }, 503);
        }
      }
      return response(customer);
    }
    if (url.host === "api.resend.com") return response({ id: "issue-notification" });
    return response({}, 404);
  }));
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function approve() {
  const res = reply();
  await reportHandler({ method: "POST", headers: {}, body: {
    bt: token, action: "approve", resolve_issue: true, seen_publication_id: SENT,
  } }, res);
  return res;
}
async function readReport() {
  const res = reply();
  await reportHandler({ method: "GET", headers: {}, query: { bt: token } }, res);
  return res;
}

describe("report payment readiness", () => {
  it.each(["metadata", "network", "consent"] as const)("keeps an unpaid concern open when %s fails before charging", async scenario => {
    failure = scenario;
    const res = await approve();
    expect(res.code).toBeGreaterThanOrEqual(500);
    expect(paymentWrites).toBe(0);
    expect(row.issue_open).toBe(true);
    expect(events.some(e => e.event === "issue_resolved")).toBe(false);
    expect((await readReport()).body.state).toBe("issue_open");
  });

  it.each(["refunded", "cancelled"])("keeps durable %s state after journal history is truncated", async status => {
    row.status = status;
    row.issue_open = false;
    row.issue_ever = false;
    events = events.filter(e => e.event === "report_sent");
    expect((await readReport()).body.state).toBe(status);
    expect((await approve()).code).toBe(409);
    expect(paymentWrites).toBe(0);
    expect(events.some(e => e.event === "report_approved")).toBe(false);
  });

  it("keeps a durable waived charge closed after the waiver event leaves the journal window", async () => {
    row.charge_waived = true;
    row.issue_open = false;
    events = events.filter(e => e.event === "report_sent");
    expect((await readReport()).body.state).toBe("waived");
    expect((await approve()).body.error).toBe("charge_waived");
    expect(paymentWrites).toBe(0);
  });

  it("keeps an open concern visible when its event leaves the journal window", async () => {
    events = events.filter(e => e.event === "report_sent");
    expect((await readReport()).body.state).toBe("issue_open");
    expect((await readReport()).body.charge_timer_blocked).toBe(true);
  });

  it("keeps the in-flight payment warning after a reload", async () => {
    row.status = "payment_pending";
    expect((await readReport()).body.payment_in_flight).toBe(true);
    row.status = "paid";
    expect((await readReport()).body.payment_in_flight).toBe(false);
  });

  it("continues the photo and notifications when the Stripe mirror throws after the complaint is saved", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("OWNER_NOTIFICATION_EMAIL", "owner@example.com");
    row.issue_open = false;
    row.issue_ever = false;
    events = events.filter(e => e.event === "report_sent");
    failure = "network";
    const submit = async () => {
      const res = reply();
      await reportHandler({ method: "POST", headers: {}, body: {
        bt: token, action: "issue", reason: "The oven still needs cleaning", room: "Kitchen",
        photo: "/9j/", issue_request_id: "request-issue-metadata-network",
      } }, res);
      return res;
    };
    const first = await submit();
    expect(first.code).toBe(200);
    expect(first.body.state).toBe("issue_open");
    expect(first.body.charge_timer_blocked).toBe(true);
    expect(row.issue_open).toBe(true);
    expect(row.issue_ever).toBe(true);
    expect(events.some(e => e.event === "client_photo_stored")).toBe(true);
    const emails = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("api.resend.com"));
    expect(emails).toHaveLength(2);
    expect(emails.map(([, init]) => JSON.parse(String(init?.body)).to[0]).sort()).toEqual(["client@example.com", "owner@example.com"]);
    expect((await readReport()).body.charge_timer_blocked).toBe(true);
    expect((await submit()).body.issue_replayed).toBe(true);
    expect(events.filter(e => e.event === "issue_opened")).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("api.resend.com"))).toHaveLength(2);
    expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).includes("/storage/v1/") && init?.method === "PUT")).toHaveLength(1);
    expect(paymentWrites).toBe(0);
  });

  it.each(["first", "followup", "postpayment"])("does not turn a lost %s issue response into another note", async scenario => {
    if (scenario !== "followup") {
      row.issue_open = false;
      row.issue_ever = false;
      events = events.filter(e => e.event === "report_sent");
    }
    if (scenario === "postpayment") row.status = "paid";
    const submit = async () => {
      const res = reply();
      await reportHandler({ method: "POST", headers: {}, body: {
        bt: token, action: "issue", reason: "The oven still needs cleaning", room: "Kitchen",
        issue_request_id: "request-readiness-issue-1",
      } }, res);
      return res;
    };
    expect((await submit()).code).toBe(200);
    const replay = await submit();
    expect(replay.code).toBe(200);
    expect(replay.body.issue_replayed).toBe(true);
    expect(row.issue_open).toBe(true);
    expect(events.filter(e => (e.detail as Row)?.issue_request_id === "request-readiness-issue-1")).toHaveLength(1);
  });
});
