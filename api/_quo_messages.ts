import { parseArrivalWindow } from "../src/lib/arrivalWindow.js";
import { PRODUCTION_SITE_ORIGIN } from "./_origin.js";
import { atlantaArrivalMs, visitDateStartNYMs } from "./_visit_date.js";

/** Only the DB-verified customer-facing fields may enter an outbound SMS. */
export type QuoMessagePayload = {
  kind: string;
  test?: boolean;
  date?: string | null;
  window?: string | null;
  name?: string | null;
  report_at?: string | null;
  deadline?: string | null;
  link_token?: string | null;
};

export const validQuoLinkToken = (token: unknown): token is string =>
  typeof token === "string" && /^[0-9a-f]{32}$/.test(token);

// Pilot SMS must redeem in the isolated pilot database. Never send its token to the
// production domain, a generated Vercel hostname, or a request-supplied host.
export function quoPilotOrigin(): string | null {
  const origin = process.env.QUO_PILOT_SITE_ORIGIN ?? "";
  return origin !== PRODUCTION_SITE_ORIGIN && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.gatehousehomecleaning\.com$/.test(origin)
    ? origin : null;
}

export function quoVisitLink(payload: Pick<QuoMessagePayload, "link_token" | "test">): string | null {
  // The fragment is not transmitted in HTTP requests, access logs or referrers.
  if (!validQuoLinkToken(payload.link_token)) return null;
  const origin = payload.test ? quoPilotOrigin() : PRODUCTION_SITE_ORIGIN;
  if (!origin) return null;
  const compactToken = Buffer.from(payload.link_token, "hex").toString("base64url");
  return `${origin}/v#${compactToken}`;
}

const timezone = "America/New_York";
const appointmentDate = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", month: "short", day: "numeric" });
const localDay = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
const deadlineDate = new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric" });
const deadlineTime = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true });

function clock(value: string): string {
  const [h, m] = value.split(":").map(Number);
  return (h % 12 || 12) + (m ? ":" + String(m).padStart(2, "0") : "") + (h < 12 ? " AM" : " PM");
}

function appointment(p: QuoMessagePayload, now: number): { date: string; window: string; name: string } | null {
  const name = (p.name ?? "").trim().split(/\s+/)[0].normalize("NFC").replace(/’/g, "'");
  const range = parseArrivalWindow(p.window);
  if (!range || !p.date || !/^[\p{L}][\p{L}\p{M}'-]{0,59}$/u.test(name)) return null;
  const [h, m] = range.start.split(":").map(Number);
  const start = atlantaArrivalMs(p.date, h * 60 + m);
  if (!(start > now)) return null;
  const endLabel = clock(range.end);
  const startLabel = clock(range.start);
  const samePeriod = startLabel.slice(-2) === endLabel.slice(-2);
  return { name, date: appointmentDate.format(start), window: `${samePeriod ? startLabel.slice(0, -3) : startLabel}-${endLabel}` };
}

/** Called against the current dispatch payload. A stale/unusable payload cannot produce a message. */
export function formatQuoMessage(p: QuoMessagePayload, link: string | null, now = Date.now()): string | null {
  if (!link || link !== quoVisitLink(p) || !Number.isFinite(now)) return null;
  let body: string;
  if (p.kind === "confirmed" || p.kind === "changed" || p.kind === "reminder") {
    const when = appointment(p, now);
    if (!when) return null;
    if (p.kind === "reminder") {
      // Across DST, subtracting 24 h can land on the same or a different local date.
      // Say "tomorrow" only on the actual preceding calendar day in Atlanta.
      const midnight = visitDateStartNYMs(p.date);
      if (localDay.format(midnight - 1) !== localDay.format(now)) return null;
      body = `Tomorrow: ${when.name}, ${when.window}. Please allow entry. ${link}`;
    } else if (p.test && p.kind === "confirmed") {
      body = `ONE-TIME TEST. No visit is booked. No reply needed. Sample: ${when.name}, ${when.date}, ${when.window}. ${link}`;
    } else {
      body = `${p.kind === "confirmed" ? "Confirmed" : "Visit update"}: ${when.name} arrives ${when.date}, ${when.window}. ${link}`;
    }
  } else if (p.kind === "report") {
    const sent = Date.parse(p.report_at ?? "");
    if (!Number.isFinite(sent) || sent > now) return null;
    body = `Your cleaning report is ready. Approve or report an issue: ${link}`;
    if (p.deadline != null) {
      const deadline = Date.parse(p.deadline);
      if (!Number.isFinite(deadline) || deadline < sent + 24 * 3600000 || deadline <= now) return null;
      body += ` Without a response, your card will be charged after ${deadlineDate.format(deadline)} at ${deadlineTime.format(deadline)} ET.`;
    }
  } else if (p.kind === "cancelled") {
    body = `Your cleaning visit was canceled. Details: ${link}`;
  } else if (p.kind === "payment_issue") {
    body = `Payment needs attention. Review your options: ${link}`;
  } else return null;
  return `Gatehouse Home Cleaning: ${body} Reply STOP to opt out.`;
}

// GSM 03.38 basic characters use one septet. Extended characters use the escape + one septet.
const gsmBasic = new Set(Array.from("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"));
const gsmExtended = new Set(Array.from("\f^{}\\[~]|€"));

export function smsSegments(text: string): { encoding: "GSM-7" | "UCS-2"; units: number; segments: number } {
  const chars = Array.from(text);
  const gsm = chars.every(c => gsmBasic.has(c) || gsmExtended.has(c));
  const widths = chars.map(c => gsm ? (gsmExtended.has(c) ? 2 : 1) : c.length);
  const units = widths.reduce((sum, n) => sum + n, 0);
  const encoding = gsm ? "GSM-7" : "UCS-2";
  if (units <= (gsm ? 160 : 70)) return { encoding, units, segments: units ? 1 : 0 };
  const capacity = gsm ? 153 : 67;
  let segments = 1, used = 0;
  for (const width of widths) {
    if (used + width > capacity) { segments++; used = 0; }
    used += width;
  }
  return { encoding, units, segments };
}
