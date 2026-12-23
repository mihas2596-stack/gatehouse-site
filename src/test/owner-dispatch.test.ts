import { describe, expect, it } from "vitest";
import { activeDispatch, attentionItems, cleanerOverlap, nextActionFor, ownerAlert, type AttentionVisit, type CleanerDispatch } from "../lib/ownerActions";

const response: CleanerDispatch = { answer: "accepted", access: null, version: "fixture", late: false, today: true };
const job = (fields: Partial<CleanerDispatch> = {}) => ({
  id: "first", status: "confirmed", cleaner_id: "a", cleaner_name: "Casey",
  window: "9 AM–11 AM", visit_confirmed: true, entry_agreed: true, report_status: "none",
  dispatch: { ...response, ...fields },
});
const declined = job({ answer: "declined" });

describe("owner handoff", () => {
  it.each([
    [declined, "Find a replacement", "cleaner"],
    [job({ access: "unreachable", late: true }), "Check entry", "summary"],
    [job({ access: "cancel_requested", late: true }), "Review cancellation", "summary"],
    [job({ late: true }), "Check arrival time", "summary"],
  ] as const)("keeps the queue, card and actions aligned for %s", (visit, label, focus) => {
    const alert = ownerAlert({ ...visit, sms_notices: [{}] });
    expect(alert).toMatchObject({ order: 1, label, focus });
    expect(nextActionFor(visit, false)).toBe(alert?.next);
    expect(attentionItems(visit)).toContainEqual({ label, focus });
    expect(ownerAlert({ ...visit, issue_open: true })?.label).toBe("Review customer issue");
  });

  it("keeps unanswered offers distinct from opening the link", () => {
    const pending: AttentionVisit = { ...job({ answer: null }), cleaner_link_opened_at: "2026-12-20T12:30:00Z" };
    expect(activeDispatch(pending)?.answer).toBeNull();
    expect(ownerAlert(pending)).toBeNull();
    expect(ownerAlert({ ...pending, dispatch: undefined })).toBeNull();
    expect(ownerAlert(job({ access: "confirmed" }))).toBeNull();
  });

  it("removes stale dispatch instructions after start, publication or closure", () => {
    for (const change of [{ checklist: { started_at: "2026-12-20T15:00:00Z" } }, { report_status: "submitted" },
      { report_status: "sent" }, { report_status: "returned" }, { status: "cancelled" }, { status: "paid" }, { status: "refunded" }]) {
      const v = { ...declined, ...change };
      expect(activeDispatch(v)).toBeNull();
      expect(ownerAlert(v)?.label).not.toBe("Find a replacement");
    }
  });

  it("warns about known overlaps without blocking a different date, cleaner or adjacent window", () => {
    const current = { ...job(), visit_date: "2026-12-21" };
    const other = { ...current, id: "other", cleaner_id: "b", window: "morning" };
    expect(cleanerOverlap([current, other], current, "b")).toBe(true);
    expect(cleanerOverlap([current, other], current, "a")).toBe(false);
    expect(cleanerOverlap([other], current, "b", "2026-12-22")).toBe(false);
    expect(cleanerOverlap([other], current, "b", current.visit_date, "midday")).toBe(false);
    expect(cleanerOverlap([other], current, "b", current.visit_date, "10:59–14:00")).toBe(true);
    expect(cleanerOverlap([{ ...other, visit_confirmed: false, status: "requested" }], current, "b")).toBe(true);
    for (const change of [{ is_test: true }, { dispatch: declined.dispatch }, { status: "cancelled" }, { status: "paid" },
      { window: "flexible" }, { dispatch: undefined, status: "requested", visit_confirmed: false }]) {
      expect(cleanerOverlap([{ ...other, ...change }], current, "b")).toBe(false);
    }
  });
});
