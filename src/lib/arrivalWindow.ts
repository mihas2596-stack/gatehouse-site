export type WindowTimes = { start: string; end: string };

const presets: Record<string, WindowTimes> = {
  morning: { start: "07:00", end: "11:00" },
  midday: { start: "11:00", end: "14:00" },
  afternoon: { start: "14:00", end: "17:00" },
};

function clock(hour: string, minute = "00", period?: string): string | null {
  const h = Number(hour);
  if (Number(minute) > 59 || h > 23 || (period && (h < 1 || h > 12))) return null;
  const hour24 = period ? h % 12 + (period === "pm" ? 12 : 0) : h;
  return String(hour24).padStart(2, "0") + ":" + minute;
}

// Read both stored preset keys and same-day clock ranges from older visits.
export function parseArrivalWindow(value?: string | null): WindowTimes | null {
  const text = (value ?? "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(presets, text)) return presets[text];
  const range = /^(?:morning|midday|afternoon)\s*\(([^()]+)\)$/.exec(text)?.[1] ?? text;
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:[-–—]|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?(?:et|edt|est|atlanta time|eastern time)\)?)?$/.exec(range);
  if (!match) return null;
  const [, h1, m1, p1, h2, m2, p2] = match;
  // Without AM/PM accept an explicit 24-hour range, not an ambiguous "2–5".
  if (!p1 && !p2 && !(m1 && m2)) return null;
  const end = clock(h2, m2, p2 ?? p1);
  let start = clock(h1, m1, p1 ?? p2);
  if (!p1 && p2 === "pm" && start && end && start > end) start = clock(h1, m1, "am");
  return start && end && start < end ? { start, end } : null;
}

function timeLabel(value: string): string {
  const [hour, minute] = value.split(":").map(Number);
  const minutes = minute ? ":" + String(minute).padStart(2, "0") : "";
  return (hour % 12 || 12) + minutes + (hour < 12 ? " AM" : " PM");
}

export function confirmedWindowValue({ start, end }: WindowTimes): string {
  if (!start || !end || start >= end) return "";
  for (const [name, preset] of Object.entries(presets)) {
    if (start === preset.start && end === preset.end) return name;
  }
  return timeLabel(start) + "–" + timeLabel(end);
}

export function arrivalWindowDetail(window: string) {
  const times = parseArrivalWindow(window);
  return times ? { window, arrival_start: times.start, arrival_end: times.end } : { window };
}
