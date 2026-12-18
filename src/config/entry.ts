// Entry-method vocabulary, shared by /quote, /visit, /owner and /cleaner.
// The quote-time choice is a PREFERENCE, not a secret: it lives in the
// visit row (gh_visits.entry_method/detail/notes) and may be shown to the
// owner and the assigned cleaner. Codes and key locations are NEVER part
// of it — those go only through the encrypted gh_visit_access channel
// after confirmation.
export const ENTRY_METHODS = ["home", "other_person", "arrange_before", "decide_later"] as const;
export type EntryMethodChoice = (typeof ENTRY_METHODS)[number];

export const ENTRY_METHOD_LABEL: Record<EntryMethodChoice, string> = {
  home: "I’ll be home.",
  other_person: "Someone will meet the cleaner.",
  arrange_before: "I’ll arrange access.",
  decide_later: "Decide later — email me.",
};

export const ENTRY_DETAILS = ["door_code", "lockbox", "other"] as const;
export type EntryDetailChoice = (typeof ENTRY_DETAILS)[number];

export const ENTRY_DETAIL_LABEL: Record<EntryDetailChoice, string> = {
  door_code: "Door code / smart lock",
  lockbox: "Lockbox",
  other: "Other arrangement",
};

// Quote method -> /visit secrets-form method (home/someone/arrange).
// decide_later has no secrets-form equivalent: nothing is pre-selected.
export function toVisitMethod(m: EntryMethodChoice | null | undefined): "home" | "someone" | "arrange" | null {
  if (m === "home") return "home";
  if (m === "other_person") return "someone";
  if (m === "arrange_before") return "arrange";
  return null;
}

// /visit secrets-form method -> quote method.
export function fromVisitMethod(m: string | null | undefined): EntryMethodChoice | null {
  if (m === "home") return "home";
  if (m === "someone") return "other_person";
  if (m === "arrange") return "arrange_before";
  return null;
}

// Meeting the cleaner needs no secret, so the choice alone settles access.
export function entryChoiceSettled(m: EntryMethodChoice | null | undefined): boolean {
  return m === "home" || m === "other_person";
}

// One-line summary for step 3, thank-you and owner surfaces.
export function entrySummaryLabel(
  method: EntryMethodChoice | null | undefined,
  detail: EntryDetailChoice | null | undefined,
): string {
  if (!method) return "To be arranged";
  if (method === "decide_later") return "We’ll help you arrange it";
  if (method === "arrange_before" && detail) return `${ENTRY_METHOD_LABEL[method]} (${ENTRY_DETAIL_LABEL[detail]})`;
  return ENTRY_METHOD_LABEL[method];
}

// The call happens before travel. The wait applies only at the home.
export const ENTRY_CALL_LEAD = "60–90 minutes";
export const ENTRY_WAIT = "15 minutes";
export const CLEANER_CALL = `Call the client ${ENTRY_CALL_LEAD} before you plan to leave for the home.`;
export const CLEANER_NO_ENTRY = "Confirm entry with the client before leaving. No answer? Contact Gatehouse. If entry is still unconfirmed at departure time, don’t travel or send a report. Tell Gatehouse to cancel the visit. If the client cancels on this call, stay home and tell Gatehouse right away. The client pays nothing.";
export const CLEANER_WAIT = `Wait ${ENTRY_WAIT} from your first call or text at the door. If the client still hasn’t responded, you may leave. Let Gatehouse know when you leave.`;
export const CLIENT_CALL = `Your cleaner will call ${ENTRY_CALL_LEAD} before they plan to leave for your home. Please confirm how they’ll get in. If entry isn’t confirmed by departure time, the cleaner won’t travel and Gatehouse will cancel the visit. If you cancel on that call, you pay nothing.`;
export const CLIENT_WAIT = `If your cleaner can’t get in, we’ll pause the visit and contact you. Your cleaner may leave if you don’t respond within ${ENTRY_WAIT} of their first call or text at the door.`;
export const ENTRY_REMINDER = "If you opted in to texts and your visit is confirmed at least 24 hours in advance, look for a reminder the day before.";
