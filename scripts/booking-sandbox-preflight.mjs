import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const env = process.env;
const db = "https://prsrymygmmpqwvzdmeuz.supabase.co";
assert.equal(env.VERCEL_ENV, "preview", "Preview only");
assert.equal(env.VERCEL_GIT_COMMIT_REF, "qa/booking-block-one-sandbox", "Isolated QA branch only");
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
const rows = await get("Test DB", db + "/rest/v1/gh_visits?select=id&limit=0", {
  apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY
});
assert.ok(Array.isArray(rows), "Test database unreachable");
await writeFile("dist/booking-sandbox-check.json", JSON.stringify({ bookingBuild: "7c0fc23", stripeLive: false, testDatabase: true, webhooks: 0, email: "local sink", sms: false }));
