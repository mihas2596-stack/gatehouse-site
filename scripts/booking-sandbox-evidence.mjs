import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const env = process.env;
const db = "https://prsrymygmmpqwvzdmeuz.supabase.co";
assert.equal(env.VERCEL_ENV, "preview", "Preview only");
assert.equal(env.VERCEL_GIT_COMMIT_REF, "qa/booking-block-one-receipt", "Isolated QA branch only");
assert.ok(env.SUPABASE_URL === db && env.SUPABASE_SERVICE_ROLE_KEY, "Dedicated gatehouse-test database required");
assert.ok(env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "Stripe test mode required");
assert.ok(["", "off", "disabled"].includes(env.SMS_MODE || ""), "SMS disabled required");
async function get(label, url, headers) {
  const response = await fetch(url, {headers});
  assert.ok(response.ok, label + " HTTP " + response.status);
  return response.json();
}
const stripe = { Authorization: "Bearer " + env.STRIPE_SECRET_KEY };
const balance = await get("Stripe balance", "https://api.stripe.com/v1/balance", stripe);
assert.ok(balance.livemode === false, "Test balance required");
const hooks = await get("Stripe webhooks", "https://api.stripe.com/v1/webhook_endpoints?limit=100", stripe);
assert.ok(hooks.has_more === false && hooks.data.every(x => x.status === "disabled"), "Active test webhook found");
const destinations = await get("Stripe destinations", "https://api.stripe.com/v2/core/event_destinations?limit=100", {...stripe, "Stripe-Version": "2026-11-18.endive"});
assert.ok(destinations.next_page_url === null && destinations.data.every(x => x.status === "disabled"), "Active test event destination found");
const dbHeaders = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY };
const email = "blockone-dec08-checkout@example.test";
const rows = await get("Synthetic booking", db + "/rest/v1/gh_visits?select=id,status,amount_cents,stripe_customer_id,booking_id&client_email=eq." + encodeURIComponent(email), dbHeaders);
assert.ok(rows.length === 1 && rows[0].amount_cents === 21900, "Expected exactly one $219 booking");
const visit = rows[0];
const events = await get("Synthetic visit history", db + "/rest/v1/gh_events?select=event&visit_id=eq." + encodeURIComponent(visit.id), dbHeaders);
const customers = await get("Synthetic customer", "https://api.stripe.com/v1/customers?limit=3&email=" + encodeURIComponent(email), stripe);
assert.ok(customers.data.length === 1 && !customers.has_more && customers.data[0].livemode === false, "Expected one test customer");
const customer = customers.data[0];
assert.ok(customer.id === visit.stripe_customer_id || customer.metadata?.gh_booking_id === visit.booking_id, "Booking must own its Stripe customer");
const query = "?limit=10&customer=" + encodeURIComponent(customer.id);
const methods = await get("Saved test cards", "https://api.stripe.com/v1/payment_methods" + query + "&type=card", stripe);
const charges = await get("Synthetic charges", "https://api.stripe.com/v1/charges" + query, stripe);
const sessions = await get("Synthetic checkout", "https://api.stripe.com/v1/checkout/sessions" + query, stripe);
const evidence = {
  bookingBuild: "7c0fc23", testDatabase: true, stripeLive: false, bookings: rows.length,
  priceCents: visit.amount_cents, savedCards: methods.data.length, charges: charges.data.length,
  completedSetupSessions: sessions.data.filter(s => s.mode === "setup" && s.status === "complete" && s.livemode === false).length,
  confirmedVisits: events.filter(e => e.event === "visit_confirmed").length,
  savedCardEvents: events.filter(e => e.event === "card_confirmed").length,
};
assert.ok(!methods.has_more && !charges.has_more && !sessions.has_more, "Incomplete evidence");
console.log("Synthetic booking evidence", JSON.stringify(evidence));
assert.equal(evidence.savedCards, 1, "Exactly one saved card");
assert.equal(evidence.charges, 0, "No charges at booking");
assert.equal(evidence.completedSetupSessions, 1, "Exactly one completed hosted setup");
assert.equal(evidence.confirmedVisits, 0, "Requested date remains unconfirmed");
assert.equal(evidence.savedCardEvents, 1, "Backend verified the card exactly once");
await writeFile("dist/booking-sandbox-evidence.json", JSON.stringify(evidence));
