import { afterEach, describe, expect, it, vi } from "vitest";
import { attentionItems, needsArrivalCheck, nextActionFor, ownerAlert, type AttentionVisit } from "../lib/ownerActions";

const visit: AttentionVisit = {
  status: "confirmed", visit_confirmed: true, cleaner_name: "Sam", entry_agreed: true,
  visit_date: "2026-12-20", window: "9 AM–11 AM", report_status: "none",
  cleaner_link_opened_at: "2026-12-19T16:00:00Z", checklist: { free_cancellation: true },
};
const end = Date.parse("2026-12-20T16:00:00Z");

describe("owner arrival check", () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["2026-12-20", "morning", "2026-12-20T16:00:00Z"],
    ["2026-07-15", "9:15 AM–11:45 AM", "2026-07-15T15:45:00Z"],
    ["2026-03-08", "midday", "2026-03-08T18:00:00Z"],
    ["2026-11-01", "14:00–17:00", "2026-11-01T22:00:00Z"],
  ])("uses the confirmed Atlanta window on %s", (visit_date, window, at) => {
    const v = { ...visit, visit_date, window };
    expect(needsArrivalCheck(v, Date.parse(at) - 1)).toBe(false);
    expect(needsArrivalCheck(v, Date.parse(at))).toBe(true);
  });

  it("flags the open link without alleging a no-show, then clears on start", () => {
    vi.useFakeTimers();
    vi.setSystemTime(end);
    expect(ownerAlert(visit)).toMatchObject({ label: "Check arrival", focus: "summary" });
    expect(nextActionFor(visit, false)).toBe("Contact the cleaner to confirm arrival");
    expect(attentionItems(visit).map(item => item.label)).toContain("Check arrival");
    expect(ownerAlert({ ...visit, issue_open: true })?.label).toBe("Review customer issue");
    const started = { ...visit, checklist: { ...visit.checklist, started_at: new Date(end).toISOString() }, report_status: "draft" };
    expect(ownerAlert(started)).toBeNull();
    expect(attentionItems(started)).toEqual([]);
    expect(needsArrivalCheck(visit, Date.parse("2026-12-21T04:59:59Z"))).toBe(true);
    vi.setSystemTime(new Date("2026-12-21T05:00:00Z"));
    expect(needsArrivalCheck(visit)).toBe(false);
    expect(nextActionFor(visit, false)).toBe("Review the past visit date");
  });

  it("uses neutral language for legacy visits and respects their draft", () => {
    vi.useFakeTimers();
    vi.setSystemTime(end);
    const legacy = { ...visit, checklist: undefined };
    expect(ownerAlert(legacy)?.reason).toContain("no start check-in");
    expect(needsArrivalCheck({ ...legacy, report_status: "draft" })).toBe(false);
  });

  it("ignores changes of schedule, unconfirmed or closed visits and ambiguous times", () => {
    for (const change of [
      { window: "afternoon" }, { visit_date: "2026-12-21" }, { visit_confirmed: false },
      { window: "flexible" }, { window: "2–5" }, { window: null }, { cleaner_name: null },
      ...["cancelled", "paid", "refunded", "requested"].map(status => ({ status })),
      ...["sent", "submitted", "returned"].map(report_status => ({ report_status })),
    ]) expect(needsArrivalCheck({ ...visit, ...change }, end)).toBe(false);
  });
});
