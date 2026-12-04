// TEMPORARY GET-ONLY diagnosis of one already-executed test run. Never merge.
// No application handlers, provider writes, email, test-card attachment or retry.
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const RUN = "readiness-1796372839959-ae6b3d9f";
const WINDOW_START = "2026-12-04T08:27:14Z";
const WINDOW_END = "2026-12-04T08:27:58Z";
const COMMIT = "0c3c8d39db633dfb5bb57bae9fafb705c0c76ef4";
const nativeFetch = globalThis.fetch.bind(globalThis);
const print = console.log.bind(console);
console.log = console.error = console.warn = console.info = console.debug = () => {};
class SafeError extends Error { constructor(code) { super(code); this.code = code; } }
function check(value, code) { if (!value) throw new SafeError(code); }
const output = (step, details = {}) => print("READINESS_DIAGNOSTIC " + JSON.stringify({ step, ...details }));
const ownedBookings = new Set(), ownedVisits = new Set(), ownedCustomers = new Set(), ownedIntents = new Set(), ownedCards = new Set();
const expectedNames = [`${RUN} decline`, `${RUN} authentication`];
const nameFilter = `in.(${expectedNames.map(x => `"${x}"`).join(",")})`;
const timeFilter = `(created_at.gte.${WINDOW_START},created_at.lte.${WINDOW_END})`;
let requests = 0, denied = null;
function permit(value, code) { if (!value) { denied = code; throw new SafeError(code); } }
function eqOwned(url, field, ids) { return [...ids].some(id => url.searchParams.get(field) === `eq.${id}`); }
globalThis.fetch = async (input, init = {}) => {
  permit(typeof input === "string" || input instanceof URL, "unsupported_request_input");
  permit(!denied, "previous_request_denied");
  permit((init.method ?? "GET").toUpperCase() === "GET" && init.body == null, "all_writes_forbidden");
  const url = new URL(String(input));
  permit(url.protocol === "https:", "https_required");
  if (url.origin === TEST_DB) {
    const path = url.pathname;
    if (path === "/rest/v1/gh_visits") {
      permit(url.searchParams.get("client_name") === nameFilter && url.searchParams.get("is_test") === "eq.true" && url.searchParams.get("and") === timeFilter, "visit_read_not_exact_run");
    } else if (path === "/rest/v1/gh_cleaners") {
      permit(url.searchParams.get("name") === `eq.${RUN} Cleaner` && url.searchParams.get("and") === timeFilter, "cleaner_read_not_exact_run");
    } else if (path === "/rest/v1/gh_events") {
      permit(eqOwned(url, "booking_id", ownedBookings), "event_read_not_owned");
    } else if (path === "/rest/v1/gh_photos") {
      permit(eqOwned(url, "visit_id", ownedVisits), "photo_read_not_owned");
    } else permit(false, "table_forbidden");
  } else if (url.origin === "https://api.stripe.com") {
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
    permit(url.pathname === "/v1/balance" || [...ownedCustomers].some(id => url.pathname === `/v1/customers/${id}`) || [...ownedIntents].some(id => url.pathname === `/v1/payment_intents/${id}`) || [...ownedCards].some(id => url.pathname === `/v1/payment_methods/${id}`), "stripe_read_not_owned");
  } else permit(false, "host_forbidden");
  requests++;
  return nativeFetch(url, { ...init, method: "GET", redirect: "error", signal: AbortSignal.timeout(15000) });
};
async function json(url, headers) {
  const response = await fetch(url, { headers });
  check(response.ok, `read_http_${response.status}`);
  return response.json();
}
const stripe = path => json(`https://api.stripe.com/v1${path}`, { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` });
const db = (table, params) => json(`${TEST_DB}/rest/v1/${table}?${new URLSearchParams(params)}`, { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` });
const enumText = value => typeof value === "string" && /^[a-z0-9_]{1,80}$/.test(value) ? value : null;
function safeMessage(value) {
  if (typeof value !== "string") return null;
  return value.replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/\b(?:pi|pm|cus|cs|seti|sk|rk|pk|whsec|evt)_[A-Za-z0-9_]+\b/g, "[provider-id]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "[id]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\b(?:client_secret|token|secret)\s*[:=]\s*\S+/gi, "[secret]")
    .replace(/[\r\n\t]+/g, " ").slice(0, 350);
}
try {
  check(process.env.VERCEL_ENV === "preview", "preview_required");
  check(process.env.SUPABASE_URL === TEST_DB, "exact_test_database_required");
  check(process.env.SUPABASE_SERVICE_ROLE_KEY, "db_credential_missing");
  check(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "stripe_test_key_required");
  check((await stripe("/balance")).livemode === false, "stripe_livemode_not_false");
  output("scope", { commit: COMMIT, run: RUN, window_start: WINDOW_START, window_end: WINDOW_END, provider_mode: "test", allowed_methods: ["GET"], emails: 0, writes: 0 });
  const rows = await db("gh_visits", { client_name: nameFilter, is_test: "eq.true", and: timeFilter, select: "id,booking_id,client_name,client_email,is_test,status,report_status,issue_open,issue_ever,report_bounced,amount_cents,stripe_customer_id,payment_intent_id,created_at,updated_at", limit: "3" });
  check(Array.isArray(rows) && rows.length <= 2, "unexpected_fixture_count");
  for (const row of rows) {
    const scenario = row.client_name === expectedNames[0] ? "decline" : row.client_name === expectedNames[1] ? "authentication" : null;
    check(scenario && row.is_test === true && row.client_email === `${RUN}-${scenario}@example.test`, "fixture_identity_mismatch");
    ownedBookings.add(row.booking_id); ownedVisits.add(row.id);
    if (row.stripe_customer_id) ownedCustomers.add(row.stripe_customer_id);
    if (row.payment_intent_id) ownedIntents.add(row.payment_intent_id);
  }
  const cleaners = await db("gh_cleaners", { name: `eq.${RUN} Cleaner`, and: timeFilter, select: "active", limit: "2" });
  check(Array.isArray(cleaners) && cleaners.length <= 1, "unexpected_cleaner_count");
  output("stored_fixture_counts", { visits: rows.length, cleaners: cleaners.length, cleaner_active: cleaners[0]?.active ?? null });
  for (const row of rows) {
    const scenario = row.client_name.endsWith(" authentication") ? "authentication" : "decline";
    // Project only selected journal fields. Do not retrieve sealed mail bodies,
    // booking URLs, access notes, photos or tokens.
    const events = await db("gh_events", { booking_id: `eq.${row.booking_id}`, select: "event,actor,created_at,status:detail->>status,reason:detail->>reason,via:detail->>via,source:detail->>source,outcome:detail->>outcome,detail_message:detail->>detail,payment_method:detail->>payment_method,payment_method_id:detail->>payment_method_id", order: "created_at.desc,id.desc", limit: "100" });
    check(Array.isArray(events) && events.length < 100, "event_read_truncated");
    const selected = events.find(e => e.event === "card_confirmed")?.payment_method_id ?? null;
    if (selected) { check(/^pm_[A-Za-z0-9_]+$/.test(selected), "selected_card_invalid"); ownedCards.add(selected); }
    const photos = await db("gh_photos", { visit_id: `eq.${row.id}`, select: "kind", limit: "61" });
    check(Array.isArray(photos) && photos.length < 61, "photo_read_truncated");
    const customer = row.stripe_customer_id ? await stripe(`/customers/${row.stripe_customer_id}`) : null;
    if (customer) check(customer.livemode === false && customer.email === row.client_email && customer.metadata?.gh_booking_id === row.booking_id, "customer_identity_mismatch");
    const payment = row.payment_intent_id ? await stripe(`/payment_intents/${row.payment_intent_id}`) : null;
    if (payment) check(payment.livemode === false && payment.customer === row.stripe_customer_id && payment.metadata?.gh_booking_id === row.booking_id, "intent_identity_mismatch");
    const card = selected ? await stripe(`/payment_methods/${selected}`) : null;
    if (card) check(card.livemode === false && card.customer === row.stripe_customer_id, "card_identity_mismatch");
    const defaultCard = typeof customer?.invoice_settings?.default_payment_method === "string" ? customer.invoice_settings.default_payment_method : customer?.invoice_settings?.default_payment_method?.id ?? null;
    const counts = {};
    for (const event of events) { const name = enumText(event.event); if (name) counts[name] = (counts[name] ?? 0) + 1; }
    output("fixture", {
      scenario,
      row: { status: enumText(row.status), report_status: enumText(row.report_status), issue_open: row.issue_open, issue_ever: row.issue_ever, report_bounced: row.report_bounced, amount_cents: row.amount_cents },
      after_photos: photos.filter(p => p.kind === "after").length,
      customer: { present: !!customer, mode: customer ? "test" : null, bound_to_booking: !!customer, default_card_present: !!defaultCard, default_matches_confirmed: !!defaultCard && defaultCard === selected, metadata_card_matches_confirmed: !!selected && customer?.metadata?.gh_payment_method === selected },
      confirmed_card: { present: !!card, owned_by_customer: !!card, type: enumText(card?.type), allow_redisplay: enumText(card?.allow_redisplay) },
      payment: payment ? { status: enumText(payment.status), livemode: payment.livemode, amount_matches: payment.amount === row.amount_cents, currency: enumText(payment.currency), confirmation_method: enumText(payment.confirmation_method), payment_method_present: !!payment.payment_method, payment_method_matches_confirmed: !!selected && (typeof payment.payment_method === "string" ? payment.payment_method : payment.payment_method?.id) === selected, next_action: enumText(payment.next_action?.type), last_error: { type: enumText(payment.last_payment_error?.type), code: enumText(payment.last_payment_error?.code), decline_code: enumText(payment.last_payment_error?.decline_code), message: safeMessage(payment.last_payment_error?.message) }, automatic_payment_methods: payment.automatic_payment_methods ? { enabled: payment.automatic_payment_methods.enabled, allow_redirects: enumText(payment.automatic_payment_methods.allow_redirects) } : null } : null,
      event_counts: counts,
      recent_events: events.slice(0, 18).map(e => ({ event: enumText(e.event), actor: enumText(e.actor), created_at: e.created_at, status: enumText(e.status), reason: enumText(e.reason), via: enumText(e.via), source: enumText(e.source), outcome: enumText(e.outcome), detail: safeMessage(e.detail_message) })),
    });
  }
  check(!denied, "guard_denied");
  output("complete", { ok: true, reads: requests, writes: 0, emails: 0, retries_of_payment: 0, notes: "Stored provider and database state only. Original repeat HTTP response was not logged and is not recreated." });
} catch (error) {
  output("failed", { ok: false, code: error instanceof SafeError ? error.code : "unexpected_error_redacted", denied, reads: requests, writes: 0, emails: 0 });
  process.exitCode = 1;
}
