export const CANCELLATION_POLICY_SUMMARY =
  "You can cancel for free any time before cleaning starts, even within 48 hours of your visit.";

/** The booking row retains its policy even if the request journal write needs a retry. */
export function freeCancellation(checklist: unknown, events: readonly {
  event: string; visit_id?: string | null; detail?: Record<string, unknown> | null;
}[], visitId?: string): boolean {
  if (checklist && typeof checklist === "object" && "free_cancellation" in checklist && checklist.free_cancellation === true) return true;
  return events.some(e => e.event === "visit_created" && (!visitId || e.visit_id === undefined || e.visit_id === visitId)
    && e.detail?.["terms_version"] === "2026-12-18");
}
