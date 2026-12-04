/** TEMPORARY: hosted same-cleaner test on the TWO existing paid fixtures from
 * final aggregate 7996a127. No new bookings, cards, payments, uploads or email.
 * Do not deploy or enable before root confirms the reviewed testDB migration.
 */
import ownerAction from "../api/booking-action.js";
import owner from "../api/owner.js";
import report from "../api/report.js";
import visit from "../api/visit.js";

type Row = Record<string, any>;
const RUN_AUTHORIZED = true;
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const WINDOW_START = "2026-12-04T09:42:54Z";
const WINDOW_END = "2026-12-04T09:44:16Z";
const TIME_FILTER = `(created_at.gte.${WINDOW_START},created_at.lte.${WINDOW_END})`;
const nativeFetch = globalThis.fetch.bind(globalThis), print = console.log.bind(console);
console.log = console.error = console.warn = console.info = console.debug = () => {};
class SafeFailure extends Error { constructor(public code: string) { super(code); } }
function check(ok: unknown, code: string): asserts ok { if (!ok) throw new SafeFailure(code); }
const output = (step: string, details: Row = {}) => print("READINESS_REPEAT " + JSON.stringify({ step, ...details }));
const owned = new Map<string, Row>();
const bookingIds = new Set<string>(), customerIds = new Set<string>(), intentIds = new Set<string>(), cardIds = new Set<string>(), cleanerIds = new Set<string>();
let phase = "preflight", denied = "", ownerQueueScope = false, preflightComplete = false;
let reads = 0, rpcRequests = 0, journalWrites = 0, reviewedWrites = 0, signedPhotoReads = 0, deniedMessages = 0;
let origin = "", sequence = 0;
function permit(ok: unknown, code: string): asserts ok { if (!ok) { denied = code; throw new SafeFailure(code); } }
function hasOwnedFilter(url: URL, field: string, ids: Set<string>) {
  const value = url.searchParams.get(field) ?? "";
  if (value.startsWith("eq.")) return ids.has(value.slice(3));
  if (value.startsWith("in.(") && value.endsWith(")")) {
    const selected = value.slice(4, -1).split(",");
    return selected.length > 0 && selected.every(id => ids.has(id));
  }
  return false;
}
const visitSet = () => new Set(owned.keys());
const parseBody = (body: unknown) => { try { return JSON.parse(String(body ?? "{}")) as Row; } catch { throw new SafeFailure("invalid_request_body"); } };
const sameInstant = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b);

globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
  permit(!denied && !(input instanceof Request), "previous_denial_or_unreviewed_request");
  const url = new URL(String(input)), method = (init.method ?? "GET").toUpperCase();
  const path = decodeURIComponent(url.pathname);
  permit(url.protocol === "https:" && method !== "DELETE", "https_required_and_delete_forbidden");
  if (url.hostname === "api.resend.com" || /twilio|facebook|google-analytics|googleadservices/.test(url.hostname)) {
    deniedMessages++;
    permit(false, "external_notification_or_ads_forbidden");
  }
  if (url.origin === TEST_DB) {
    if (path === "/rest/v1/rpc/gh_same_cleaner_request") {
      const body = parseBody(init.body), row = owned.get(body.p_visit_id);
      permit(preflightComplete && method === "POST" && row && body.p_booking_id === row.booking_id && body.p_email === row.client_email && sameInstant(body.p_publication, row.report_sent_at) && ["view_report", "request_same_cleaner"].includes(body.p_action) && Object.keys(body).every(key => ["p_action", "p_visit_id", "p_booking_id", "p_email", "p_publication"].includes(key)), "rpc_not_exact_owned_report");
      rpcRequests++;
    } else if (path === "/rest/v1/gh_visits") {
      if (method === "GET") {
        const discovery = phase === "discover_existing_pair" && url.searchParams.get("is_test") === "eq.true" && url.searchParams.get("status") === "eq.paid" && url.searchParams.get("client_name") === "like.readiness-*" && url.searchParams.get("and") === TIME_FILTER;
        if (ownerQueueScope && !url.searchParams.has("id") && !url.searchParams.has("booking_id")) {
          // Scope this local owner-list invocation before it leaves the process.
          // The real owner handler still assembles its normal fields/signals.
          permit(owned.size === 2, "owner_scope_missing");
          url.searchParams.set("id", `in.(${[...owned.keys()].join(",")})`);
        }
        permit(discovery || hasOwnedFilter(url, "id", visitSet()) || hasOwnedFilter(url, "booking_id", bookingIds), "visit_read_not_owned");
      } else if (method === "PATCH") {
        const body = parseBody(init.body);
        permit(preflightComplete && phase === "owner_mark_reviewed" && hasOwnedFilter(url, "id", visitSet()) && hasOwnedFilter(url, "booking_id", bookingIds) && url.searchParams.get("same_cleaner_requested_at") === "not.is.null" && url.searchParams.get("same_cleaner_reviewed_at") === "is.null", "review_update_not_owned");
        permit(Object.keys(body).every(key => ["same_cleaner_reviewed_at", "updated_at"].includes(key)) && typeof body.same_cleaner_reviewed_at === "string" && Number.isFinite(Date.parse(body.same_cleaner_reviewed_at)), "review_update_fields_forbidden");
        reviewedWrites++;
      } else permit(false, "visit_create_or_other_write_forbidden");
    } else if (["/rest/v1/gh_events", "/rest/v1/gh_photos", "/rest/v1/gh_visit_access"].includes(path)) {
      if (method === "GET") {
        permit(hasOwnedFilter(url, "visit_id", visitSet()) || hasOwnedFilter(url, "booking_id", bookingIds), "related_read_not_owned");
      } else if (path === "/rest/v1/gh_events" && method === "POST") {
        const body = parseBody(init.body);
        permit(preflightComplete && phase === "owner_client_link" && bookingIds.has(body.booking_id) && body.visit_id == null && body.actor === "owner" && body.event === "client_link_issued" && body.detail == null, "journal_write_not_link_issuance");
        journalWrites++;
      } else permit(false, "related_write_forbidden");
    } else if (path === "/rest/v1/gh_cleaners") {
      permit(method === "GET" && hasOwnedFilter(url, "id", cleanerIds), "cleaner_write_or_unscoped_read_forbidden");
    } else if (path.startsWith("/storage/v1/object/sign/report-photos/")) {
      const object = path.split("/report-photos/")[1];
      permit(method === "POST" && [...owned.keys()].some(id => object?.startsWith(`visits/${id}/`)), "storage_not_owned_signed_read");
      signedPhotoReads++;
    } else permit(false, "database_or_storage_route_forbidden");
  } else if (url.origin === "https://api.stripe.com") {
    permit(method === "GET" && init.body == null, "all_stripe_writes_forbidden");
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
    const query = url.searchParams.get("query") ?? "";
    const search = path === "/v1/customers/search" && [...bookingIds].some(id => query === `metadata['gh_booking_id']:'${id}'`);
    permit(path === "/v1/balance" || search || [...customerIds].some(id => path === `/v1/customers/${id}` || path === `/v1/customers/${id}/payment_methods`) || [...intentIds].some(id => path === `/v1/payment_intents/${id}`) || [...cardIds].some(id => path === `/v1/payment_methods/${id}`), "stripe_read_not_owned");
  } else permit(false, "host_forbidden");
  if (method === "GET") reads++;
  const response = await nativeFetch(url, { ...init, method, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (url.origin === "https://api.stripe.com" && response.ok && path.startsWith("/v1/customers/")) {
    const data = await response.clone().json() as Row;
    if (path.endsWith("/payment_methods")) {
      permit(Array.isArray(data.data) && data.data.every((pm: Row) => pm.livemode === false && customerIds.has(pm.customer)), "unexpected_customer_cards");
      for (const pm of data.data) cardIds.add(pm.id);
    } else if (path !== "/v1/customers/search") {
      permit(data.livemode === false && customerIds.has(data.id), "unexpected_customer_response");
    }
  }
  if (url.origin === "https://api.stripe.com" && response.ok && path.startsWith("/v1/payment_methods/")) {
    const card = await response.clone().json() as Row;
    permit(card.livemode === false && cardIds.has(card.id) && customerIds.has(card.customer), "unexpected_payment_method_response");
  }
  return response;
};
async function getJson(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers });
  check(response.ok, `read_http_${response.status}`);
  return response.json();
}
const db = (path: string) => getJson(`${TEST_DB}/rest/v1/${path}`, { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` });
const stripe = (path: string) => getJson(`https://api.stripe.com/v1${path}`, { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` });
async function call(name: string, handler: any, body?: Row, query: Row = {}, isOwner = false) {
  phase = name;
  const out = { code: 0, body: {} as Row, status(code: number) { this.code = code; return this; }, json(body: Row) { this.body = body; }, setHeader() {}, end() {} };
  await handler({ method: body ? "POST" : "GET", body, query, headers: { origin, "x-forwarded-for": `203.0.113.${++sequence}`, ...(isOwner ? { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } : {}) } }, out);
  check(!denied, denied || "network_guard_denied");
  const error = typeof out.body.error === "string" && /^[a-z_]{1,70}$/.test(out.body.error) ? out.body.error : "handler_failed";
  check(out.code === 200 && out.body.ok === true, `${error}_http_${out.code}`);
  return out.body;
}
const essential = (row: Row) => ({ id: row.id, booking: row.booking_id, is_test: row.is_test, status: row.status, amount: row.amount_cents, currency: row.currency, payment: row.payment_intent_id, paid_at: row.paid_at, customer: row.stripe_customer_id, issue_open: row.issue_open, issue_ever: row.issue_ever, charge_waived: row.charge_waived, report_status: row.report_status, report_sent_at: row.report_sent_at, report_email_id: row.report_email_id, receipt_email_id: row.receipt_email_id, cleaner_id: row.cleaner_id });
async function current(row: Row) {
  const rows = await db(`gh_visits?id=eq.${row.id}&select=*`);
  check(rows.length === 1 && JSON.stringify(essential(rows[0])) === JSON.stringify(essential(row)), "payment_report_or_hold_changed");
  return rows[0] as Row;
}
async function queue(name: string) {
  ownerQueueScope = true;
  try {
    const result = await call(name, owner, undefined, { view: "list" }, true);
    check(Array.isArray(result.visits) && result.visits.length === 2 && result.visits.every((row: Row) => owned.has(row.id)), "owner_queue_scope_mismatch");
    return result.visits as Row[];
  } finally { ownerQueueScope = false; }
}

async function main() {
  check(RUN_AUTHORIZED, "waiting_for_migration_and_root_signal");
  check(process.env.VERCEL_ENV === "preview", "preview_required");
  check(process.env.SUPABASE_URL === TEST_DB && process.env.SUPABASE_SERVICE_ROLE_KEY, "exact_test_database_required");
  check(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "stripe_test_key_required");
  check(process.env.ADMIN_TOKEN && ["", "off", "disabled"].includes(process.env.SMS_MODE ?? ""), "owner_auth_or_disabled_sms_required");
  origin = `https://${process.env.VERCEL_URL ?? ""}`;
  check(/^https:\/\/gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(origin), "preview_origin_required");
  check((await stripe("/balance")).livemode === false, "test_mode_required");
  phase = "discover_existing_pair";
  const rows = await db("gh_visits?" + new URLSearchParams({ is_test: "eq.true", status: "eq.paid", client_name: "like.readiness-*", and: TIME_FILTER, select: "*", limit: "3", order: "created_at.asc" }));
  check(Array.isArray(rows) && rows.length === 2, "exactly_two_aggregate_fixtures_required");
  const runs = new Set<string>(), cases = new Set<string>();
  for (const row of rows) {
    const match = /^(readiness-(\d{13})-[a-f0-9]{8}) (onetime|biweekly)$/.exec(row.client_name ?? "");
    check(match && Number(match[2]) >= Date.parse(WINDOW_START) && Number(match[2]) <= Date.parse(WINDOW_END), "fixture_name_or_run_window_mismatch");
    check(row.client_email === `${match[1]}-${match[3]}@example.test` && row.is_test === true && row.status === "paid" && row.amount_cents === (match[3] === "onetime" ? 21900 : 18900), "fixture_identity_or_price_mismatch");
    check(row.report_status === "sent" && row.report_sent_at && row.payment_intent_id && row.stripe_customer_id && row.cleaner_id && row.issue_open === false && row.issue_ever === false && row.charge_waived !== true, "fixture_not_eligible_paid_report");
    check("viewed_report_publication" in row && "same_cleaner_requested_at" in row && "same_cleaner_reviewed_at" in row, "migration_columns_missing");
    check(row.same_cleaner_requested_at == null && row.same_cleaner_reviewed_at == null, "fixture_already_used_for_repeat_test");
    runs.add(match[1]); cases.add(match[3]);
    owned.set(row.id, row); bookingIds.add(row.booking_id); customerIds.add(row.stripe_customer_id); intentIds.add(row.payment_intent_id); cleanerIds.add(row.cleaner_id);
  }
  check(runs.size === 1 && cases.size === 2 && customerIds.size === 2 && intentIds.size === 2, "aggregate_pair_not_unique");
  for (const row of rows) {
    const customer = await stripe(`/customers/${row.stripe_customer_id}`);
    check(customer.livemode === false && customer.email === row.client_email && customer.metadata?.gh_booking_id === row.booking_id, "stored_customer_identity_mismatch");
    const payment = await stripe(`/payment_intents/${row.payment_intent_id}`);
    check(payment.livemode === false && payment.status === "succeeded" && payment.amount === row.amount_cents && payment.customer === row.stripe_customer_id && payment.metadata?.gh_booking_id === row.booking_id, "stored_test_payment_mismatch");
    check(typeof payment.payment_method === "string" && /^pm_[A-Za-z0-9_]+$/.test(payment.payment_method), "stored_test_payment_card_missing");
    cardIds.add(payment.payment_method);
  }
  preflightComplete = true;
  output("existing_paid_pair_verified", { aggregate_commit: "7996a127d1a5726e781a66b4b2ab91adf4e085eb", run: [...runs][0], fixtures: 2, test_mode: true, new_orders: 0, payment_writes: 0 });
  const clients: Array<{ row: Row; bt: string; publication: string; requestedAt: string }> = [];
  for (const row of rows) {
    const link = await call("owner_client_link", ownerAction, { action: "client_link", booking_id: row.booking_id }, {}, true);
    const url = new URL(link.url), bt = url.searchParams.get("bt");
    check(bt && /^https:\/\/gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(url.origin) && url.pathname === "/visit", "signed_client_link_missing");
    const client = await call("client_visit_read", visit, undefined, { bt });
    check(client.state === "paid", "client_payment_state_changed");
    const view = await call("client_report_read", report, undefined, { bt });
    check(view.state === "paid" && view.report_visit_id === row.id && sameInstant(view.publication_id, row.report_sent_at) && view.amount_cents === row.amount_cents, "report_identity_or_paid_state_mismatch");
    const identity = { bt, visit_id: row.id, seen_publication_id: view.publication_id };
    const viewed = await call("client_view_report", report, { ...identity, action: "view_report" });
    check(viewed.same_cleaner === "available", "request_not_available_after_view");
    const requested = await call("client_request_same_cleaner", report, { ...identity, action: "request_same_cleaner" });
    check(requested.same_cleaner === "requested", "request_not_recorded");
    const first = await current(row);
    check(sameInstant(first.viewed_report_publication, row.report_sent_at) && first.same_cleaner_requested_at && first.same_cleaner_reviewed_at == null, "request_persistence_mismatch");
    const duplicate = await call("client_request_duplicate", report, { ...identity, action: "request_same_cleaner" });
    check(duplicate.same_cleaner === "requested", "duplicate_response_mismatch");
    const after = await current(row);
    check(after.same_cleaner_requested_at === first.same_cleaner_requested_at && after.same_cleaner_reviewed_at == null, "duplicate_request_changed_timestamp");
    clients.push({ row, bt, publication: view.publication_id, requestedAt: first.same_cleaner_requested_at });
    output("view_request_duplicate", { scenario: row.amount_cents === 21900 ? "onetime" : "biweekly", ok: true, same_request_timestamp: true, payment_unchanged: true, emails: 0 });
  }
  const pending = await queue("owner_pending_queue");
  check(pending.filter(row => row.same_cleaner_requested_at && !row.same_cleaner_reviewed_at).length === 2, "owner_pending_requests_missing");
  output("owner_pending_queue", { ok: true, pending_requests: 2, scope: "only_existing_synthetic_pair" });
  for (const client of clients) {
    const marked = await call("owner_mark_reviewed", ownerAction, { action: "mark_same_cleaner_reviewed", booking_id: client.row.booking_id, visit_id: client.row.id }, {}, true);
    check(marked.same_cleaner_reviewed === true, "owner_review_not_confirmed");
    const reviewed = await current(client.row);
    check(reviewed.same_cleaner_requested_at === client.requestedAt && reviewed.same_cleaner_reviewed_at, "owner_review_not_persisted");
    const duplicate = await call("client_duplicate_after_owner_review", report, { bt: client.bt, action: "request_same_cleaner", visit_id: client.row.id, seen_publication_id: client.publication });
    check(duplicate.same_cleaner === "requested", "reviewed_duplicate_response_mismatch");
    const stable = await current(client.row);
    check(stable.same_cleaner_requested_at === client.requestedAt && stable.same_cleaner_reviewed_at === reviewed.same_cleaner_reviewed_at, "duplicate_reopened_reviewed_request");
  }
  const after = await queue("owner_queue_after_review");
  check(after.every(row => row.same_cleaner_requested_at && row.same_cleaner_reviewed_at), "owner_queue_not_reviewed");
  for (const row of rows) {
    await current(row);
    const payment = await stripe(`/payment_intents/${row.payment_intent_id}`);
    check(payment.livemode === false && payment.status === "succeeded" && payment.amount === row.amount_cents && payment.customer === row.stripe_customer_id, "payment_changed_after_repeat_request");
  }
  check(!denied && deniedMessages === 0 && journalWrites === 2 && reviewedWrites === 2 && rpcRequests === 8, "unexpected_side_effect_count");
  output("complete", { ok: true, existing_fixtures: 2, requests: 2, reviewed: 2, pending_owner_requests: 0, duplicates_reopened: 0, new_orders: 0, payment_writes: 0, messages: 0, uploads: 0, deletes: 0, reads, rpc_requests: rpcRequests, client_link_events: journalWrites, reviewed_writes: reviewedWrites, signed_photo_reads: signedPhotoReads });
}
try { await main(); }
catch (error) {
  output("failed", { ok: false, at: phase, code: error instanceof SafeFailure ? error.code : "unexpected_error_redacted", denied: denied || undefined, selected_fixtures: owned.size, reads, rpc_requests: rpcRequests, client_link_events: journalWrites, reviewed_writes: reviewedWrites, actual_messages: 0, payment_writes: 0, new_orders: 0 });
  process.exitCode = 1;
}
