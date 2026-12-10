// Run inside the production build before Vercel promotes a new deployment.
// HEAD + limit=0 checks only relation/column availability. No customer records.
if (process.env.VERCEL_ENV === "production") {
  const { SUPABASE_URL: origin, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!origin || !key) throw new Error("Booking storage configuration is missing.");
  if (["pilot", "live"].includes(process.env.SMS_MODE) || process.env.VITE_SERVICE_SMS_ENABLED === "true") {
    throw new Error("Collect-only release requires legacy SMS delivery and cleaner enrollment to be off.");
  }
  const columns = {
    gh_visits: "id,booking_id,checklist",
    gh_events: "id,visit_id,booking_id,actor,event,detail,created_at",
    gh_webhook_events: "source,event_id,event_type,received_at",
  };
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
  console.log("Collect-only production booking storage checks passed.");
}
