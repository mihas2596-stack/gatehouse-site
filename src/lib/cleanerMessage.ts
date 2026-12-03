import { fmtDateUS } from "./formatDate";

export function cleanerJobMessage(visit: {
  visit_date: string | null; window: string | null; address: string | null;
}, url: string): string {
  const window = ({ morning: "7–11 AM ET", midday: "11 AM–2 PM ET", afternoon: "2–5 PM ET", flexible: "arrival window to be agreed with Gatehouse" } as Record<string, string>)[visit.window ?? ""]
    ?? (visit.window ? `${visit.window} (Atlanta time)` : "arrival window to be confirmed");
  return `Hi! Here are the details for your assigned Gatehouse visit:\n${fmtDateUS(visit.visit_date)} · ${window}\nAddress: ${visit.address || "Check your job page"}\n\nOpen your job page before leaving — no app needed:\n${url}\n\nOpen Visit guide for the full instructions. Check entry and pet notes before you leave. Choose a result for each room. Add one after photo per cleaned room where photos are allowed. Use Contact Gatehouse for damage you caused or a room skipped without client agreement.\n\nWhen all photos are uploaded and changes are saved, tap "Finish & send report".\n\nIf you can’t get in, call or text the client first. If you still can’t enter, call or text Gatehouse at (770) 525-8599.\n\nKeep this job link private.`;
}
