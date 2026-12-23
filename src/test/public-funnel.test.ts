import { afterEach, expect, it, vi } from "vitest";
import { cardMeasurementHeaders, clearDeniedMeasurement, finishCardMeasurement, prepareCardMeasurement, retryCardMeasurement, trackFunnel } from "@/lib/measurement";
import template from "../../docs/analytics/gatehouse-funnel.json";

const session = "cs_live_fixture";
const bt = "mock-nonpublic";
const url = "https://checkout.stripe.com/c/pay/" + session + "#fragment";
function grant(consent = true) {
  vi.stubGlobal("Termly", { getConsentState: () => ({ analytics: consent }) });
  vi.stubGlobal("gtag", vi.fn((_get, _id, name, cb) => cb(name === "client_id" ? "1234567890.1234567890" : 1725883000)));
}
afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
});

it("maps only the public steps to a single GA4 event tag and never configures a second Ads conversion", () => {
  const { tag, trigger } = template.containerVersion;
  expect(tag).toHaveLength(1);
  expect(tag[0].type).toBe("gaawe");
  expect(tag[0].parameter).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: "eventName", value: "{{Event}}" }),
    expect.objectContaining({ key: "measurementIdOverride", value: "G-MCVGYRQZWG" }),
  ]));
  expect(tag[0].firingTriggerId).toEqual([trigger[0].triggerId]);
  const [event, host, path] = [...trigger[0].customEventFilter, ...trigger[0].filter]
    .map(condition => new RegExp(condition.parameter[1].value));
  for (const stage of ["home_view", "quote_start", "price_view", "quote_review", "booking_start",
    "lead_submit", "card_saved", "contact_submit", "form_error"]) expect(event.test("gh_" + stage)).toBe(true);
  for (const name of ["gh_page_view", "gh_report_view", "form_start", "gh_lead_submit_test", "other_gh_card_saved"]) expect(event.test(name)).toBe(false);
  expect(host.test("www.gatehousehomecleaning.com")).toBe(true);
  for (const name of ["localhost", "gatehouse.vercel.app", "gatehousehomecleaning.com.example.test"]) expect(host.test(name)).toBe(false);
  for (const page of ["/", "/quote", "/contact", "/thank-you"]) expect(path.test(page)).toBe(true);
  for (const page of ["/owner", "/cleaner", "/visit", "/report", "/save-card"]) expect(path.test(page)).toBe(false);
});

it("does not persist campaign data before consent, on refusal, or with a test marker", async () => {
  window.history.replaceState({}, "", "/quote?utm_source=ads");
  vi.resetModules();
  const mod = await import("@/lib/measurement");
  grant(false);
  expect(mod.campaignAttribution()).toEqual({});
  expect(sessionStorage.getItem("gh_campaign")).toBeNull();
  grant();
  vi.stubGlobal("ghMeasurementOff", true);
  expect(trackFunnel("gh_lead_submit")).toBe(false);
  expect(mod.campaignAttribution()).toEqual({});
  vi.stubGlobal("ghMeasurementOff", false);
  expect(mod.campaignAttribution()).toEqual({ utm_source: "ads" });
  grant(false);
  mod.clearDeniedMeasurement();
  expect(sessionStorage.getItem("gh_campaign")).toBeNull();
});

it("uses only an opted-in live checkout in the same tab for a single private return", () => {
  grant();
  prepareCardMeasurement(bt)(url);
  expect(JSON.stringify(sessionStorage)).not.toMatch(/mock-nonpublic|cs_live_|fragment/);
  vi.stubGlobal("Termly", undefined); // private shell
  expect(cardMeasurementHeaders("other", session)).toEqual({});
  expect(cardMeasurementHeaders(bt, "cs_live_other")).toEqual({});
  const expected = { "x-gh-measurement": "1234567890.1234567890|1725883000" };
  expect(cardMeasurementHeaders(bt, session)).toEqual(expected);
  expect(cardMeasurementHeaders(bt, session)).toEqual(expected); // pending, then check again
  finishCardMeasurement(bt, session);
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
});

it("discards stale or revoked permission, including withdrawal in another tab", () => {
  vi.useFakeTimers();
  grant();
  prepareCardMeasurement(bt)(url);
  vi.advanceTimersByTime(31 * 60000);
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
  prepareCardMeasurement(bt)(url);
  localStorage.clear();
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
  prepareCardMeasurement(bt)(url);
  grant(false);
  clearDeniedMeasurement();
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
});

it("does not use the handoff on blocked, unavailable, test or malformed tracking", () => {
  grant(false);
  prepareCardMeasurement(bt)(url);
  expect(vi.mocked((window as Window & { gtag?: unknown }).gtag)).not.toHaveBeenCalled();
  grant();
  prepareCardMeasurement(bt)(url.replace("cs_live_", "cs_test_"));
  expect(sessionStorage.getItem("gh_card_measurement")).toBeNull();
  vi.stubGlobal("gtag", () => { throw Error("tracking unavailable"); });
  prepareCardMeasurement(bt)(url);
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
  vi.stubGlobal("gtag", (_get: string, _id: string, _name: string, cb: (v: string) => void) => cb("unexpected"));
  prepareCardMeasurement(bt)(url);
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
});

it("can retry a cancelled Checkout for the same booking without extending consent", () => {
  vi.useFakeTimers();
  grant();
  prepareCardMeasurement(bt)(url);
  vi.stubGlobal("Termly", undefined);
  const replacement = "cs_live_replacement";
  vi.advanceTimersByTime(28 * 60000);
  retryCardMeasurement("other", url.replace(session, replacement));
  expect(cardMeasurementHeaders(bt, replacement)).toEqual({});
  retryCardMeasurement(bt, url.replace(session, replacement));
  expect(cardMeasurementHeaders(bt, session)).toEqual({});
  expect(cardMeasurementHeaders(bt, replacement)).toHaveProperty("x-gh-measurement");
  vi.advanceTimersByTime(3 * 60000);
  expect(cardMeasurementHeaders(bt, replacement)).toEqual({});
});
