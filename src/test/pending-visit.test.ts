import { describe, expect, it } from "vitest";
import { pendingVisitDeadline, pendingVisitUpdate, PENDING_VISIT_EMAIL } from "@/lib/pending-visit";

describe("pending cleaning requests", () => {
  it.each([
    ["Friday to Saturday", "2026-12-05", "2026-12-04T20:00:00Z", "2026-12-04T20:00:00Z"],
    ["next weekday morning", "2026-12-08", "2026-12-07T20:00:00Z", "2026-12-07T20:00:00Z"],
    ["late card save", "2026-12-10", "2026-12-04T20:00:00Z", "2026-12-07T23:45:00Z"],
    ["exact limit", "2026-12-10", "2026-12-04T20:00:00Z", "2026-12-07T23:00:00Z"],
  ])("omits an unusable deadline: %s", (_case, service, created, now) => {
    const deadline = pendingVisitDeadline(service, created, new Date(now));
    expect(deadline).toBeUndefined();
    expect(pendingVisitUpdate(deadline)).toBe(PENDING_VISIT_EMAIL);
  });

  it("keeps the original future Atlanta target before a later arrival day", () => {
    const deadline = pendingVisitDeadline("2026-12-10", "2026-12-04T20:00:00Z", new Date("2026-12-07T22:59:00Z"));
    expect(deadline).toBe("Monday, December 7 at 6:00 PM ET");
    expect(pendingVisitUpdate(deadline)).toContain("email you an update");
  });

  it("tracks Atlanta daylight saving without shifting the original deadline", () => {
    expect(pendingVisitDeadline("2026-03-12", "2026-03-06T20:00:00Z", new Date("2026-03-09T21:59:00Z"))).toBe("Monday, March 9 at 6:00 PM ET");
    expect(pendingVisitDeadline("2026-03-12", "2026-03-06T20:00:00Z", new Date("2026-03-09T22:00:00Z"))).toBeUndefined();
  });
});
