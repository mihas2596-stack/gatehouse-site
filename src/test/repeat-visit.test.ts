import { describe, expect, it } from "vitest";
import { googleReviewUrl, paidVisitOptions, publicShareUrl, repeatPreferences } from "../lib/repeatVisit";

const paid = { state: "paid", is_test: false };
const report = (names: string[]) => ({
  ...paid,
  booking: { service: "Standard cleaning", frequency: "every2weeks", date: "2026-12-20", first: "99" },
  checklist: { rooms: names.map(name => ({ name })), visit_priority: "private" },
  phone: "private", token: "private", photos: ["private"], address: "private", sms_consent: true,
});

describe("another visit and a private report", () => {
  it("carries only service, frequency and complete room counts to a new quote", () => {
    const data = report(["Bathroom", "Bedroom 2", "Kitchen", "Bedroom 1", "Half bathroom"]);
    expect(repeatPreferences(data)).toEqual({
      service: "standard", frequency: "every2weeks", bedrooms: 2, fullBaths: 1, halfBaths: 1,
    });
    expect(repeatPreferences({ ...data, booking: { service: "Move-in / Move‑out", frequency: "every2weeks" } }))
      .toMatchObject({ service: "moveinout", frequency: "onetime" });
    expect(repeatPreferences({ ...paid, booking: { service: "unknown", frequency: "every2weeks" } })).toEqual({});
  });

  it("does not turn mixed, collective or incomplete labels into counts", () => {
    for (const names of [["Bedroom", "Bedroom 2"], ["Bedroom 1", "Bedroom 3"],
      ["Bedroom 1", "Bedroom 1"], ["Bedrooms"], ["Bedroom", "Half bathrooms"], ["Kitchen"]]) {
      expect(repeatPreferences(report([...names, "Bathroom"]))).toEqual({ service: "standard", frequency: "every2weeks" });
    }
  });

  it("does not filter reviews by satisfaction or show public actions in a preview or test", () => {
    expect(paidVisitOptions(paid)).toBe(true);
    expect(paidVisitOptions({ ...paid, state: "issue_open", paid: true })).toBe(true);
    for (const state of ["awaiting", "issue_open", "refunded", "cancelled", "payment_issue"]) {
      expect(paidVisitOptions({ ...paid, state })).toBe(false);
    }
    expect(paidVisitOptions({ ...paid, preview: true })).toBe(false);
    expect(paidVisitOptions({ ...paid, is_test: true })).toBe(false);
    expect(paidVisitOptions({ state: "paid" })).toBe(false);
  });

  it("keeps public destinations independent from the visit and requires explicit review configuration", () => {
    expect(publicShareUrl).toBe("https://www.gatehousehomecleaning.com/?utm_source=referral&utm_medium=share");
    for (const value of [undefined, "https://g.page.evil.example/r/abc/review", "http://g.page/r/abc/review",
      "https://g.page/r/abc/review?bt=private", "https://search.google.com/local/writereview?placeid=abc&bt=private"]) {
      expect(googleReviewUrl(value)).toBeNull();
    }
    for (const value of ["https://g.page/r/abc/review", "https://search.google.com/local/writereview?placeid=abc"]) {
      expect(googleReviewUrl(value)).toBe(value);
    }
  });
});
