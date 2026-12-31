// Don't promise updates after the requested window or renew an expired promise.
export const PENDING_VISIT_EMAIL = "We’ll email you if we can confirm your requested date.";
const ATLANTA = "America/New_York";

function atlantaClock(value: Date) {
  const chunks = new Intl.DateTimeFormat("en-US", {
    timeZone: ATLANTA, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(value);
  const part = (type: string) => chunks.find(p => p.type === type)?.value ?? "";
  return { date: [part("year"), part("month"), part("day")].join("-"), hour: Number(part("hour")) };
}

export function pendingVisitDeadline(requestedDate: string | null | undefined, createdAt: string | Date | null | undefined, now = new Date()): string | undefined {
  if (!requestedDate || !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || !createdAt) return;
  const placed = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (!Number.isFinite(placed.getTime()) || !Number.isFinite(now.getTime()) || placed > now) return;
  const current = atlantaClock(now);
  const [year, month, day] = atlantaClock(placed).date.split("-").map(Number);
  for (let offset = 1; offset <= 7; offset++) {
    const candidate = new Date(Date.UTC(year, month - 1, day + offset, 12));
    if ([0, 6].includes(candidate.getUTCDay())) continue;
    const candidateDate = candidate.toISOString().slice(0, 10);
    // All offered arrival windows start before 6 PM, including the earliest
    // possible window on a request with no preference. Same day is too late.
    if (candidateDate >= requestedDate || candidateDate < current.date || (candidateDate === current.date && current.hour >= 18)) return;
    const label = new Intl.DateTimeFormat("en-US", {
      timeZone: ATLANTA, weekday: "long", month: "long", day: "numeric",
    }).format(candidate);
    return label + " at 6:00 PM ET";
  }
}

export const pendingVisitUpdate = (deadline?: string) =>
  deadline ? "We’ll email you an update after we check availability. Your requested date is still pending." : PENDING_VISIT_EMAIL;
