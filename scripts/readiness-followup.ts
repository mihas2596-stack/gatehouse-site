/** Temporary preview build only. Verifies the completed synthetic run and
 * deactivates exactly its cleaner. No new orders, Stripe writes or deletions. */
import ownerAction from "../api/booking-action.js";

const RUN = "readiness-1796369601883-34696f5e";
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const expectedName = `${RUN} Cleaner`;
const nativeFetch = globalThis.fetch.bind(globalThis);
const print = console.log.bind(console);
console.log = console.error = console.warn = console.info = console.debug = () => {};
type Row = Record<string, any>;
class SafeError extends Error { constructor(public code: string) { super(code); } }
function check(value: unknown, code: string): asserts value { if (!value) throw new SafeError(code); }
const log = (step: string, details: Row = {}) => print("READINESS_FOLLOWUP " + JSON.stringify({ step, ...details }));
let cleanerId = "", denied = "", writeCount = 0;
const bookingIds = new Set<string>(), visitIds = new Set<string>(), customerIds = new Set<string>(), paymentIds = new Set<string>();
function scope(url: URL, key: string, ids: Set<string>) {
  return [...ids].some(id => url.searchParams.get(key) === `eq.${id}`);
}
function permit(value: unknown, code: string): asserts value {
  if (!value) { denied = code; throw new SafeError(code); }
}
async function guardedFetch(input: string | URL | Request, init: RequestInit = {}) {
  permit(!(input instanceof Request), "unreviewed_request_object");
  permit(!denied, "previous_denial");
  const url = new URL(String(input)), method = (init.method ?? "GET").toUpperCase();
  permit(url.protocol === "https:", "https_required");
  // No email operation is expected in roster_update; do not send anything.
  if (url.hostname === "api.resend.com") return new Response(JSON.stringify({ id: "readiness-followup-suppressed" }), { status: 200 });
  if (url.origin === "https://api.stripe.com") {
    permit(method === "GET", "stripe_write_forbidden");
    permit(url.pathname === "/v1/balance" || [...customerIds].some(id => url.pathname === `/v1/customers/${id}`) || [...paymentIds].some(id => url.pathname === `/v1/payment_intents/${id}`), "stripe_read_not_scoped");
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
  } else {
    permit(url.origin === TEST_DB, "host_forbidden");
    const table = url.pathname.replace("/rest/v1/", "");
    if (method === "GET") {
      if (table === "gh_cleaners") permit(url.searchParams.get("name") === `eq.${expectedName}` || (!!cleanerId && url.searchParams.get("id") === `eq.${cleanerId}`), "cleaner_read_not_scoped");
      else if (table === "gh_visits") permit(url.searchParams.get("client_name") === `like.${RUN}*`, "visit_read_not_scoped");
      else if (table === "gh_photos" || table === "gh_events") permit(scope(url, "visit_id", visitIds) || scope(url, "booking_id", bookingIds), "related_read_not_scoped");
      else permit(false, "table_forbidden");
    } else {
      permit(method === "PATCH" && table === "gh_cleaners" && cleanerId && url.searchParams.get("id") === `eq.${cleanerId}`, "mutation_not_scoped");
      const patch = JSON.parse(String(init.body));
      permit(Object.keys(patch).length === 1 && patch.active === false, "unexpected_cleaner_patch");
      writeCount++;
    }
  }
  return nativeFetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(20000) });
}
async function db(table: string, query: Record<string, string>, allowFailure = false) {
  const response = await fetch(`${TEST_DB}/rest/v1/${table}?${new URLSearchParams(query)}`, {
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  const data = await response.json().catch(() => null);
  check(allowFailure || (response.ok && Array.isArray(data)), `db_read_http_${response.status}`);
  return { response, data };
}
async function stripe(path: string) {
  const response = await fetch(`https://api.stripe.com/v1${path}`, { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` } });
  check(response.ok, `stripe_read_http_${response.status}`);
  return response.json() as Promise<Row>;
}
try {
  check(process.env.VERCEL_ENV === "preview", "preview_required");
  check(process.env.SUPABASE_URL === TEST_DB, "exact_test_db_required");
  check(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "test_key_required");
  check(process.env.ADMIN_TOKEN && process.env.SUPABASE_SERVICE_ROLE_KEY, "credentials_missing");
  check(["", "off", "disabled"].includes(process.env.SMS_MODE ?? ""), "sms_not_disabled");
  check(/^gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(process.env.VERCEL_URL ?? ""), "preview_origin_required");
  globalThis.fetch = guardedFetch;
  process.env.OWNER_NOTIFICATION_EMAIL = `${RUN}-owner@example.test`;
  process.env.RESEND_API_KEY = "followup_sink_never_transmitted";
  check((await stripe("/balance")).livemode === false, "live_mode_refused");
  const cleanerRows = (await db("gh_cleaners", { name: `eq.${expectedName}`, select: "id,name,phone,active,created_at", limit: "2" })).data as Row[];
  check(cleanerRows.length === 1 && cleanerRows[0].name === expectedName && cleanerRows[0].phone === "7705550101", "exact_cleaner_not_found");
  cleanerId = cleanerRows[0].id;
  const schema = await db("gh_cleaners", { id: `eq.${cleanerId}`, select: "updated_at", limit: "1" }, true);
  const errorCode = typeof schema.data?.code === "string" && /^[A-Z0-9]{1,12}$/.test(schema.data.code) ? schema.data.code : undefined;
  log("live_roster_column_probe", { http: schema.response.status, updated_at_supported: schema.response.ok, error_code: errorCode });
  const visits = (await db("gh_visits", { client_name: `like.${RUN}*`, select: "id,booking_id,client_name,client_email,is_test,status,report_status,issue_open,amount_cents,stripe_customer_id,payment_intent_id", limit: "10" })).data as Row[];
  check(visits.length === 3 && ["approve", "issue", "cancel"].every(label => visits.some(row => row.client_name === `${RUN} ${label}`)), "fixture_visit_set_mismatch");
  for (const row of visits) {
    check(row.is_test === true && row.client_email === `${RUN}-${row.client_name.split(" ").pop()}@example.test` && row.amount_cents === 14900, "existing_fixture_identity_mismatch");
    bookingIds.add(row.booking_id); visitIds.add(row.id);
    if (row.stripe_customer_id) customerIds.add(row.stripe_customer_id);
    if (row.payment_intent_id) paymentIds.add(row.payment_intent_id);
  }
  const paid = visits.find(row => row.client_name.endsWith(" approve"))!;
  const issue = visits.find(row => row.client_name.endsWith(" issue"))!;
  const cancelled = visits.find(row => row.client_name.endsWith(" cancel"))!;
  check(paid.status === "paid" && paid.report_status === "sent", "paid_fixture_state_mismatch");
  check(issue.issue_open === true && issue.report_status === "sent" && !issue.payment_intent_id, "issue_fixture_state_mismatch");
  check(cancelled.status === "cancelled" && !cancelled.payment_intent_id, "cancel_fixture_state_mismatch");
  const payment = await stripe(`/payment_intents/${paid.payment_intent_id}`);
  check(payment.status === "succeeded" && payment.livemode === false && payment.amount === 14900 && payment.customer === paid.stripe_customer_id, "existing_payment_mismatch");
  let photoCount = 0;
  for (const row of [paid, issue]) {
    const photos = (await db("gh_photos", { visit_id: `eq.${row.id}`, select: "id,kind,storage_path" })).data as Row[];
    check(photos.length === 4 && photos.every(photo => photo.kind === "after" && photo.storage_path.startsWith(`visits/${row.id}/`)), "existing_photo_set_mismatch");
    photoCount += photos.length;
    const reports = (await db("gh_events", { booking_id: `eq.${row.booking_id}`, event: "eq.report_sent", select: "id" })).data as Row[];
    check(reports.length === 1, "duplicate_existing_report");
  }
  log("existing_run_verified", { ok: true, bookings: 3, paid_test_payments: 1, amount_cents: 14900, after_photos: photoCount, issue_blocks: true, cancelled: true });
  const res = { code: 0, body: {} as Row, status(code: number) { this.code = code; return this; }, json(body: Row) { this.body = body; }, setHeader() {}, end() {} };
  await ownerAction({ method: "POST", headers: { origin: `https://${process.env.VERCEL_URL}`, authorization: `Bearer ${process.env.ADMIN_TOKEN}` }, body: { action: "roster_update", cleaner_id: cleanerId, active: false } }, res);
  check(!denied, denied || "guard_denied");
  check(res.code === 200 && res.body.ok === true, `roster_handler_http_${res.code}`);
  const saved = (await db("gh_cleaners", { id: `eq.${cleanerId}`, select: "id,name,phone,active" })).data as Row[];
  check(saved.length === 1 && saved[0].name === expectedName && saved[0].active === false, "deactivation_not_persisted");
  log("complete", { ok: true, cleaner_active: false, scoped_cleaner_writes: writeCount, new_orders: 0, stripe_writes: 0, records_deleted: 0, real_messages: 0 });
} catch (error) {
  log("failed", { ok: false, code: error instanceof SafeError ? error.code : "unexpected_error_redacted", denied: denied || undefined, scoped_cleaner_writes: writeCount, new_orders: 0, stripe_writes: 0, records_deleted: 0 });
  process.exitCode = 1;
}
