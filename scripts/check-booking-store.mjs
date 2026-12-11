// Run inside the production build before Vercel promotes a new deployment.
// HEAD + limit=0 checks only relation/column availability. No customer records.
import { checkQuo } from "./check-quo-readiness.mjs";

const mode = process.env.QUO_SMS_MODE || "off";
const target = process.env.VERCEL_ENV;
const sending = mode === "pilot" || mode === "live";
const isIsolatedProject = process.env.SUPABASE_URL?.replace(/\/$/, "") === "https://prsrymygmmpqwvzdmeuz.supabase.co";
const testStripe = /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY || "");
// Allow verification of the approved number and isolated environment before DNS,
// the signing secret or a live handset is available. No POST or message is sent.
if (target === "preview" && !sending && process.env.QUO_PILOT_SITE_ORIGIN && process.env.QUO_API_KEY) {
  const report = await checkQuo({ ...process.env, QUO_SMS_MODE: "pilot" });
  console.log("Quo pilot preflight", { ...report.checks, isolatedDatabase: isIsolatedProject, testStripe });
}
if (mode === "live" && target !== "production") throw new Error("Live texts require the production deployment.");
if (mode === "pilot" && target === "production") throw new Error("Use an isolated preview for the SMS pilot.");
if (target === "production" || sending) {
  const { SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!origin || !key) throw new Error("Booking storage configuration is missing.");
  if (["pilot", "live"].includes(process.env.SMS_MODE) || process.env.VITE_SERVICE_SMS_ENABLED === "true") {
    throw new Error("Legacy SMS delivery and cleaner enrollment must be disabled.");
  }
  const columns = {
    gh_visits: "id,booking_id,checklist",
    gh_events: "id,visit_id,booking_id,actor,event,detail,created_at",
    gh_webhook_events: "source,event_id,event_type,received_at",
  };
  if (sending) {
    Object.assign(columns, {
      gh_quo_jobs: "id,visit_id,state", gh_quo_settings: "live_enabled,test_enabled",
      gh_quo_receipts: "provider_id,status", gh_quo_blocks: "phone,blocked", gh_quo_links: "visit_id,expires_at",
    });
    if (!process.env.QUO_WEBHOOK_SECRET || !(process.env.SMS_CRON_SECRET || process.env.CRON_SECRET)) {
      throw new Error("Configure the private webhook and worker credentials before enabling texts.");
    }
    if (mode === "pilot" && (!isIsolatedProject || !testStripe || !process.env.QUO_PILOT_PHONE)) {
      throw new Error("The pilot requires the Gatehouse test database, Stripe test mode and the authorized recipient.");
    }
    const readiness = await checkQuo(process.env);
    if (!readiness.verified) throw new Error("Quo account, sender or webhook preflight failed: " +
      Object.keys(readiness.checks).filter(k => !readiness.checks[k]).join(", "));
  }
  await Promise.all(Object.entries(columns).map(async ([table, fields]) => {
    const url = new URL("/rest/v1/" + table, origin);
    url.searchParams.set("select", fields);
    url.searchParams.set("limit", "0");
    const response = await fetch(url, {
      method: "HEAD", headers: { apikey: key, Authorization: "Bearer " + key },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Booking storage check failed for " + table + " (HTTP " + response.status + ").");
  }));
  console.log("Booking and configured messaging storage checks passed.");
}
