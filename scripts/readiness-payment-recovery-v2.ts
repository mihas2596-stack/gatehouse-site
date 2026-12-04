/** TEMPORARY PREVIEW-BUILD RUNNER. Never merge into main or expose as an API.
 * Regression: declined-card retry/replacement and authentication handoff resume.
 * Actual Supabase REST/Storage and Stripe TEST calls; all Resend delivery is a
 * local sink. No UI, real inbox delivery, webhook delivery or global cron proof.
 * Run only against the explicitly approved gatehouse-test project below.
 */
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import book, { bidFromRequestId } from "../api/send-contact-email.js";
import checkout from "../api/create-checkout-session.js";
import cardStatus from "../api/card-status.js";
import ownerAction from "../api/booking-action.js";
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
const setupIds = new Set<string>(), replacementCards = new Set<string>(), sessionIds = new Set<string>(), storagePaths = new Set<string>();
const createdByBooking = new Map<string, string>();
const emails: Array<{ id: string; key: string }> = [];
let activeStep = "preflight", denied = "", syntheticAccessDeletesSuppressed = 0;
type FailureProfile = "decline" | "authentication";
let failureProfile: FailureProfile = "decline";
const TEST_METHOD = { decline: "pm_card_chargeCustomerFail", authentication: "pm_card_authenticationRequired" } as const;
let realRequests = 0, sequence = 0, paymentCreates = 0, paymentConfirms = 0, safeToMutate = false;
let replacingDeclinedCard = false, allowedPaidIntent = "", replacementCustomer = "";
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
      } else if (path === "/v1/payment_methods") {
        permit(replacingDeclinedCard && customerIds.has(replacementCustomer) && intentIds.has(allowedPaidIntent) && params.get("type") === "card" && params.get("card[token]") === "tok_visa" && params.get("allow_redisplay") === "always" && [...params.keys()].every(key => ["type", "card[token]", "allow_redisplay"].includes(key)), "replacement_create_not_test_token");
      } else if (path === `/v1/payment_methods/${TEST_METHOD[failureProfile]}/attach`) {
        permit(customerIds.has(params.get("customer") ?? "") && [...params.keys()].every(key => key === "customer"), "test_attach_not_owned");
      } else if (/^\/v1\/payment_methods\/[^/]+\/attach$/.test(path)) {
        permit(replacingDeclinedCard && replacementCards.has(path.split("/")[3]) && customerIds.has(replacementCustomer) && params.get("customer") === replacementCustomer && [...params.keys()].every(key => key === "customer"), "replacement_attach_not_owned");
      } else if (/^\/v1\/payment_intents\/[^/]+\/confirm$/.test(path)) {
        permit(intentIds.has(path.split("/")[3]) && paymentMethods.has(params.get("payment_method") ?? "") && params.get("off_session") === "true" && [...params.keys()].every(key => key === "payment_method" || key === "off_session"), "test_confirm_not_owned");
        paymentConfirms++;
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
  if (url.origin === "https://api.stripe.com" && method === "POST" && (path === "/v1/payment_intents" || /^\/v1\/payment_intents\/[^/]+\/confirm$/.test(path))) {
    const data = await response.clone().json().catch(() => null);
    const intent = response.ok ? data : data?.error?.payment_intent;
    const safeEnum = (value: unknown) => typeof value === "string" && /^[a-z_]{1,70}$/.test(value) ? value : null;
    status("stripe_payment_response", { operation: path.endsWith("/confirm") ? "confirm" : "create", http: response.status, intent_present: !!intent, status: safeEnum(intent?.status), error_code: safeEnum(data?.error?.code), error_type: safeEnum(data?.error?.type), error_param: safeEnum(data?.error?.param) });
    if (intent || response.ok) {
      permit(intent && typeof intent.id === "string" && intent.livemode === false && customerIds.has(intent.customer) && intent.amount === 14900 && intent.currency === "usd", "failure_intent_not_owned_test_object");
      // Only the explicit declined-card replacement may pay its SAME test PI.
      // Authentication fixture never has a challenge bypass or paid allowance.
      permit(!["succeeded", "processing", "requires_capture"].includes(intent.status) || (replacingDeclinedCard && intent.id === allowedPaidIntent && intent.status === "succeeded" && replacementCards.has(intent.payment_method)), "failure_fixture_unexpectedly_paid");
      intentIds.add(intent.id);
    }
  }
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
      if (path === "/v1/payment_methods") {
        permit(replacingDeclinedCard && typeof data.id === "string" && data.id.startsWith("pm_") && data.customer === null && data.type === "card" && data.card?.last4 === "4242" && data.allow_redisplay === "always", "replacement_create_response_invalid");
        replacementCards.add(data.id);
      }
      if (path === `/v1/payment_methods/${TEST_METHOD[failureProfile]}/attach` || (/^\/v1\/payment_methods\/[^/]+\/attach$/.test(path) && replacementCards.has(path.split("/")[3]))) {
        permit(customerIds.has(data.customer) && typeof data.id === "string" && data.id !== TEST_METHOD[failureProfile] && data.id !== "pm_card_visa" && /^[0-9]{4}$/.test(String(data.card?.last4 ?? "")), "test_card_not_attached");
        paymentMethods.add(data.id);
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
  const data = await result.json() as Row;
  if (!result.ok) {
    const safe = (value: unknown) => typeof value === "string" && /^[a-z_]{1,70}$/.test(value) ? value : null;
    status("stripe_request_failed", { at: activeStep, http: result.status, code: safe(data?.error?.code), type: safe(data?.error?.type), param: safe(data?.error?.param) });
  }
  ensure(result.ok, `stripe_http_${result.status}`);
  return data;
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
  activeStep = `attach_failure_card_${failureProfile}`;
  // Documented Stripe test fixtures attached only to a NEW synthetic customer.
  // This deliberately seeds the saved-card precondition; it does NOT test the
  // browser Checkout or SetupIntent authentication experience.
  const pm = await stripe(`/payment_methods/${TEST_METHOD[failureProfile]}/attach`, { customer });
  const confirmed = await stripe(`/payment_methods/${pm.id}`);
  ensure(confirmed.livemode === false && confirmed.customer === customer && confirmed.card?.last4 === pm.card?.last4, "saved_card_ownership_failed");
  const saved = await call("card_confirm", cardStatus, { bt: fixture.bt, action: "confirm_card" });
  ensure(saved.body.card_last4 === pm.card.last4, "card_not_confirmed");
  const cardView = await call("card_status_read", cardStatus, undefined, { query: { bt: fixture.bt } });
  ensure(cardView.body.booking?.card_state === "card_ready" && cardView.body.booking?.card_confirmed === "1", "card_status_not_saved");
  ensure(paymentCreates === before, "booking_charged_unexpectedly");
  status("real_test_card_saved_no_charge", { ok: true, checkout_ui: "not_exercised" });
  return { ...fixture, customer, pm: pm.id as string };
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
  status("email_isolation", { ok: true, actual_provider_sends: 0, mode: "local_sink_only" });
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
  for (const profile of ["authentication", "decline"] as const) {
    failureProfile = profile;
    const fixture = await publish(profile, cleanerId);
    const baselineIntents = intentIds.size;
    const baselineCreates = paymentCreates;
    const baselineConfirms = paymentConfirms;
    const safeResponse = (phase: string, response: Row, expectedIntent?: string) => status(`${profile}_${phase}_response`, {
      http: response.code,
      error: typeof response.body.error === "string" && /^[a-z_]{1,70}$/.test(response.body.error) ? response.body.error : null,
      state: typeof response.body.state === "string" && /^[a-z_]{1,70}$/.test(response.body.state) ? response.body.state : null,
      paid: response.body.paid === true,
      has_client_secret: typeof response.body.client_secret === "string",
      has_test_publishable_key: response.body.publishable_key?.startsWith("pk_test_") === true,
      has_confirmation_method: typeof response.body.confirmation_method_id === "string",
      confirmation_method_matches_saved: response.body.confirmation_method_id === fixture.pm,
      same_intent: expectedIntent && typeof response.body.payment_intent === "string" ? response.body.payment_intent === expectedIntent : null,
      create_requests: paymentCreates - baselineCreates,
      confirm_requests: paymentConfirms - baselineConfirms,
    });
    const expectedError = profile === "authentication" ? "payment_requires_action" : "payment_failed";
    const payload = { bt: fixture.bt, action: "approve", seen_publication_id: fixture.publication };
    const first = await call(`${profile}_first_approval`, report, payload, { allowError: true });
    safeResponse("first", first);
    ensure(first.code === 402 && first.body.error === expectedError && first.body.state === "payment_issue", "unexpected_failure_response");
    if (profile === "authentication") {
      ensure(typeof first.body.client_secret === "string" && first.body.client_secret.length > 15 && first.body.publishable_key?.startsWith("pk_test_") && intentIds.has(first.body.payment_intent), "authentication_handoff_missing");
    }
    ensure(intentIds.size === baselineIntents + 1, "first_failure_intent_count_mismatch");
    const failedRow = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
    const piId = failedRow.payment_intent_id;
    ensure(intentIds.has(piId) && failedRow.status !== "paid", "failed_intent_not_persisted");
    const refresh = await call(`${profile}_report_refresh`, report, undefined, { query: { bt: fixture.bt } });
    safeResponse("report_refresh", refresh, piId);
    ensure(refresh.body.state === "payment_issue" && refresh.body.paid === false, "failed_report_refresh_mismatch");
    const visitRefresh = await call(`${profile}_visit_refresh`, visit, undefined, { query: { bt: fixture.bt } });
    safeResponse("visit_refresh", visitRefresh, piId);
    ensure(visitRefresh.body.state === "payment_issue", "failed_visit_refresh_mismatch");
    const repeated = await call(`${profile}_repeat_approval`, report, payload, { allowError: true });
    safeResponse("repeat", repeated, piId);
    ensure(repeated.code === 402 && repeated.body.error === expectedError && repeated.body.state === "payment_issue", "repeat_failure_response_mismatch");
    if (profile === "authentication") {
      ensure(repeated.body.payment_intent === piId && repeated.body.client_secret === first.body.client_secret && repeated.body.publishable_key?.startsWith("pk_test_") && repeated.body.confirmation_method_id === fixture.pm, "repeat_authentication_handoff_missing");
      ensure(paymentConfirms === baselineConfirms, "same_card_authentication_server_reconfirmed");
      const failures = await db(`gh_events?booking_id=eq.${fixture.bid}&event=eq.payment_failed&select=id`);
      ensure(failures.length === 0, "authentication_wrongly_recorded_as_decline");
    }
    const finalRow = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
    ensure(finalRow.payment_intent_id === piId && finalRow.status !== "paid" && intentIds.size === baselineIntents + 1, "repeat_created_extra_intent");
    const payment = await stripe(`/payment_intents/${piId}`);
    ensure(payment.livemode === false && payment.customer === fixture.customer && payment.amount === 14900 && payment.status !== "succeeded" && payment.status !== "processing", "failed_payment_not_verified");
    const all = await stripe(`/payment_intents?${new URLSearchParams({ customer: fixture.customer, limit: "100" })}`);
    ensure(all.has_more === false && Array.isArray(all.data) && all.data.length === 1 && all.data[0].id === piId, "customer_has_extra_payment_intent");
    status(`${profile}_response_repeat_refresh`, { ok: true, http: 402, response: expectedError, report_state: "payment_issue", visit_state: visitRefresh.body.state, stripe_status: payment.status, unique_test_intents: 1, create_requests: paymentCreates - baselineCreates, succeeded: false, browser_challenge: "not_exercised" });
    if (profile === "decline") {
      replacingDeclinedCard = true;
      allowedPaidIntent = piId;
      replacementCustomer = fixture.customer;
      activeStep = "decline_create_replacement";
      // Synthetic saved-card consent precondition; this is not a browser/card UI test.
      // Official API: create an owned PaymentMethod from the Stripe test token,
      // then attach that newly created object. Do not attach global pm_card_visa.
      const replacement = await stripe("/payment_methods", { type: "card", "card[token]": "tok_visa", allow_redisplay: "always" });
      activeStep = "decline_attach_created_replacement";
      await stripe(`/payment_methods/${replacement.id}/attach`, { customer: fixture.customer });
      const replacementRead = await stripe(`/payment_methods/${replacement.id}`);
      ensure(replacementRead.livemode === false && replacementRead.customer === fixture.customer && replacementRead.allow_redisplay === "always", "replacement_card_not_owned_or_selectable");
      await call("decline_select_replacement", cardStatus, { bt: fixture.bt, action: "confirm_card", payment_method_id: replacement.id });
      const recovered = await call("decline_replacement_approval", report, payload, { allowError: true });
      safeResponse("replacement", recovered, piId);
      ensure(recovered.code === 200 && recovered.body.ok === true && recovered.body.paid === true, "replacement_payment_not_successful");
      const paidRow = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
      ensure(paidRow.status === "paid" && paidRow.payment_intent_id === piId, "replacement_changed_intent_or_row_not_paid");
      const actual = await stripe(`/payment_intents/${piId}`);
      ensure(actual.livemode === false && actual.status === "succeeded" && actual.payment_method === replacement.id, "replacement_stripe_payment_not_verified");
      const confirmsAfterPaid = paymentConfirms, createsAfterPaid = paymentCreates, emailsAfterPaid = emails.length;
      const paidRepeat = await call("decline_paid_repeat", report, payload, { allowError: true });
      safeResponse("paid_repeat", paidRepeat, piId);
      ensure((paidRepeat.code === 200 && paidRepeat.body.ok === true && paidRepeat.body.paid === true) || (paidRepeat.code === 409 && paidRepeat.body.error === "already_paid"), "paid_repeat_not_idempotent_response");
      ensure(paymentConfirms === confirmsAfterPaid && paymentCreates === createsAfterPaid && emails.length === emailsAfterPaid, "paid_repeat_not_idempotent");
      const paidRefresh = await call("decline_paid_report_refresh", report, undefined, { query: { bt: fixture.bt } });
      const paidVisit = await call("decline_paid_visit_refresh", visit, undefined, { query: { bt: fixture.bt } });
      ensure(paidRefresh.body.paid === true && paidVisit.body.state === "paid", "paid_refresh_mismatch");
      const allAfter = await stripe(`/payment_intents?${new URLSearchParams({ customer: fixture.customer, limit: "100" })}`);
      ensure(allAfter.has_more === false && allAfter.data?.length === 1 && allAfter.data[0].id === piId && intentIds.size === baselineIntents + 1, "replacement_created_extra_intent");
      status("decline_replacement_complete", { ok: true, same_intent: true, unique_test_intents: 1, paid: true, amount_cents: 14900, paid_repeat_extra_confirm: false, paid_repeat_extra_email: false });
      replacingDeclinedCard = false;
      allowedPaidIntent = "";
      replacementCustomer = "";
      continue;
    }
    // Keep this deliberately unpaid synthetic report blocked against future
    // automatic attempts. Only the new fixture is touched; all emails are sink.
    await call(`${profile}_test_complete_hold`, report, { bt: fixture.bt, action: "issue", issue_request_id: randomUUID(), reason: "Synthetic readiness test complete. Do not charge or contact.", room: "Kitchen" });
    const held = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=issue_open,issue_ever`))[0];
    ensure(held.issue_open === true && held.issue_ever === true, "failed_fixture_not_held");
  }
  await call("deactivate_synthetic_cleaner", ownerAction, { action: "roster_update", cleaner_id: cleanerId, active: false }, { owner: true });
  const rosterAfter = await db(`gh_cleaners?id=eq.${cleanerId}&select=active`);
  ensure(rosterAfter.length === 1 && rosterAfter[0].active === false, "failure_cleaner_still_active");
  ensure(!denied, "network_guard_denied");
  status("failure_scenarios_complete", { ok: true, new_bookings: bookingIds.size, new_test_customers: customerIds.size, unique_test_intents: intentIds.size, paid_test_intents: 1, unpaid_held_test_intents: 1, photos: storagePaths.size, emails_intercepted: emails.length, actual_emails: 0, real_provider_requests: realRequests, records_deleted: 0, cleaner_active: false, browser_3ds_challenge: "not_exercised" });
}

try { await main(); }
catch (error) {
  // Leave failed synthetic reports charge-blocked. Never touch an old row.
  const failureStep = activeStep, failure = error instanceof SafeFailure ? error.code : "unexpected_error_redacted";
  let heldUnpaidVisits = 0, inactiveCleaners = 0, cleanupErrors = 0;
  if (safeToMutate && !denied) {
    for (const id of visitIds) {
      try {
        const held = await db(`gh_visits?id=eq.${id}&status=not.in.(paid,cancelled,refunded)`, { issue_open: true, issue_ever: true });
        heldUnpaidVisits += held.filter(row => row.is_test === true && row.issue_open === true && row.issue_ever === true).length;
      } catch { cleanupErrors++; }
    }
    for (const id of cleanerIds) {
      try {
        const deactivated = await db(`gh_cleaners?id=eq.${id}`, { active: false });
        inactiveCleaners += deactivated.filter(row => row.active === false).length;
      } catch { cleanupErrors++; }
    }
  }
  status("failure_cleanup", { held_unpaid_visits: heldUnpaidVisits, inactive_cleaners: inactiveCleaners, cleanup_errors: cleanupErrors, old_records_touched: 0 });
  status("failed", { ok: false, at: failureStep, code: failure, denied: denied || undefined, new_bookings: bookingIds.size, new_visits: visitIds.size, test_payment_requests: paymentCreates, emails_intercepted: emails.length, records_deleted: 0 });
  process.exitCode = 1;
}
