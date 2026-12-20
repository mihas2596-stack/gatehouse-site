import { parseArrivalWindow } from "../src/lib/arrivalWindow.js";
import { todayInNewYork } from "./_visit_date.js";

type Reply = {
  answer: "accepted" | "declined" | null;
  access: "confirmed" | "unreachable" | "cancel_requested" | null;
  late: boolean;
};

export const dispatchChoices = ["accept", "decline", "late", "entry_confirmed", "unreachable", "cancel_requested"];
export function dispatchWindow(window: string | null | undefined) {
  const range = parseArrivalWindow(window);
  if (!range) return null;
  const minutes = (value: string) => {
    const [h, m] = value.split(":").map(Number);
    return h * 60 + m;
  };
  return { start: minutes(range.start), end: minutes(range.end) };
}

// Both cabinets read the same response. Older rows with no assignment or
// without this migration keep their existing workflow.
export function jobDispatch(v: Record<string, unknown>, now = Date.now()) {
  if (!("job_response" in v) || !v.cleaner_id || typeof v.updated_at !== "string" ||
      !["requested", "scheduled", "confirmed"].includes(String(v.status)) ||
      v.report_status !== "none" || v.report_sent_at || v.issue_open || v.reclean_status === "scheduled" ||
      (v.checklist as { started_at?: string } | null)?.started_at ||
      typeof v.visit_date !== "string" || typeof v.window !== "string" || !dispatchWindow(v.window)) return null;
  const saved = v.job_response as Reply | null;
  const today = todayInNewYork(now);
  if (v.visit_date < today && !saved) return null;
  return {
    version: v.updated_at,
    answer: saved?.answer ?? null, access: saved?.access ?? null, late: saved?.late === true,
    today: v.visit_date === today,
  };
}
