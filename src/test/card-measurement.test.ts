// @vitest-environment node
import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import handler from "../../api/card-status";
import { measureVerifiedCard } from "../../api/_card_measurement";

const id = "1234567890.1234567890|1725883000";
const secret = "fixture-only";
const email = "example@example.invalid";
const collect = vi.fn();

vi.mock("../../api/_db", () => ({
  dbConfigured: () => true,
  dbSelectStrict: vi.fn(),
  logEventStrict: vi.fn(async () => true),
}));
vi.mock("../../api/_owner_email", () => ({ notifyOwnerCardReady: async () => {} }));
import { dbSelectStrict } from "../../api/_db";

beforeEach(() => {
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("STRIPE_SECRET_KEY", secret);
  vi.stubEnv("BOOKING_LINK_SECRET", secret);
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("GA4_API_SECRET", "mock-secret");
  collect.mockReset().mockResolvedValue({ status: 204 });
  vi.stubGlobal("fetch", collect);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function checkout({ test = false, live = true, session = "cs_live_fixture", intent = "succeeded" }:
  { test?: boolean | null; live?: boolean; session?: string; intent?: string } = {}) {
  const bid = randomUUID();
  const payload = Buffer.from(JSON.stringify({ bid, email, ts: Math.floor(Date.now() / 1000) })).toString("base64url");
  const bt = payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
  const row = { id: "visit", booking_id: bid, is_test: test, status: "requested", service: "Standard", stripe_customer_id: "cus_1" };
  // The Checkout webhook can finish before a customer returns.
  const journal = [{ event: "card_confirmed", detail: { payment_method_id: "pm_1" }, created_at: "2026-01-01" }];
  vi.mocked(dbSelectStrict).mockImplementation(async table => ({ ok: true, rows: table === "gh_visits" ? [row] : journal }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url.startsWith("https://www.google-analytics.com/")) return collect(url, init);
    const path = new URL(url).pathname;
    const fixtures: Record<string, unknown> = {
      "/v1/customers/cus_1": { id: "cus_1", email, metadata: {} },
      "/v1/customers/cus_1/payment_methods": { data: [{ id: "pm_1", card: {} }] },
      ["/v1/checkout/sessions/" + session]: {
        id: session, livemode: live, mode: "setup", status: "complete",
        client_reference_id: bid, setup_intent: "seti_1", customer: "cus_1",
      },
      "/v1/setup_intents/seti_1": { status: intent, payment_method: "pm_1" },
      "/v1/payment_methods/pm_1": { customer: "cus_1", card: { last4: "4242" } },
    };
    return Promise.resolve({ ok: !!fixtures[path], status: fixtures[path] ? 200 : 404, json: async () => fixtures[path] });
  });
  return async () => {
    const json = vi.fn();
    await handler({ method: "GET", query: { session_id: session, bt }, headers: { "x-gh-measurement": id } },
      { status() { return this; }, json, setHeader: vi.fn(), end: vi.fn() });
    return json.mock.calls[0][0];
  };
}

it("only measures a verified return once, even with a webhook first and parallel GETs", async () => {
  const request = checkout();
  for (const response of await Promise.all([request(), request()])) {
    expect(response).toMatchObject({ verified: true, status: "saved" });
  }
  expect(collect).toHaveBeenCalledTimes(1);
  const [url, init] = collect.mock.calls[0];
  expect(url).toBe("https://www.google-analytics.com/mp/collect?measurement_id=G-MCVGYRQZWG&api_secret=mock-secret");
  expect(init.headers).toEqual({ "Content-Type": "application/json" });
  expect(JSON.parse(init.body)).toEqual({
    client_id: "1234567890.1234567890",
    consent: { ad_user_data: "DENIED", ad_personalization: "DENIED" },
    events: [{ name: "gh_card_saved", params: { session_id: 1725883000, form_type: "quote" } }],
  });
});

it.each([{ test: true }, { test: null }, { live: false }, { session: "cs_test_fixture" }, { intent: "processing" }])(
  "does not count a test or unverified return %j", async options => {
    expect(await checkout(options)()).toMatchObject({ verified: !options.intent });
    expect(collect).not.toHaveBeenCalled();
  });

it("requires explicit well-formed opt-in, production and a configured secret", async () => {
  for (const header of [undefined, [id], "", id + "\n", id + "&bt=other", "12.34|0", email]) {
    await measureVerifiedCard(header, randomUUID());
  }
  vi.stubEnv("VERCEL_ENV", "preview");
  await measureVerifiedCard(id, randomUUID());
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("GA4_API_SECRET", "");
  await measureVerifiedCard(id, randomUUID());
  expect(collect).not.toHaveBeenCalled();
});

it("does not fail checkout on a network error or wait indefinitely for analytics", async () => {
  collect.mockRejectedValueOnce(new Error("offline"));
  expect(await checkout()()).toMatchObject({ verified: true, status: "saved" });
  vi.useFakeTimers();
  collect.mockImplementationOnce(() => new Promise(() => {}));
  const pending = measureVerifiedCard(id, randomUUID());
  await vi.advanceTimersByTimeAsync(400);
  await pending;
  expect(collect.mock.calls[1][1].signal.aborted).toBe(true);
});
