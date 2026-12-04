// One-shot Preview build. This file is not a web route. Only the named Supabase
// test project and fixed fixture below can receive network traffic. The JSON
// proof contains status/counts only. Leave no production key or PII in output.
import { mkdirSync, writeFileSync } from "node:fs";
import bookingAction from "../api/booking-action.js";
import { cancellationForVisit } from "../api/visit.js";
import { todayInNewYork } from "../api/_visit_date.js";

const DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const fixture = "readiness-gatehouse-cancel-e2a4d83f-20261204";
const id = "94f92348-08b0-431b-a725-98914676ae8a";
const email = fixture + "@example.test";
const originalFetch = globalThis.fetch.bind(globalThis);
const print = console.log.bind(console);
console.log = console.warn = console.error = console.info = console.debug = () => {};
class Checked extends Error {}
const check = (value: unknown, error: string) => { if (!value) throw new Checked(error); };
const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
let phase = "preflight", denied = "", passed = false;
let emails = 0, suppressedDeletes = 0, customerReads = 0, dbRequests = 0, newRows = 0;
type Row = Record<string, any>;
function permit(value: unknown, code: string) {
  if (!value) { denied ||= code; throw new Checked(denied); }
}
async function guard(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  permit(!denied && passed && !(input instanceof Request), "guard_preflight");
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const body: Row = init.body ? JSON.parse(String(init.body)) : {};
  if (url.origin === "https://api.stripe.com") {
    // Simulate only customer lookup. Even test-mode Stripe cannot receive a
    // request. Supplying a cached synthetic card during the collection attempt
    // means the expected rejection cannot be caused by a missing card.
    const query = url.searchParams.get("query");
    permit(url.pathname === "/v1/customers/search" && method === "GET", "stripe_payment_or_write_attempt");
    permit(query === "metadata['gh_booking_id']:'" + fixture + "'" || query === "email:'" + email + "'", "foreign_customer_lookup");
    customerReads++;
    const customer = { id: "cus_readiness_no_provider", email, metadata: { gh_booking_id: fixture, gh_state: "cancelled", gh_payment_method: "pm_readiness_no_provider" } };
    return reply({ data: phase === "collect" ? [customer] : [] });
  }
  if (url.origin === "https://api.resend.com") {
    permit(phase === "cancel" && method === "POST" && url.pathname === "/emails", "unexpected_notification");
    permit(Array.isArray(body.to) && body.to.length === 1 && body.to[0] === email && !body.cc && !body.bcc, "unexpected_recipient");
    permit(String(body.text).includes("Gatehouse cancelled this visit.") && String(body.text).includes("No fee applies to this cancellation."), "wrong_cancellation_copy");
    emails++;
    return reply({ id: "synthetic_sink" });
  }
  permit(url.origin === DB, "unexpected_host");
  const base = "/rest/v1/";
  permit(url.pathname.startsWith(base) && !url.username && !url.password, "db_url");
  const table = url.pathname.slice(base.length);
  const isId = (key: string, val: string) => url.searchParams.get(key) === "eq." + val;
  const byBooking = isId("booking_id", fixture), byId = isId("id", id), byVisit = isId("visit_id", id);
  if (method === "DELETE") {
    permit(phase === "cancel" && table === "gh_visit_access" && byVisit, "delete_denied");
    suppressedDeletes++;
    return reply([]);
  }
  permit(table === "gh_visits" || table === "gh_events", "table_denied");
  if (method === "GET") {
    permit(byBooking || (table === "gh_visits" ? byId : byVisit), "read_not_scoped");
  } else if (method === "POST" && table === "gh_visits") {
    permit(phase === "seed" && newRows === 0 && body.booking_id === fixture && body.id === id && body.is_test === true, "visit_not_scoped");
    permit(body.client_email === email && body.amount_cents === 14900 && body.status === "confirmed", "invalid_fixture");
    newRows++;
  } else if (method === "POST" && table === "gh_events") {
    permit(body.visit_id === id && body.booking_id === fixture && body.actor === "owner", "event_not_scoped");
    permit((phase === "seed" && body.event === "visit_confirmed") || (phase === "cancel" && ["visit_cancelled", "entry_revoked"].includes(body.event)), "unexpected_event");
  } else if (method === "PATCH") {
    permit(phase === "cancel" && table === "gh_visits" && byId && isId("status", "confirmed") && body.status === "cancelled", "unexpected_update");
    permit(Object.keys(body).every(k => k === "status" || k === "updated_at"), "unexpected_fields");
  } else permit(false, "operation_denied");
  dbRequests++;
  return originalFetch(url, { ...init, redirect: "error" });
}
async function db(path: string, row?: Row): Promise<Row[]> {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const res = await fetch(DB + "/rest/v1/" + path, {
    method: row ? "POST" : "GET", headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(row ? { body: JSON.stringify(row) } : {}),
  });
  check(res.ok, "db_" + res.status);
  return res.json();
}
async function action(action: string, fields: Row = {}) {
  const out = { code: 0, payload: {} as Row, status(v: number) { this.code = v; return this; }, json(v: Row) { this.payload = v; }, setHeader() {}, end() {} };
  const header = { origin: "https://" + process.env.VERCEL_URL, authorization: "Bearer " + process.env.ADMIN_TOKEN, "x-forwarded-for": "203.0.113.12" };
  await bookingAction({ method: "POST", headers: header, body: { booking_id: fixture, action, ...fields } } as any, out);
  check(!denied, denied);
  return out;
}
async function main() {
  check(process.env.VERCEL_ENV === "preview" && /^gatehouse-site-[a-zA-Z0-9-]+\.vercel\.app$/.test(process.env.VERCEL_URL ?? ""), "preview_only");
  check(process.env.SUPABASE_URL === DB && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.ADMIN_TOKEN, "test_database_only");
  check(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") && process.env.STRIPE_PUBLISHABLE_KEY?.startsWith("pk_test_"), "sandbox_only");
  check(["", "off", "disabled"].includes(process.env.SMS_MODE ?? ""), "sms_disabled_required");
  process.env.STRIPE_SECRET_KEY = "sk_test_readiness_invalid";
  process.env.RESEND_API_KEY = "readiness_local_sink";
  process.env.OWNER_NOTIFICATION_EMAIL = "readiness-owner@example.test";
  globalThis.fetch = guard;
  passed = true;
  const visitPath = "gh_visits?booking_id=eq." + fixture;
  const eventsPath = "gh_events?visit_id=eq." + id;
  const rows = await db(visitPath);
  check(rows.length === 0, "fixture_already_exists");
  phase = "seed";
  const date = todayInNewYork(Date.now() + 24 * 3600 * 1000);
  const detail = { date, window: "morning" };
  const [visit] = await db("gh_visits", { id, booking_id: fixture, is_test: true, amount_cents: 14900, client_name: "Synthetic Test", client_email: email, visit_date: date, window: "morning", status: "confirmed", service: "Standard" });
  const [confirmation] = await db("gh_events", { visit_id: id, booking_id: fixture, actor: "owner", event: "visit_confirmed", detail });
  check(visit?.id === id && visit.is_test === true && confirmation?.visit_id === id, "fixture_not_persisted");
  const policy = cancellationForVisit({ detail: confirmation.detail }, visit, Date.now());
  check(policy.confirmed && policy.feeCents === 2500, "fixture_not_near_start");
  phase = "cancel";
  const result = await action("owner_cancel", { cancellation_requested_by: "gatehouse", expected_fee_cents: 0 });
  check(result.code === 200 && result.payload.ok && result.payload.fee_cents === 0 && result.payload.email_sent === true, "cancel_http_" + result.code);
  phase = "retry";
  const repeat = await action("owner_cancel", { cancellation_requested_by: "gatehouse", expected_fee_cents: 0 });
  check(repeat.code === 409 && repeat.payload.error === "already_cancelled", "repeat_http_" + repeat.code);
  phase = "collect";
  const fee = await action("charge_fee");
  check(fee.code === 409 && fee.payload.error === "no_fee_due", "fee_http_" + fee.code);
  phase = "readback";
  const [row] = await db(visitPath), events = await db(eventsPath);
  const cancellation = events.filter(e => e.event === "visit_cancelled");
  check(row?.id === id && row?.is_test === true && row?.status === "cancelled", "state_not_cancelled");
  check(["fee_amount_cents", "fee_status", "fee_intent_id", "payment_intent_id", "paid_at"].every(k => Object.hasOwn(row, k) && row[k] == null), "payment_fields_not_empty");
  check(events.length === 3 && cancellation.length === 1 && cancellation[0].actor === "owner" && cancellation[0].detail?.requested_by === "gatehouse" && cancellation[0].detail?.fee_cents === 0 && cancellation[0].detail?.confirmed_at_cancellation === true, "journal_incorrect");
  check(emails === 1 && newRows === 1 && suppressedDeletes === 1 && !denied, "side_effects_incorrect");
  const proof = { result: "passed", application_commit: "433b82036cd630312627321c44af05f1a01d7381", at_utc: new Date().toISOString(), isolated_confirmed_visits: newRows, client_policy_cents_for_fixture: policy.feeCents, service_cancellation_cents: result.payload.fee_cents, retry_status: repeat.code, retry_reason: repeat.payload.error, fee_collection_status: fee.code, fee_collection_reason: fee.payload.error, cancellation_journal_entries: cancellation.length, client_messages_in_sink: emails, external_email_requests: 0, fake_customer_reads: customerReads, external_stripe_requests: 0, attempted_payment_operations: 0, fee_record_created: false, real_testdb_requests: dbRequests };
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/service-cancellation-proof.json", JSON.stringify(proof) + "\n");
  print("READINESS " + JSON.stringify(proof));
}
main().catch(e => {
  print("READINESS " + JSON.stringify({ result: "failed", phase, reason: e instanceof Checked ? e.message : "unexpected_error" }));
  process.exitCode = 1;
});
