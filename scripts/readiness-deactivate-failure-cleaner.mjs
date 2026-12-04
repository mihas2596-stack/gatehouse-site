// TEMPORARY exact-fixture cleanup. Never merge or expose as a route.
// One permitted write: active=false for the sole cleaner from the specified run.
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const RUN = "readiness-1796372839959-ae6b3d9f";
const TIME = "(created_at.gte.2026-12-04T08:27:14Z,created_at.lte.2026-12-04T08:27:58Z)";
const NAMES = `in.("${RUN} decline","${RUN} authentication")`;
const nativeFetch = globalThis.fetch.bind(globalThis), print = console.log.bind(console);
console.log = console.error = console.warn = console.info = console.debug = () => {};
class SafeError extends Error { constructor(code) { super(code); this.code = code; } }
const check = (ok, code) => { if (!ok) throw new SafeError(code); };
const output = (step, detail = {}) => print("READINESS_CLEANUP " + JSON.stringify({ step, ...detail }));
let cleanerId = null, authBooking = null, authIntent = null, preflightComplete = false, writes = 0, reads = 0, denied = null;
function permit(ok, code) { if (!ok) { denied = code; throw new SafeError(code); } }
globalThis.fetch = async (input, init = {}) => {
  permit(!denied, "previous_request_denied");
  permit(typeof input === "string" || input instanceof URL, "unsupported_request");
  const url = new URL(String(input)), method = (init.method ?? "GET").toUpperCase();
  permit(url.protocol === "https:", "https_required");
  if (url.origin === "https://api.stripe.com") {
    permit(method === "GET" && init.body == null && (url.pathname === "/v1/balance" || (authIntent && url.pathname === `/v1/payment_intents/${authIntent}`)), "stripe_mutation_or_other_read_forbidden");
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
  } else if (url.origin === TEST_DB) {
    permit(new Headers(init.headers).get("apikey") === process.env.SUPABASE_SERVICE_ROLE_KEY, "db_key_mismatch");
    if (url.pathname === "/rest/v1/gh_visits") {
      permit(method === "GET" && init.body == null, "visit_mutation_forbidden");
      permit(url.searchParams.get("client_name") === NAMES && url.searchParams.get("is_test") === "eq.true" && url.searchParams.get("and") === TIME, "visits_not_exact_run");
    } else if (url.pathname === "/rest/v1/gh_events") {
      permit(method === "GET" && init.body == null && authBooking && url.searchParams.get("booking_id") === `eq.${authBooking}` && url.searchParams.get("event") === "eq.card_confirmed", "event_not_owned_card_confirmation");
    } else if (url.pathname === "/rest/v1/gh_cleaners") {
      permit(url.searchParams.get("name") === `eq.${RUN} Cleaner` && url.searchParams.get("and") === TIME, "cleaner_not_exact_run");
      if (method === "PATCH") {
        permit(preflightComplete && cleanerId && url.searchParams.get("id") === `eq.${cleanerId}` && writes === 0, "patch_not_owned_or_repeated");
        permit(init.body === '{"active":false}', "only_deactivation_allowed");
        writes++;
      } else permit(method === "GET" && init.body == null, "cleaner_method_forbidden");
    } else permit(false, "table_forbidden");
  } else permit(false, "host_forbidden");
  if (method === "GET") reads++;
  return nativeFetch(url, { ...init, method, redirect: "error", signal: AbortSignal.timeout(15000) });
};
const dbHeaders = () => ({ apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json", Prefer: "return=representation" });
async function json(url, init = {}) {
  const response = await fetch(url, init);
  check(response.ok, `http_${response.status}`);
  return response.json();
}
const db = (table, params, body) => json(`${TEST_DB}/rest/v1/${table}?${new URLSearchParams(params)}`, { headers: dbHeaders(), ...(body ? { method: "PATCH", body } : {}) });
const visitQuery = { client_name: NAMES, is_test: "eq.true", and: TIME, select: "id,booking_id,client_name,client_email,is_test,status,issue_open,issue_ever,payment_intent_id,stripe_customer_id", order: "client_name.asc", limit: "3" };
const cleanerQuery = { name: `eq.${RUN} Cleaner`, and: TIME, select: "id,name,phone,active", limit: "2" };
function validateVisits(rows) {
  check(Array.isArray(rows) && rows.length === 2, "exactly_two_test_visits_required");
  check(new Set(rows.map(r => r.client_name)).size === 2, "duplicate_fixture_name");
  for (const row of rows) {
    const scenario = row.client_name === `${RUN} decline` ? "decline" : row.client_name === `${RUN} authentication` ? "authentication" : null;
    check(scenario && row.is_test === true && row.client_email === `${RUN}-${scenario}@example.test`, "visit_identity_mismatch");
    check(row.issue_open === true && row.issue_ever === true, "old_fixture_must_remain_held");
    check(!["paid", "refunded"].includes(row.status), "unexpected_paid_fixture");
  }
}
try {
  check(process.env.VERCEL_ENV === "preview", "preview_required");
  check(process.env.SUPABASE_URL === TEST_DB && process.env.SUPABASE_SERVICE_ROLE_KEY, "exact_test_database_required");
  check(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "stripe_test_key_required");
  const balance = await json("https://api.stripe.com/v1/balance", { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` } });
  check(balance.livemode === false, "test_mode_required");
  const before = await db("gh_visits", visitQuery);
  validateVisits(before);
  const authRow = before.find(row => row.client_name === `${RUN} authentication`);
  authBooking = authRow.booking_id;
  authIntent = authRow.payment_intent_id;
  check(authBooking && /^pi_[A-Za-z0-9_]+$/.test(authIntent), "auth_payment_reference_missing");
  const confirmations = await db("gh_events", { booking_id: `eq.${authBooking}`, event: "eq.card_confirmed", select: "payment_method_id:detail->>payment_method_id", order: "created_at.desc,id.desc", limit: "1" });
  const confirmed = confirmations[0]?.payment_method_id;
  check(/^pm_[A-Za-z0-9_]+$/.test(confirmed), "auth_confirmed_card_missing");
  const intent = await json(`https://api.stripe.com/v1/payment_intents/${authIntent}`, { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` } });
  check(intent.livemode === false && intent.customer === authRow.stripe_customer_id && intent.metadata?.gh_booking_id === authBooking, "auth_intent_identity_mismatch");
  const lastCard = typeof intent.last_payment_error?.payment_method === "string" ? intent.last_payment_error.payment_method : intent.last_payment_error?.payment_method?.id;
  const currentCard = typeof intent.payment_method === "string" ? intent.payment_method : intent.payment_method?.id;
  output("held_auth_read_only", { last_error_card_present: !!lastCard, last_error_card_matches_confirmed: lastCard === confirmed, current_card_present: !!currentCard, current_card_matches_confirmed: currentCard === confirmed });
  const cleaners = await db("gh_cleaners", cleanerQuery);
  check(Array.isArray(cleaners) && cleaners.length === 1, "exactly_one_cleaner_required");
  const target = cleaners[0];
  check(target.name === `${RUN} Cleaner` && target.phone === "7705550101" && typeof target.active === "boolean", "cleaner_identity_mismatch");
  cleanerId = target.id;
  preflightComplete = true;
  output("exact_scope_verified", { run: RUN, test_visits_held: 2, cleaner_active_before: target.active, payment_writes: 0, emails: 0 });
  if (target.active) {
    const changed = await db("gh_cleaners", { ...cleanerQuery, id: `eq.${cleanerId}` }, '{"active":false}');
    check(Array.isArray(changed) && changed.length === 1 && changed[0].id === cleanerId && changed[0].active === false, "deactivation_not_confirmed");
  }
  const afterCleaner = await db("gh_cleaners", { ...cleanerQuery, id: `eq.${cleanerId}` });
  check(afterCleaner.length === 1 && afterCleaner[0].id === cleanerId && afterCleaner[0].active === false, "cleaner_still_active");
  const after = await db("gh_visits", visitQuery);
  validateVisits(after);
  check(JSON.stringify(after) === JSON.stringify(before), "held_fixture_changed_during_cleanup");
  check(!denied, "guard_denied");
  output("complete", { ok: true, cleaner_active: false, old_visits_unchanged: true, old_holds_preserved: 2, reads, writes, payment_writes: 0, emails: 0, deleted_records: 0 });
} catch (error) {
  output("failed", { ok: false, code: error instanceof SafeError ? error.code : "unexpected_error_redacted", denied, reads, writes, payment_writes: 0, emails: 0 });
  process.exitCode = 1;
}
