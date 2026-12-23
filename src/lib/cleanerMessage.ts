import { CLEANER_CALL, CLEANER_NO_ENTRY, CLEANER_WAIT } from "../config/entry";
import { fmtDateUS } from "./formatDate";

type Job = {
  visit_date: string | null; window: string | null; address: string | null;
};

function jobTime(visit: Job): string {
  const window = ({ morning: "7–11 AM ET", midday: "11 AM–2 PM ET", afternoon: "2–5 PM ET", flexible: "arrival window to be agreed with Gatehouse" } as Record<string, string>)[visit.window ?? ""]
    ?? (visit.window ? `${visit.window} (Atlanta time)` : "arrival window to be confirmed");
  return `${fmtDateUS(visit.visit_date)} · ${window}`;
}

// Open a local draft only. Never infer the cleaner’s address from the client.
export function cleanerEmailDraft(visit: Job, url: string): string {
  const subject = "Gatehouse cleaning · " + fmtDateUS(visit.visit_date);
  const body = [
    jobTime(visit),
    CLEANER_CALL,
    "Confirm entry with the client before leaving. Unconfirmed? Stay home. Call Gatehouse.",
    "Job:", url, "",
    "After cleaning, tap “Finish & send report”.",
    "Keep this link private.",
  ].join("\r\n");
  return `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export function cleanerJobMessage(visit: Job, url: string): string {
  return `Hi! Here are the details for your assigned Gatehouse visit:\n${jobTime(visit)}\nAddress: ${visit.address || "Check your job page"}\n\nOpen your job page before leaving — no app needed:\n${url}\n\nOpen Visit guide for the full instructions. Check entry and pet notes. ${CLEANER_CALL} ${CLEANER_NO_ENTRY} Once inside, tap Start cleaning if shown and wait for the checklist to open. Choose a result for each room. Add one after photo per cleaned room where photos are allowed. Use Contact Gatehouse for damage you caused or a room skipped without client agreement.\n\nWhen all photos are uploaded and changes are saved, tap "Finish & send report".\n\nIf you can’t get in, call or text the client first. If you still can’t enter, call or text Gatehouse at (770) 525-8599. Pause the visit and don’t submit a report. ${CLEANER_WAIT}\n\nKeep this job link private.`;
}
