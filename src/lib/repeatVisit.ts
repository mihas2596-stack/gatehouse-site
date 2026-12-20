import { type CalcServiceKey, type FrequencyKey, BEDROOM_CHOICES, FULL_BATH_CHOICES, HALF_BATH_CHOICES } from "@/config/calculator";
import { bookingFrequency } from "./bookingFrequency";

export type RepeatVisit = {
  service?: CalcServiceKey;
  frequency?: FrequencyKey;
  bedrooms?: number;
  fullBaths?: number;
  halfBaths?: number;
};

export type PaidVisitReport = {
  state: string;
  paid?: boolean;
  preview?: boolean;
  is_test?: boolean;
  booking?: { service?: string; frequency?: string | null };
  checklist?: { rooms: readonly { name: string }[] } | null;
};

// Only the service, frequency and canonical room counts travel to a fresh
// quote. Never copy report contents, tokens, prices, contact data or consent.
export function repeatPreferences(report: PaidVisitReport): RepeatVisit {
  const prefs: RepeatVisit = {};
  const service = report.booking?.service?.trim().toLowerCase().replace(/[‑–]/g, "-");
  if (service === "standard" || service === "standard cleaning") prefs.service = "standard";
  if (service === "deep" || service === "deep cleaning") prefs.service = "deep";
  if (service === "move-in / move-out" || service === "move-in / move-out cleaning" || service === "moveinout") prefs.service = "moveinout";
  const frequency = bookingFrequency(report.booking?.frequency);
  if (prefs.service && frequency) prefs.frequency = prefs.service === "standard" ? frequency : "onetime";

  // Match the full, unambiguous naming scheme used by buildWorkRooms.
  // Old "Bedrooms" labels, gaps and mixed numbering must not become counts.
  const names = report.checklist?.rooms.map(room => room.name) ?? [];
  function count(prefix: string, choices: readonly number[]) {
    const found = names.filter(name => typeof name === "string" && name.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!choices.includes(found.length)) return;
    const labels = new Set(found);
    if (found.length === 1) return labels.has(prefix) ? 1 : undefined;
    for (let n = 1; n <= found.length; n++) if (!labels.has(prefix + " " + n)) return;
    return found.length;
  }
  const bedrooms = count("Bedroom", BEDROOM_CHOICES);
  const fullBaths = count("Bathroom", FULL_BATH_CHOICES);
  const halfBaths = count("Half bathroom", HALF_BATH_CHOICES);
  if (bedrooms && fullBaths && halfBaths !== undefined) Object.assign(prefs, { bedrooms, fullBaths, halfBaths });
  return prefs;
}

export function paidVisitOptions(report: PaidVisitReport) {
  return report.is_test === false && !report.preview &&
    (report.state === "paid" || (report.state === "issue_open" && report.paid === true));
}

export const publicShareUrl = "https://www.gatehousehomecleaning.com/?utm_source=referral&utm_medium=share";

export function googleReviewUrl(configured?: string) {
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
    if (url.hostname === "g.page" && /^\/r\/[A-Za-z0-9_-]+\/review\/?$/.test(url.pathname) && !url.search) return url.href;
    if (url.hostname === "search.google.com" && url.pathname === "/local/writereview" &&
        /^\?placeid=[A-Za-z0-9_-]+$/.test(url.search)) return url.href;
  } catch { /* No review action without a valid, explicitly configured destination. */ }
  return null;
}
