/** TEMPORARY PREVIEW-BUILD RUNNER. Never merge into main or expose as an API.
 * Actual Supabase REST/Storage and Stripe TEST calls; all Resend delivery is a
 * local sink. No UI, real inbox delivery, webhook delivery or global cron proof.
 * Run only against the explicitly approved gatehouse-test project below.
 */
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import book, { bidFromRequestId } from "../api/send-contact-email.js";
import checkout from "../api/create-checkout-session.js";
import cardStatus from "../api/card-status.js";
import ownerAction, { sendReceiptEmailOnce, sendPaymentFailedEmailOnce } from "../api/booking-action.js";
import { logEventStrict } from "../api/_db.js";
import cleaner from "../api/cleaner.js";
import report from "../api/report.js";
import visit from "../api/visit.js";
import { chargeVisit } from "../api/_payment_obligation.js";

type Row = Record<string, any>;
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const originalFetch = globalThis.fetch.bind(globalThis);
const print = console.log.bind(console);
// Application errors sometimes contain URLs/tokens. Never print their bodies.
console.log = console.error = console.warn = console.info = console.debug = () => {};
class SafeFailure extends Error { constructor(public code: string) { super(code); } }
function ensure(value: unknown, code: string): asserts value {
  if (!value) throw new SafeFailure(code);
}
function status(name: string, extra: Row = {}) {
  print("READINESS " + JSON.stringify({ step: name, ...extra }));
}
const run = `readiness-${Date.now()}-${randomUUID().slice(0, 8)}`;
const bookingIds = new Set<string>(), visitIds = new Set<string>(), customerIds = new Set<string>();
const cleanerIds = new Set<string>(), paymentMethods = new Set<string>(), intentIds = new Set<string>();
const setupIds = new Set<string>(), sessionIds = new Set<string>(), storagePaths = new Set<string>();
const createdByBooking = new Map<string, string>();
const emails: Array<{ id: string; key: string }> = [];
let activeStep = "preflight", denied = "", syntheticAccessDeletesSuppressed = 0;
let realRequests = 0, sequence = 0, paymentCreates = 0, safeToMutate = false;
let origin = "";
const fixtureTokens = new Map<string, string>();
function ownsPath(path: string) {
  return [...visitIds].some(id => path.startsWith(`visits/${id}/`));
}
function deny(code: string): never { denied = code; throw new SafeFailure(code); }
function permit(value: unknown, code: string): asserts value { if (!value) deny(code); }
function equalFilter(url: URL, key: string, ids: Set<string>) {
  const filter = url.searchParams.get(key);
  return !!filter?.startsWith("eq.") && ids.has(filter.slice(3));
}
function reply(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
}

async function guardedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  // Application currently uses URL/string + init. An unreviewed Request input
  // fails closed rather than bypassing method/body inspection.
  permit(!(input instanceof Request), "request_object_not_reviewed");
  const url = new URL(String(input));
  const method = (init.method ?? "GET").toUpperCase();
  const path = decodeURIComponent(url.pathname);
  const params = new URLSearchParams(typeof init.body === "string" || init.body instanceof URLSearchParams ? String(init.body) : "");
  const parseBody = (): Row => {
    try { return JSON.parse(String(init.body ?? "{}")); }
    catch { return deny("unexpected_json_body"); }
  };
  permit(!denied, "previous_request_denied");
  permit(url.protocol === "https:", "https_required");
  if (url.hostname === "api.resend.com") {
    // No provider request is ever made, regardless of endpoint or credentials.
    permit(path === "/emails" && method === "POST", "unreviewed_resend_operation");
    const body = parseBody();
    const recipients = [body.to, body.cc, body.bcc].flat(2).filter(Boolean);
    permit(recipients.length > 0 && recipients.every(x => typeof x === "string" && x.endsWith("@example.test")), "non_synthetic_email_recipient");
    const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
    const existing = key ? emails.find(e => e.key === key) : undefined;
    if (existing) return reply({ id: existing.id });
    const record = { id: randomUUID(), key };
    emails.push(record);
    return reply({ id: record.id });
  }
  permit(url.origin === TEST_DB || url.origin === "https://api.stripe.com", "outbound_host_denied");
  // Only GET/HEAD preflight is allowed until key mode and webhook isolation pass.
  permit(safeToMutate || method === "GET" || method === "HEAD", "mutation_before_preflight");
  permit(method !== "DELETE" || (url.origin === TEST_DB && path === "/rest/v1/gh_visit_access" && equalFilter(url, "visit_id", visitIds)), "delete_forbidden");
  if (method === "DELETE") {
    // These new fixtures never store access secrets. Do not issue ANY deletion.
    syntheticAccessDeletesSuppressed++;
    return reply([]);
  }
  if (url.origin === TEST_DB && path.startsWith("/rest/v1/")) {
    const table = path.slice("/rest/v1/".length);
    permit(["gh_visits", "gh_events", "gh_photos", "gh_visit_access", "gh_cleaners"].includes(table), "db_table_denied");
    if (method === "POST") {
      const body = parseBody();
      if (table === "gh_visits") {
        permit(bookingIds.has(body.booking_id) && String(body.client_email).endsWith("@example.test"), "visit_create_not_owned");
        permit(body.client_name?.startsWith(run) && body.amount_cents === 14900, "visit_fixture_or_price_changed");
        // Tag from the first insert, so even an interrupted run is unmistakably
        // synthetic. No amount, state, price setting or customer field changes.
        init = { ...init, body: JSON.stringify({ ...body, is_test: true }) };
      } else if (table === "gh_cleaners") {
        permit(body.name?.startsWith(run) && body.phone === "7705550101", "cleaner_create_not_owned");
      } else {
        permit((body.booking_id && bookingIds.has(body.booking_id)) || (body.visit_id && visitIds.has(body.visit_id)), "db_insert_not_owned");
        if (body.booking_id) permit(bookingIds.has(body.booking_id), "booking_reference_not_owned");
        if (body.visit_id) permit(visitIds.has(body.visit_id), "visit_reference_not_owned");
        if (table === "gh_photos") permit(storagePaths.has(body.storage_path), "photo_not_owned");
        permit(table !== "gh_visit_access", "access_secret_fixture_not_expected");
      }
    } else if (method === "PATCH") {
      const ids = table === "gh_cleaners" ? cleanerIds : visitIds;
      permit(equalFilter(url, "id", ids) || equalFilter(url, "booking_id", bookingIds) || equalFilter(url, "visit_id", visitIds), "db_update_not_scoped");
      const body = parseBody();
      if (body.stripe_customer_id) permit(customerIds.has(body.stripe_customer_id), "customer_reference_not_owned");
      if (body.cleaner_id) permit(cleanerIds.has(body.cleaner_id), "cleaner_reference_not_owned");
      if (body.payment_intent_id) permit(intentIds.has(body.payment_intent_id), "intent_reference_not_owned");
      if (body.amount_cents != null) permit(body.amount_cents === 14900, "price_mutation_denied");
      permit(body.is_test !== false, "test_flag_must_remain");
    } else permit(method === "GET" || method === "HEAD", "db_method_denied");
  } else if (url.origin === TEST_DB && path.startsWith("/storage/v1/")) {
    if (path === "/storage/v1/object/list/report-photos" && method === "POST") {
      permit(ownsPath(String(parseBody().prefix ?? "")), "storage_list_not_owned");
    } else {
      const object = path.split("/report-photos/")[1];
      permit(object && ownsPath(object), "storage_object_not_owned");
      if (path.startsWith("/storage/v1/object/upload/sign/") && method === "POST") {
        storagePaths.add(object);
      } else if (method === "PUT") {
        permit(storagePaths.has(object) && path.startsWith("/storage/v1/object/upload/sign/"), "storage_upload_not_signed");
        permit(new Headers(init.headers).get("x-upsert") !== "true", "storage_overwrite_denied");
      } else permit(method === "GET" || method === "HEAD" || (method === "POST" && path.startsWith("/storage/v1/object/sign/")), "storage_method_denied");
    }
  } else if (url.origin === "https://api.stripe.com") {
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
    if (method === "POST") {
      if (path === "/v1/customers") {
        permit(params.get("email")?.endsWith("@example.test") && params.get("name")?.startsWith(run) && bookingIds.has(params.get("metadata[gh_booking_id]") ?? ""), "stripe_customer_not_synthetic");
      } else if (/^\/v1\/customers\/[^/]+$/.test(path)) {
        permit(customerIds.has(path.split("/")[3]), "stripe_customer_update_not_owned");
        if (params.has("invoice_settings[default_payment_method]")) permit(paymentMethods.has(params.get("invoice_settings[default_payment_method]")!), "stripe_default_card_not_owned");
      } else if (path === "/v1/checkout/sessions") {
        permit(params.get("mode") === "setup" && customerIds.has(params.get("customer") ?? ""), "checkout_not_test_setup");
      } else if (path === "/v1/setup_intents") {
        permit(customerIds.has(params.get("customer") ?? "") && params.get("payment_method") === "pm_card_visa" && params.get("usage") === "off_session" && params.get("confirm") === "true", "setup_not_synthetic");
      } else if (path === "/v1/payment_intents") {
        permit(customerIds.has(params.get("customer") ?? "") && paymentMethods.has(params.get("payment_method") ?? ""), "charge_not_owned");
        permit(params.get("amount") === "14900" && params.get("currency") === "usd" && bookingIds.has(params.get("metadata[gh_booking_id]") ?? ""), "unexpected_test_charge");
        paymentCreates++;
      } else deny("stripe_mutation_not_reviewed");
    } else permit(method === "GET", "stripe_method_denied");
  } else deny("outbound_path_denied");
  realRequests++;
  // No redirects can forward credentials or bypass the hostname guard.
  const response = await originalFetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(20000) });
  if (response.ok && method === "POST") {
    const data = await response.clone().json().catch(() => null);
    if (url.origin === TEST_DB && path === "/rest/v1/gh_visits") {
      for (const row of Array.isArray(data) ? data : []) {
        permit(bookingIds.has(row.booking_id) && row.is_test === true, "created_visit_not_test");
        visitIds.add(row.id); createdByBooking.set(row.booking_id, row.id);
      }
    }
    if (url.origin === TEST_DB && path === "/rest/v1/gh_cleaners") {
      for (const row of Array.isArray(data) ? data : []) cleanerIds.add(row.id);
    }
    if (url.origin === "https://api.stripe.com") {
      permit(data?.livemode === false, "stripe_object_not_test_mode");
      if (path === "/v1/customers") customerIds.add(data.id);
      if (path === "/v1/checkout/sessions") sessionIds.add(data.id);
      if (path === "/v1/setup_intents") {
        setupIds.add(data.id);
        permit(customerIds.has(data.customer) && data.status === "succeeded" && typeof data.payment_method === "string" && data.payment_method !== "pm_card_visa", "setup_not_attached");
        paymentMethods.add(data.payment_method);
      }
      if (path === "/v1/payment_intents") intentIds.add(data.id);
    }
  }
  return response;
}

async function stripe(path: string, body?: Record<string, string>) {
  const result = await fetch(`https://api.stripe.com/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `${run}-${activeStep}` } : {}) },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
  ensure(result.ok, `stripe_http_${result.status}`);
  return await result.json() as Row;
}
async function db(path: string, patch?: Row) {
  const result = await fetch(`${TEST_DB}/rest/v1/${path}`, {
    method: patch ? "PATCH" : "GET",
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(patch ? { body: JSON.stringify(patch) } : {}),
  });
  ensure(result.ok, `db_http_${result.status}`);
  return await result.json() as Row[];
}
async function call(name: string, handler: any, body?: Row, options: { query?: Row; owner?: boolean; allowError?: boolean } = {}) {
  activeStep = name;
  const out = { code: 0, body: {} as Row, status(code: number) { this.code = code; return this; }, json(body: Row) { this.body = body; }, setHeader() {}, end() {} };
  await handler({ method: body ? "POST" : "GET", body, query: options.query ?? {}, headers: { origin, "x-forwarded-for": `203.0.113.${++sequence % 200 + 1}`, ...(options.owner ? { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } : {}) } }, out);
  ensure(!denied, denied || "network_guard_denied");
  if (!options.allowError) {
    const code = typeof out.body.error === "string" && /^[a-z_]{1,70}$/.test(out.body.error) ? out.body.error : "handler_failed";
    ensure(out.code === 200 && out.body.ok === true, `${code}_http_${out.code}`);
  }
  return out;
}
function tinyPng() {
  function crc32(bytes: Buffer) {
    let c = 0xffffffff;
    for (const byte of bytes) { c ^= byte; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type: string, bytes: Buffer) {
    const tagged = Buffer.concat([Buffer.from(type), bytes]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(tagged));
    return Buffer.concat([size, tagged, crc]);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.from([0,160,160,160,255]))), chunk("IEND", Buffer.alloc(0))]);
}
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

async function createFixture(label: string) {
  const requestedDate = new Date(`${todayNY()}T12:00:00Z`); requestedDate.setUTCDate(requestedDate.getUTCDate() + 1);
  const request = randomUUID(), bid = bidFromRequestId(request);
  bookingIds.add(bid);
  const email = `${run}-${label}@example.test`;
  const payload = {
    request_id: request, website: "", name: `${run} ${label}`, phone: "7705550100", email,
    service: "Standard", date: requestedDate.toISOString().slice(0, 10), time: "morning",
    message: "1 BR · 1 full BA · ZIP 30518", notes: "SYNTHETIC READINESS TEST. Do not schedule or contact.",
    bedrooms: "1", bathrooms: "1", half_baths: "0", zip: "30518", address: "123 Example St", city: "Sugar Hill", state: "GA",
    entry_method: "home", price: "149", reviewed_price_cents: 14900, frequency: "onetime", service_key: "standard", cleaned_recently: true,
    addons: { insideOven: false, insideFridge: false, insideCabinets: false, interiorWindows: 0, pets: false },
    source: "quote", terms_consent: true, photo_consent: true, sms_consent: false,
  };
  const created = await call(`${label}_book`, book, payload);
  ensure(created.body.created === true && typeof created.body.bt === "string" && createdByBooking.has(bid), "booking_not_created");
  fixtureTokens.set(bid, created.body.bt);
  const count = emails.length;
  const duplicate = await call(`${label}_book_repeat`, book, payload);
  ensure(duplicate.body.created === false && emails.length === count, "booking_dedup_failed");
  const row = (await db(`gh_visits?booking_id=eq.${bid}&select=*`))[0];
  ensure(row?.is_test === true && row?.amount_cents === 14900, "stored_booking_mismatch");
  status(`${label}_request_and_repeat`, { ok: true, price_cents: row.amount_cents, is_test: true });
  return { bid, bt: created.body.bt as string, email, visitId: row.id as string };
}
async function saveCard(fixture: Awaited<ReturnType<typeof createFixture>>) {
  const before = paymentCreates;
  const setupPayload = { bt: fixture.bt, request_id: randomUUID() };
  await call("checkout_setup", checkout, setupPayload);
  await call("checkout_repeat", checkout, setupPayload);
  const row = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
  const customer = row?.stripe_customer_id;
  ensure(customerIds.has(customer), "new_customer_missing");
  activeStep = `setup_card_${fixture.bid}`;
  // Stripe's documented server test PaymentMethod, not real card details.
  const setup = await stripe("/setup_intents", { customer, payment_method: "pm_card_visa", "payment_method_types[0]": "card", confirm: "true", usage: "off_session", "metadata[gh_booking_id]": fixture.bid });
  const pm = await stripe(`/payment_methods/${setup.payment_method}`);
  ensure(pm.livemode === false && pm.customer === customer && pm.card?.last4 === "4242", "saved_card_ownership_failed");
  // No explicit redisplay selection: handler reconciles the sole attached card
  // for this authenticated booking, checking actual customer ownership.
  const saved = await call("card_confirm", cardStatus, { bt: fixture.bt, action: "confirm_card" });
  ensure(saved.body.card_last4 === "4242", "card_not_confirmed");
  const cardView = await call("card_status_read", cardStatus, undefined, { query: { bt: fixture.bt } });
  ensure(cardView.body.booking?.card_state === "card_ready" && cardView.body.booking?.card_confirmed === "1", "card_status_not_saved");
  ensure(paymentCreates === before, "booking_charged_unexpectedly");
  status("real_test_card_saved_no_charge", { ok: true, checkout_ui: "not_exercised" });
  return { ...fixture, customer, pm: setup.payment_method as string };
}
async function publish(label: string, cleanerId: string) {
  const fixture = await saveCard(await createFixture(label));
  const assignment = { action: "assign_confirm", booking_id: fixture.bid, cleaner_id: cleanerId, confirmed_date: todayNY(), confirmed_window: "morning" };
  const assigned = await call(`${label}_assign`, ownerAction, assignment, { owner: true });
  ensure(assigned.body.booking_confirmed === true && typeof assigned.body.url === "string", "confirmation_missing");
  const ct = new URL(assigned.body.url).searchParams.get("ct");
  ensure(ct, "cleaner_link_missing");
  const count = emails.length;
  const repeated = await call(`${label}_assign_repeat`, ownerAction, assignment, { owner: true });
  ensure(repeated.body.already_confirmed === true && emails.length === count, "confirmation_repeat_failed");
  const view = await call(`${label}_client_confirmed`, visit, undefined, { query: { bt: fixture.bt } });
  ensure(view.body.state === "confirmed", "client_confirmation_mismatch");
  const read = await call(`${label}_cleaner_read`, cleaner, undefined, { query: { ct } });
  const checklist = structuredClone(read.body.checklist);
  ensure(Array.isArray(checklist?.rooms) && checklist.rooms.length > 0, "checklist_missing");
  for (const room of checklist.rooms) {
    room.result = "complete";
    const signed = await call(`${label}_photo_sign`, cleaner, { action: "photo_sign", ct, room: room.name, kind: "after" });
    const uploaded = await fetch(signed.body.upload_url, { method: "PUT", headers: { "Content-Type": "image/png", "x-upsert": "false" }, body: tinyPng() });
    ensure(uploaded.ok, `storage_upload_http_${uploaded.status}`);
    await call(`${label}_photo_register`, cleaner, { action: "photo_register", ct, room: room.name, kind: "after", storage_path: signed.body.storage_path });
    const replay = await call(`${label}_photo_register_repeat`, cleaner, { action: "photo_register", ct, room: room.name, kind: "after", storage_path: signed.body.storage_path });
    ensure(replay.body.already === true, "photo_duplicate_not_blocked");
  }
  const sent = await call(`${label}_report_submit`, cleaner, { action: "submit", ct, checklist });
  ensure(sent.body.published === true && !sent.body.publish_error, "report_not_published");
  await call(`${label}_report_repeat`, cleaner, { action: "submit", ct, checklist });
  const row = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
  ensure(row?.report_status === "sent" && row?.report_bounced === false, "report_not_delivered_to_sink");
  const events = await db(`gh_events?booking_id=eq.${fixture.bid}&event=eq.report_sent&select=id`);
  ensure(events.length === 1, "duplicate_report_publication");
  const reportView = await call(`${label}_report_read`, report, undefined, { query: { bt: fixture.bt } });
  ensure(typeof reportView.body.publication_id === "string", "report_publication_missing");
  status(`${label}_confirmed_photos_report`, { ok: true, after_photos: checklist.rooms.length, email: "intercepted" });
  return { ...fixture, publication: reportView.body.publication_id as string };
}

async function main() {
  ensure(process.env.VERCEL_ENV === "preview", "preview_required");
  ensure(process.env.SUPABASE_URL === TEST_DB, "exact_test_database_required");
  ensure(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "stripe_test_secret_required");
  ensure(process.env.STRIPE_PUBLISHABLE_KEY?.startsWith("pk_test_"), "stripe_test_publishable_required");
  ensure(process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.ADMIN_TOKEN, "credentials_missing");
  ensure(["", "off", "disabled"].includes(process.env.SMS_MODE ?? ""), "sms_must_be_disabled");
  origin = `https://${process.env.VERCEL_URL ?? ""}`;
  ensure(/^https:\/\/gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(origin), "known_preview_origin_required");
  globalThis.fetch = guardedFetch;
  process.env.OWNER_NOTIFICATION_EMAIL = `${run}-owner@example.test`;
  const resendKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "readiness_local_sink_never_transmitted";
  const balance = await stripe("/balance");
  ensure(balance.livemode === false, "stripe_live_mode_refused");
  // External Stripe webhook calls cannot be intercepted by this process. They
  // could otherwise notify the real owner, despite the local email sink.
  const hooks = await stripe("/webhook_endpoints?limit=100");
  ensure(Array.isArray(hooks.data) && hooks.has_more === false, "webhook_inventory_incomplete");
  const enabledHooks = hooks.data.filter((h: Row) => h.status !== "disabled");
  status("stripe_preflight", { ok: true, livemode: false, enabled_webhooks: enabledHooks.length, subscriptions: enabledHooks.map((h: Row) => (h.enabled_events ?? []).filter((e: unknown) => typeof e === "string" && /^[a-z_*\.]{1,80}$/.test(e))) });
  // Workbench can also use the newer Event Destinations API. A partial
  // inventory is insufficient evidence that asynchronous delivery is absent.
  const destinationsResponse = await fetch("https://api.stripe.com/v2/core/event_destinations?limit=100", {
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Stripe-Version": "2026-11-18.endive" },
  });
  const destinations = await destinationsResponse.json().catch(() => ({})) as Row;
  const destinationsKnown = destinationsResponse.ok && Array.isArray(destinations.data) && destinations.next_page_url === null;
  const enabledDestinations = destinationsKnown ? destinations.data.filter((d: Row) => d.status !== "disabled") : [];
  status("stripe_event_destinations", { ok: destinationsKnown, http: destinationsResponse.status, enabled: destinationsKnown ? enabledDestinations.length : null, subscriptions: enabledDestinations.map((h: Row) => (h.enabled_events ?? []).filter((e: unknown) => typeof e === "string" && /^[a-z_*\.]{1,80}$/.test(e))) });
  await db("gh_visits?select=id&limit=0");
  // Official Resend provider-owned simulation address. This is the ONE explicit
  // exception to the local sink: no client/owner recipient, cc/bcc, reply_to,
  // booking id, token, URL, or private details. Source: resend.dev and
  // resend.com/changelog/sending-test-emails (checked 2026-12-04).
  if (resendKey) {
    activeStep = "resend_provider_sink";
    try {
      const response = await originalFetch("https://api.resend.com/emails", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json", "Idempotency-Key": "gatehouse-readiness-provider-sink-2026-12-04" },
        body: JSON.stringify({ from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>", to: ["delivered@resend.dev"], subject: "Gatehouse sandbox readiness check", text: "Gatehouse sandbox readiness check. This is an automated configuration test sent only to the email provider's test address." }),
      });
      const data = await response.json().catch(() => ({})) as Row;
      const name = typeof data.name === "string" && /^[a-z_]{1,70}$/.test(data.name) ? data.name : undefined;
      // Never print provider error.message: it may echo account email/config.
      status("resend_provider_sink", { ok: response.ok && typeof data.id === "string", http: response.status, error_name: name, destination: "provider_test_sink", inbox_delivery: "not_verified" });
    } catch { status("resend_provider_sink", { ok: false, error: "network_error_redacted" }); }
  } else status("resend_provider_sink", { ok: false, error: "key_missing" });
  if (process.env.READINESS_PREFLIGHT_ONLY === "1") {
    status("preflight_complete", { ok: true, stripe_mutations_allowed: enabledHooks.length === 0 && destinationsKnown && enabledDestinations.length === 0, real_customer_messages: 0, database_mutations: 0, stripe_mutations: 0 });
    return;
  }
  ensure(enabledHooks.length === 0, "enabled_external_webhook_requires_isolation");
  ensure(destinationsKnown && enabledDestinations.length === 0, "event_destination_requires_isolation");
  safeToMutate = true;
  status("preflight", { ok: true, run, stripe_livemode: false, database: "gatehouse-test", sms: "disabled", email: "local_sink", external_webhooks: "none_enabled" });
  const roster = await call("create_synthetic_cleaner", ownerAction, { action: "roster_add", cleaner_name: `${run} Cleaner`, cleaner_phone: "7705550101", active: true }, { owner: true });
  ensure(cleanerIds.has(roster.body.cleaner?.id), "synthetic_cleaner_missing");
  const cleanerId = roster.body.cleaner.id as string;
  const fixture = await publish("timer", cleanerId);
  const row = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
  const sentMs = Date.parse(row.report_sent_at);
  ensure(Number.isFinite(sentMs) && row.issue_open !== true && row.issue_ever !== true, "timer_fixture_not_eligible");
  const deps = {
    setCustomerMeta: async (patch: Record<string, string>) => {
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(patch)) params[`metadata[${key}]`] = value;
      await stripe(`/customers/${fixture.customer}`, params);
    },
    sendReceipt: (cents: number) => sendReceiptEmailOnce(process.env.STRIPE_SECRET_KEY!, fixture.customer, { gh_state: "paid", gh_report_amount_cents: String(cents) }, fixture.bid),
    sendPaymentFailedEmail: (visitId: string | null) => sendPaymentFailedEmailOnce(process.env.STRIPE_SECRET_KEY!, fixture.customer, fixture.bid, visitId),
  };
  const input = { secretKey: process.env.STRIPE_SECRET_KEY!, bookingId: fixture.bid, customerId: fixture.customer, customerEmail: fixture.email, paymentMethod: fixture.pm, source: "timer_24h" as const, allowedBases: ["timer_rule" as const], requestedAmountCents: 14900, deps };
  activeStep = "timer_before_24h";
  const early = await chargeVisit({ ...input, nowMs: sentMs + 23 * 3600000 });
  ensure(early.outcome === "blocked" && paymentCreates === 0, "timer_charged_before_24h");
  status("timer_before_24h", { ok: true, outcome: early.outcome, error: early.outcome === "blocked" ? early.error : null, test_payment_creates: 0, elapsed_hours_input: 23 });
  // The global cron is intentionally not invoked. Supply a clearly marked
  // reminder fixture to this new order only. Email receipt is an in-process
  // sink, and the charge engine gets an explicit future nowMs input. This
  // proves the engine/provider transition, not cron timing or email delivery.
  const reminder = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer readiness-local-sink", "Content-Type": "application/json", "Idempotency-Key": `${run}-timer-reminder` }, body: JSON.stringify({ from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>", to: [fixture.email], subject: "Synthetic timer reminder", text: "Synthetic readiness fixture. No real delivery." }) });
  ensure(reminder.ok, "reminder_sink_failed");
  const reminderResult = await reminder.json() as Row;
  ensure(await logEventStrict(fixture.visitId, fixture.bid, "system", "reminder_sent", { email_id: reminderResult.id, synthetic_readiness: true, simulated_elapsed_hours: 23 }), "reminder_fixture_not_saved");
  const approvals = await db(`gh_events?booking_id=eq.${fixture.bid}&event=eq.report_approved&select=id`);
  ensure(approvals.length === 0, "timer_has_unexpected_client_approval");
  activeStep = "timer_due_after_24h";
  const outcome = await chargeVisit({ ...input, nowMs: sentMs + 26 * 3600000 });
  ensure(outcome.outcome === "paid" && paymentCreates === 1, "timer_test_charge_not_paid_once");
  const paidRow = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
  ensure(paidRow.status === "paid" && paidRow.is_test === true, "timer_payment_not_persisted");
  const intent = await stripe(`/payment_intents/${paidRow.payment_intent_id}`);
  ensure(intent.status === "succeeded" && intent.livemode === false && intent.customer === fixture.customer && intent.amount === 14900, "timer_stripe_payment_not_verified");
  activeStep = "timer_repeat";
  const repeated = await chargeVisit({ ...input, nowMs: sentMs + 27 * 3600000 });
  ensure(repeated.outcome === "blocked" && repeated.error === "already_paid" && paymentCreates === 1, "timer_repeat_charge_not_blocked");
  status("timer_due_and_repeat", { ok: true, elapsed_hours_input: 26, amount_cents: 14900, livemode: false, test_payment_creates: 1, repeat: "already_paid", client_approval: false, reminder: "synthetic_sink_fixture", global_cron: "not_run" });
  await call("deactivate_synthetic_cleaner", ownerAction, { action: "roster_update", cleaner_id: cleanerId, active: false }, { owner: true });
  const rosterAfter = await db(`gh_cleaners?id=eq.${cleanerId}&select=active`);
  ensure(rosterAfter.length === 1 && rosterAfter[0].active === false, "timer_cleaner_still_active");
  ensure(!denied, "network_guard_denied");
  status("timer_complete", { ok: true, new_bookings: bookingIds.size, new_test_customers: customerIds.size, new_test_payments: intentIds.size, photos: storagePaths.size, emails_intercepted: emails.length, real_provider_requests: realRequests, records_deleted: 0, cleaner_active: false });
}

try { await main(); }
catch (error) {
  // Leave failed synthetic reports charge-blocked. Never touch an old row.
  const failureStep = activeStep, failure = error instanceof SafeFailure ? error.code : "unexpected_error_redacted";
  if (safeToMutate && !denied) {
    for (const id of visitIds) {
      try { await db(`gh_visits?id=eq.${id}&status=not.in.(paid,cancelled,refunded)`, { issue_open: true, issue_ever: true }); }
      catch { /* Report failure only; no unsafe recovery or provider fallback. */ }
    }
  }
  status("failed", { ok: false, at: failureStep, code: failure, denied: denied || undefined, new_bookings: bookingIds.size, new_visits: visitIds.size, test_payment_requests: paymentCreates, emails_intercepted: emails.length, records_deleted: 0 });
  process.exitCode = 1;
}
