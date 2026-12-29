import { dbSelectStrict, logEventStrict } from "./_db.js";
import { emailArrivalWindow, emailDate, emailDocument } from "./_email_copy.js";
import { gatehouseSiteOrigin } from "./_origin.js";

// Single source of truth for the owner's notification mailbox (N22).
// Every server email addressed to the owner goes through
// ownerNotificationEmail() instead of a literal repeated in six files.
// Override with OWNER_NOTIFICATION_EMAIL; without it the mailbox below
// (the owner's address since launch) is used, so nothing breaks when
// the variable is not set in Vercel.
const FALLBACK_OWNER_EMAIL = "nikolajmihasenok@gmail.com";

export function ownerNotificationEmail(): string {
  const env = (process.env.OWNER_NOTIFICATION_EMAIL ?? "").trim();
  return env || FALLBACK_OWNER_EMAIL;
}

// This is a locator only. The detail API authenticates every read.
export function ownerPanelUrl(visitId?: string | null): string {
  const url = new URL("/owner", gatehouseSiteOrigin());
  if (visitId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(visitId)) {
    url.searchParams.set("visit", visitId);
  }
  return url.toString();
}

// Concise owner-request notice (used by the owner-panel resend action,
// and mirroring the creation email in api/send-contact-email.ts): the
// same facts — date, service, address, amount — rebuilt from the stored
// visit row, with an "Open request" action that opens the owner panel
// (a plain link, no login token — C20).
export type OwnerRequestNotice = {
  visitId?: string | null;
  name: string;
  email?: string | null;
  phone?: string | null;
  service?: string | null;
  date?: string | null;
  window?: string | null;
  address?: string | null;
  amountCents?: number | null;
  bookingId?: string | null;
  isTest?: boolean | null;
  reducedPrice?: boolean;
  scopeReview?: boolean;
  scopeReasons?: string | null;
  needsCustomQuote?: boolean;
  extraZones?: string | null;
  attribution?: Record<string, string>;

};

export function isOwnerPilot(): boolean {
  return process.env.VERCEL_ENV === "preview" && process.env.QUO_SMS_MODE === "pilot";
}

export function ownerRequestEmailBody(n: OwnerRequestNotice): { subject: string; html: string; text: string } {
  // Pilot bookings use normal prices but live in a separate dashboard.
  const pilot = isOwnerPilot();
  const heading = pilot ? "Test booking — test dashboard only" : n.isTest ? "TEST BOOKING — cleaning request" : "New cleaning request";
  const next = pilot ? "This rehearsal is only in the test dashboard. No action is needed. Do not dispatch cleaners."
    : n.needsCustomQuote
    ? "Review the scope and send a custom price before confirming."
    : n.scopeReview ? "Review the scope before confirming."
    : "Check the request. A card may not be ready yet.";
  const details = [
    n.name && `Client: ${n.name}`,
    n.email && `Email: ${n.email}`,
    n.phone && `Phone: ${n.phone}`,
    n.service && `Service: ${n.service}`,
    n.date && `Requested date: ${emailDate(n.date)}`,
    n.window && `Arrival preference: ${emailArrivalWindow(n.window)}`,
    n.address && `Address: ${n.address}`,
    n.amountCents != null && `Server-verified estimate: $${(n.amountCents / 100).toFixed(2)}`,
    n.reducedPrice && !n.isTest && "Public test pricing applies; this is a regular request.",
    n.scopeReview && n.scopeReasons && `Scope: ${n.scopeReasons}`,
    n.extraZones && `Extra areas: ${n.extraZones}`,
    ...Object.entries(n.attribution ?? {}).map(([key, value]) => `${key}: ${value}`),
  ].filter(Boolean).join("\n");
  const url = ownerPanelUrl(n.visitId);
  const text = `${heading}\n\n${next}\n\n${details}\n\nOpen request: ${url}\n\nGatehouse Home Cleaning\n`;
  const html = emailDocument({
    firstName: "Gatehouse", heading, paragraphs: [next, details],
    action: { url, label: "Open request" }, linkNote: false, supportNote: false,
  });
  const subject = `${pilot ? "[TEST] " : ""}New quote request${n.isTest && !pilot ? " [TEST]" : ""} — ${n.name || n.bookingId || "review"}${n.date ? `, ${emailDate(n.date)}` : ""}`;
  return { subject, html, text };
}

type ReadyVisit = {
  id: string; booking_id: string; status: string | null;
  client_name?: string | null; service: string | null; visit_date: string | null;
  window?: string | null; amount_cents: number | null; is_test?: boolean | null;
};

export async function notifyOwnerCardReady(visit: ReadyVisit | null): Promise<void> {
  if (!visit || visit.status !== "requested") return;
  const previous = await dbSelectStrict<{ id: string }>("gh_events",
    `visit_id=eq.${encodeURIComponent(visit.id)}&event=eq.owner_card_ready_email&select=id&limit=1`);
  if (!previous.ok) throw new Error("owner_card_ready_lookup_failed");
  if (previous.rows.length) return;
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("owner_card_ready_email_unconfigured");
  // An unresolved or unreadable scope review must not become a scheduling instruction.
  const scope = await dbSelectStrict<{ id: string }>("gh_events",
    `visit_id=eq.${encodeURIComponent(visit.id)}&event=eq.scope_review&select=id&limit=1`);
  const customQuote = visit.amount_cents == null || visit.amount_cents <= 0;
  const needsReview = customQuote || !scope.ok || scope.rows.length > 0;
  const heading = customQuote ? "Card ready — prepare custom price"
    : needsReview ? "Card ready — review request" : "Card ready — schedule visit";
  const details = [
    visit.client_name && `Client: ${visit.client_name}`,
    visit.service && `Service: ${visit.service}`,
    visit.visit_date && `Requested date: ${emailDate(visit.visit_date)}`,
    visit.window && `Arrival preference: ${emailArrivalWindow(visit.window)}`,
    visit.amount_cents != null && `Visit price: $${(visit.amount_cents / 100).toFixed(2)}`,
  ].filter(Boolean).join("\n");
  const nextStep = customQuote ? "Review the scope and send the custom price before confirming."
    : needsReview ? "Review the scope before confirming."
    : "Assign a cleaner and confirm the arrival window.";
  const url = ownerPanelUrl(visit.id);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `owner-card-ready/${visit.id}` },
    body: JSON.stringify({
      from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>",
      to: [ownerNotificationEmail()],
      subject: `${visit.is_test ? "[Test] " : ""}${heading}`,
      text: `${heading}\n\n${details}\n\n${nextStep}\n\nOpen request: ${url}`,
      html: emailDocument({ firstName: "Gatehouse", heading, paragraphs: [nextStep, details], action: { url, label: "Open request" }, linkNote: false, supportNote: false }),
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`owner_card_ready_email_failed_${response.status}`);
  const receipt = await response.json().catch(() => ({})) as { id?: string };
  if (!await logEventStrict(visit.id, visit.booking_id, "system", "owner_card_ready_email", { email_id: receipt.id ?? null })) {
    throw new Error("owner_card_ready_email_log_failed");
  }
}
