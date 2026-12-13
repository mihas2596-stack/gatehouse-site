import { afterEach, describe, expect, it, vi } from "vitest";
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { formatQuoMessage, quoVisitLink, smsSegments, type QuoMessagePayload } from "../../api/_quo_messages";
import { redeemQuoLink } from "../../api/_quo_link";
import { dbRpc } from "../../api/_db";
import { PRODUCTION_SITE_ORIGIN } from "../../api/_origin";
vi.mock("../../api/_db", () => ({ dbRpc: vi.fn() }));

const now = Date.parse("2026-12-17T14:00:00Z");
const p = { date: "2026-12-18", window: "9-11 AM", name: "Maria Santos", link_token: randomUUID().replace(/-/g, "") };
const report = { kind: "report", report_at: "2026-12-18T21:30:00Z", deadline: "2026-12-19T21:30:00Z", ...p };
const format = (payload: QuoMessagePayload, at = now) => formatQuoMessage(payload, quoVisitLink(payload), at);
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("uses one protected link and one action per message; counts dynamic text as sent", () => {
  const use = (kind: string) => format({ ...p, kind })!;
  const link = quoVisitLink(p)!;
  const lines: Array<[string, string, number, number]> = [
    [use("confirmed"), `Confirmed: Maria arrives Fri, Dec 18, 9-11 AM. ${link}`, 157, 1],
    [use("changed"), `Visit update: Maria arrives Fri, Dec 18, 9-11 AM. ${link}`, 160, 1],
    [use("reminder"), `Tomorrow: Maria, 9-11 AM. Please allow entry. ${link}`, 156, 1],
    [format(report, Date.parse("2026-12-19T15:00:00Z"))!, `Your cleaning report is ready. Approve or report an issue: ${link} Without a response, your card will be charged after Dec 19 at 4:30 PM ET.`, 243, 2],
    [use("cancelled"), `Your cleaning visit was canceled. Details: ${link}`, 153, 1],
    [use("payment_issue"), `Payment needs attention. Review your options: ${link}`, 156, 1],
  ];
  for (const [text, body, units, segments] of lines) {
    expect(text).toBe(`Gatehouse Home Cleaning: ${body} Reply STOP to opt out.`);
    expect(smsSegments(text)).toEqual({ encoding: "GSM-7", units, segments });
  }
  expect(link.startsWith(`${PRODUCTION_SITE_ORIGIN}/v#`)).toBe(true);
  expect(new URL(link).hash).toMatch(/^#[\w-]{22}$/);
  expect(new URL(link).search).toBe("");
});

it("won't create unsupported, unpaid receipt, unsafe, stale or incomplete messages", () => {
  for (const kind of ["received", "paid", "assigned", "issue", "due", "cleaner_action"]) expect(format({ ...p, kind })).toBeNull();
  for (const patch of [{ name: "" }, { name: "Maria.www.example.com" }, { window: "flexible" }, { window: "09:00 - 08:00" }, { date: "2026-02-30" }]) {
    expect(format({ ...p, kind: "confirmed", ...patch })).toBeNull();
  }
  expect(format({ ...p, kind: "confirmed" }, Date.parse("2026-12-18T14:01:00Z"))).toBeNull();
  expect(format({ ...p, kind: "reminder" }, Date.parse("2026-12-16T14:00:00Z"))).toBeNull();
  expect(format({ ...p, kind: "reminder" }, Date.parse("2026-12-18T10:00:00Z"))).toBeNull();
  expect(formatQuoMessage({ ...p, kind: "confirmed" }, "https://example.com/")).toBeNull();
  expect(quoVisitLink({ link_token: "https://example.com" })).toBeNull();
});

it.each([
  ["2027-03-14", "2027-03-13T13:00:00Z"], ["2027-11-07", "2027-11-06T14:00:00Z"],
])("checks the Atlanta day and prints arrival times across DST on %s", (date, before) => {
  expect(format({ ...p, kind: "reminder", date, window: "midday" }, Date.parse(before))).toContain("11 AM-2 PM");
});

it("uses the verified deadline, preserves the complaint hold and skips expired publications", () => {
  const at = Date.parse(report.report_at);
  const withoutTimer = format({ ...report, deadline: null }, at)!;
  expect(withoutTimer).toContain("Approve or report an issue");
  expect(withoutTimer).not.toMatch(/charg|card|24 hours|response/);
  expect(format(report, at - 100)).toBeNull();
  expect(format(report, Date.parse(report.deadline))).toBeNull();
  for (const deadline of ["garbage", report.report_at]) expect(format({ ...report, deadline }, at)).toBeNull();
});

it("estimates long, extended and non-GSM names at their encoded widths", () => {
  expect(smsSegments(format({ ...p, kind: "confirmed", name: "Alexandria" })!).segments).toBe(2);
  expect(smsSegments(format({ ...p, kind: "confirmed", name: "Łukasz" })!)).toMatchObject({ encoding: "UCS-2", segments: 3 });
  expect(smsSegments("a".repeat(152) + "^" + "a".repeat(152))).toEqual({ encoding: "GSM-7", units: 306, segments: 3 });
  expect(smsSegments("😀".repeat(35))).toEqual({ encoding: "UCS-2", units: 70, segments: 1 });
  expect(smsSegments("😀".repeat(36)).segments).toBe(2);
});

it("labels only the pilot confirmation as a one-time test with no reply or appointment", () => {
  vi.stubEnv("QUO_PILOT_SITE_ORIGIN","https://pilot.gatehousehomecleaning.com");
  const text = format({...p,kind:"confirmed",test:true})!;
  expect(text).toMatch(/^Gatehouse Home Cleaning: ONE-TIME TEST\. No visit is booked\. No reply needed\./);
  expect(text).toContain("Sample: Maria, Fri, Dec 18, 9-11 AM.");
  expect(text).toContain("https://pilot.gatehousehomecleaning.com/v#");
  expect(text).toMatch(/Reply STOP to opt out\.$/);
  expect(smsSegments(text).segments).toBe(2);
  expect(format({...p,kind:"confirmed",test:false})).toMatch(/^Gatehouse Home Cleaning: Confirmed:/);
});

it("allows a pilot link on an explicitly configured Gatehouse subdomain only", () => {
  vi.stubEnv("QUO_PILOT_SITE_ORIGIN", "https://pilot.gatehousehomecleaning.com");
  expect(quoVisitLink({ ...p, test: true })).toContain("https://pilot.gatehousehomecleaning.com/v#");
  expect(quoVisitLink(p)).toContain(PRODUCTION_SITE_ORIGIN);
  for (const invalid of ["", PRODUCTION_SITE_ORIGIN, "https://gatehouse-site-test.vercel.app", "https://pilot.gatehousehomecleaning.com.example.com"]) {
    vi.stubEnv("QUO_PILOT_SITE_ORIGIN", invalid);
    expect(quoVisitLink({ ...p, test: true })).toBeNull();
  }
});

describe("private link redemption", () => {
  it("checks the live DB binding and returns only the encrypted credential", async () => {
    vi.stubEnv("BOOKING_LINK_SECRET", "isolated-local-test");
    vi.mocked(dbRpc).mockResolvedValue({ visit: "visit-a", booking: "booking-a", email: "fixture@example.invalid" });
    const result = await redeemQuoLink(new URL(quoVisitLink(p)!).hash.slice(1));
    expect(dbRpc).toHaveBeenCalledWith("gh_quo_open_link", { p_token: p.link_token });
    expect(result).toEqual({ status: 200, bt: expect.stringMatching(/^v2\.[\w-]+$/) });
    const data = Buffer.from(result.bt!.slice(3), "base64url");
    const key = createHash("sha256").update("gatehouse-booking-link:isolated-local-test").digest();
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12,28));
    const claims = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
    expect(claims).toMatchObject({ bid: "booking-a", email: "fixture@example.invalid", visit: "visit-a", sms_link: p.link_token });
  });
  it("distinguishes expired and unavailable; rejects malformed tokens without a read", async () => {
    vi.stubEnv("BOOKING_LINK_SECRET", "isolated-local-test");
    for (const token of [null, "", "Z".repeat(22), "a".repeat(32), ["a"]]) expect(await redeemQuoLink(token)).toEqual({ status: 410 });
    expect(dbRpc).not.toHaveBeenCalled();
    const token = new URL(quoVisitLink(p)!).hash.slice(1);
    vi.mocked(dbRpc).mockResolvedValue(null);
    expect(await redeemQuoLink(token)).toEqual({ status: 503 });
    vi.mocked(dbRpc).mockResolvedValue({});
    expect(await redeemQuoLink(token)).toEqual({ status: 410 });
  });
});
