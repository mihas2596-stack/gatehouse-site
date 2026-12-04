import { dbConfigured, dbSelectStrict } from "./_db.js";
import { bookingFrequency, type BookingFrequency } from "../src/lib/bookingFrequency.js";

type CreatedEvent = { event: string; detail?: Record<string, unknown> | null };
type LegacyPlan = { frequency?: unknown; service?: unknown; recurring?: unknown };

// Presentation only: never infer a plan from its dollar amount or the
// shared Stripe customer. Old visit_created records contain recurring_total
// even for one-time requests, so that field is not evidence of frequency.
export async function loadBookingFrequency(bookingId: string, options: {
  events?: readonly CreatedEvent[]; payload?: LegacyPlan;
} = {}): Promise<BookingFrequency | null> {
  let created = options.events?.find(event => event.event === "visit_created");
  if (!created && dbConfigured()) {
    const result = await dbSelectStrict<CreatedEvent>("gh_events",
      `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.visit_created&order=created_at.desc&limit=1`);
    if (result.ok) created = result.rows.find(event => event.event === "visit_created");
  }
  const recorded = bookingFrequency(created?.detail?.frequency);
  if (recorded) return recorded;
  const signed = bookingFrequency(options.payload?.frequency);
  if (signed) return signed;
  const service = String(options.payload?.service || "").toLowerCase();
  // Original signed Standard links included recurring only for a recurring
  // request. A later minimal email link omits it, which proves nothing.
  if (/^standard(?: cleaning)?$/.test(service) && Number(options.payload?.recurring) > 0) return "every2weeks";
  return null;
}
