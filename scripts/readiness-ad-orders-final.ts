/** TEMPORARY PREVIEW-BUILD RUNNER. Never merge into main or expose as an API.
 * AUTHORIZED ONE-RUN CHECK: two Standard ad orders; repeat SQL not applied.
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
// Root authorized this frozen runner once on aac3755f, exact TEST project only.
const DELIVERY_READY = true;
// Set only after the reviewed migration has actually been applied to gatehouse-test.
const REPEAT_RPC_AVAILABLE = false;
const AD_CASES = [
  { label: "onetime", frequency: "onetime", amountCents: 21900, requestedDaysAhead: 10 },
  { label: "biweekly", frequency: "every2weeks", amountCents: 18900, requestedDaysAhead: 1 },
] as const;
const amountByBooking = new Map<string, number>();
const expectedPrice = (bookingId: string) => amountByBooking.get(bookingId) ?? 0;
const run = `readiness-${Date.now()}-${randomUUID().slice(0, 8)}`;
const bookingIds = new Set<string>(), visitIds = new Set<string>(), customerIds = new Set<string>();
const cleanerIds = new Set<string>(), paymentMethods = new Set<string>(), intentIds = new Set<string>();
const createdCardCustomers = new Map<string, string>(), sessionIds = new Set<string>(), storagePaths = new Set<string>();
let cardCustomer = "";
const createdByBooking = new Map<string, string>();
const repeatScopes = new Map<string, { bookingId: string; email: string; publication: string }>();
// Message bodies stay in this process only: assertions may inspect them,
// but no private URL, recipient, token or full body is printed or persisted.
const emails: Array<{ id: string; key: string; to: string[]; subject: string; text: string; html: string }> = [];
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
    const record = { id: randomUUID(), key, to: [body.to].flat().filter((value): value is string => typeof value === "string"), subject: typeof body.subject === "string" ? body.subject : "", text: typeof body.text === "string" ? body.text : "", html: typeof body.html === "string" ? body.html : "" };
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
  if (url.origin === TEST_DB && path === "/rest/v1/rpc/gh_same_cleaner_request") {
    const body = parseBody();
    const scope = repeatScopes.get(body.p_visit_id);
    permit(REPEAT_RPC_AVAILABLE && method === "POST" && scope && visitIds.has(body.p_visit_id) && body.p_booking_id === scope.bookingId && body.p_email === scope.email && body.p_publication === scope.publication && ["view_report", "request_same_cleaner"].includes(body.p_action) && Object.keys(body).every(key => ["p_action", "p_visit_id", "p_booking_id", "p_email", "p_publication"].includes(key)), "same_cleaner_rpc_not_owned");
  } else if (url.origin === TEST_DB && path.startsWith("/rest/v1/")) {
    const table = path.slice("/rest/v1/".length);
    permit(["gh_visits", "gh_events", "gh_photos", "gh_visit_access", "gh_cleaners"].includes(table), "db_table_denied");
    if (method === "POST") {
      const body = parseBody();
      if (table === "gh_visits") {
        permit(bookingIds.has(body.booking_id) && String(body.client_email).endsWith("@example.test"), "visit_create_not_owned");
        permit(body.client_name?.startsWith(run) && body.amount_cents === expectedPrice(body.booking_id), "visit_fixture_or_price_changed");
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
      if (body.amount_cents != null) {
        const bidFilter = url.searchParams.get("booking_id")?.slice(3);
        const visitFilter = url.searchParams.get("id")?.slice(3) ?? url.searchParams.get("visit_id")?.slice(3);
        const bid = bidFilter ?? [...createdByBooking].find(([, visit]) => visit === visitFilter)?.[0] ?? "";
        permit(body.amount_cents === expectedPrice(bid) && expectedPrice(bid) > 0, "price_mutation_denied");
      }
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
        permit(customerIds.has(cardCustomer) && params.get("type") === "card" && params.get("card[token]") === "tok_visa" && params.get("allow_redisplay") === "always" && [...params.keys()].every(key => ["type", "card[token]", "allow_redisplay"].includes(key)), "test_card_create_not_owned_token");
      } else if (/^\/v1\/payment_methods\/[^/]+\/attach$/.test(path)) {
        const expectedCustomer = createdCardCustomers.get(path.split("/")[3]);
        permit(expectedCustomer && customerIds.has(expectedCustomer) && params.get("customer") === expectedCustomer && [...params.keys()].every(key => key === "customer"), "test_card_attach_not_owned");
      } else if (path === "/v1/payment_intents") {
        permit(customerIds.has(params.get("customer") ?? "") && paymentMethods.has(params.get("payment_method") ?? ""), "charge_not_owned");
        permit(params.get("amount") === String(expectedPrice(params.get("metadata[gh_booking_id]") ?? "")) && params.get("currency") === "usd" && bookingIds.has(params.get("metadata[gh_booking_id]") ?? ""), "unexpected_test_charge");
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
      if (path === "/v1/payment_methods") {
        permit(customerIds.has(cardCustomer) && typeof data.id === "string" && data.id.startsWith("pm_") && data.customer === null && data.type === "card" && data.card?.last4 === "4242" && data.allow_redisplay === "always", "created_test_card_invalid");
        createdCardCustomers.set(data.id, cardCustomer);
      }
      if (/^\/v1\/payment_methods\/[^/]+\/attach$/.test(path)) {
        permit(data.id === path.split("/")[3] && data.customer === createdCardCustomers.get(data.id) && data.card?.last4 === "4242" && data.allow_redisplay === "always", "attached_test_card_invalid");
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

function verifyResponseSummary(phase: string, body: Row, fixture: { frequency: string; amountCents: number }) {
  ensure(body.booking?.frequency === fixture.frequency, `${phase}_response_frequency_mismatch`);
  const amount = typeof body.amount_cents === "number" ? body.amount_cents : Math.round(Number(String(body.booking?.first ?? "").replace(/[$,]/g, "")) * 100);
  ensure(amount === fixture.amountCents, `${phase}_response_amount_mismatch`);
  return { frequency: body.booking.frequency as string, amount_cents: amount };
}
function verifyClientEmail(kind: "confirmation" | "report" | "receipt", fixture: { email: string; frequency: string; amountCents: number }) {
  const subject = kind === "confirmation" ? /^Your cleaning is confirmed/ : kind === "report" ? /^Your cleaning report is ready$/ : /^Your Gatehouse receipt/;
  const matches = emails.filter(email => email.to.includes(fixture.email) && subject.test(email.subject));
  ensure(matches.length === 1, `${kind}_email_not_exactly_once`);
  const message = matches[0];
  const label = fixture.frequency === "onetime" ? "One-time" : "Every other week";
  const otherLabel = fixture.frequency === "onetime" ? "Every other week" : "One-time";
  const dollars = String(fixture.amountCents / 100);
  const amount = new RegExp("\\$" + dollars.replace(".", "\\.") + "(?:\\.00)?(?![0-9.])");
  ensure(message.text && amount.test(message.text) && message.text.includes(label) && !message.text.includes(otherLabel), `${kind}_email_text_price_or_frequency_mismatch`);
  if (kind !== "receipt") ensure(message.html && amount.test(message.html) && message.html.includes(label) && !message.html.includes(otherLabel), `${kind}_email_html_price_or_frequency_mismatch`);
  return { exact_once: true, amount_verified: true, frequency_verified: true, text_verified: true, html_verified: kind !== "receipt" };
}

async function createFixture(label: string) {
  const config = AD_CASES.find(item => item.label === label);
  ensure(config, "unknown_ad_fixture");
  const requestedDate = new Date(`${todayNY()}T12:00:00Z`); requestedDate.setUTCDate(requestedDate.getUTCDate() + config.requestedDaysAhead);
  const request = randomUUID(), bid = bidFromRequestId(request);
  bookingIds.add(bid);
  amountByBooking.set(bid, config.amountCents);
  const email = `${run}-${label}@example.test`;
  const payload = {
    request_id: request, website: "", name: `${run} ${label}`, phone: "7705550100", email,
    service: "Standard", date: requestedDate.toISOString().slice(0, 10), time: "morning",
    message: "3 BR · 2 full BA · ZIP 30518", notes: "SYNTHETIC READINESS TEST. Do not schedule or contact.",
    bedrooms: "3", bathrooms: "2", half_baths: "0", zip: "30518", address: "123 Example St", city: "Sugar Hill", state: "GA",
    entry_method: "home", price: String(config.amountCents / 100), reviewed_price_cents: config.amountCents, frequency: config.frequency, recurring: config.frequency === "every2weeks" ? String(config.amountCents / 100) : "", service_key: "standard", cleaned_recently: true,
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
  ensure(row?.is_test === true && row?.amount_cents === config.amountCents, "stored_booking_mismatch");
  status(`${label}_request_and_repeat`, { ok: true, price_cents: row.amount_cents, is_test: true });
  return { bid, bt: created.body.bt as string, email, visitId: row.id as string, amountCents: config.amountCents, frequency: config.frequency };
}
async function saveCard(fixture: Awaited<ReturnType<typeof createFixture>>) {
  const before = paymentCreates;
  const setupPayload = { bt: fixture.bt, request_id: randomUUID() };
  await call("checkout_setup", checkout, setupPayload);
  await call("checkout_repeat", checkout, setupPayload);
  const row = (await db(`gh_visits?booking_id=eq.${fixture.bid}&select=*`))[0];
  const customer = row?.stripe_customer_id;
  ensure(customerIds.has(customer), "new_customer_missing");
  cardCustomer = customer;
  activeStep = fixture.frequency + "_create_test_visa";
  // This exact token-create + attach-new-ID path passed the preceding real
  // Stripe TEST recovery run. It seeds a card precondition, not Checkout UI.
  const createdCard = await stripe("/payment_methods", { type: "card", "card[token]": "tok_visa", allow_redisplay: "always" });
  activeStep = fixture.frequency + "_attach_owned_test_visa";
  await stripe(`/payment_methods/${createdCard.id}/attach`, { customer });
  const pm = await stripe(`/payment_methods/${createdCard.id}`);
  ensure(pm.livemode === false && pm.customer === customer && pm.card?.last4 === "4242" && pm.allow_redisplay === "always", "saved_card_ownership_failed");
  cardCustomer = "";
  const saved = await call("card_confirm", cardStatus, { bt: fixture.bt, action: "confirm_card", payment_method_id: pm.id });
  ensure(saved.body.card_last4 === "4242", "card_not_confirmed");
  const cardView = await call("card_status_read", cardStatus, undefined, { query: { bt: fixture.bt } });
  ensure(cardView.body.booking?.card_state === "card_ready" && cardView.body.booking?.card_confirmed === "1", "card_status_not_saved");
  const summary = verifyResponseSummary("card_status", cardView.body, fixture);
  const pending = await call("pending_visit_status", visit, undefined, { query: { bt: fixture.bt } });
  verifyResponseSummary("pending_visit", pending.body, fixture);
  ensure(pending.body.state === "awaiting_confirmation", "saved_card_wrongly_confirms_visit");
  const hasUsefulDeadline = fixture.frequency === "onetime";
  ensure(Boolean(cardView.body.booking?.confirm_by) === hasUsefulDeadline && Boolean(pending.body.confirm_by) === hasUsefulDeadline, "pending_deadline_outside_useful_window");
  ensure(cardView.body.booking?.confirm_by === pending.body.confirm_by, "pending_deadline_disagrees_between_surfaces");
  ensure(paymentCreates === before, "booking_charged_unexpectedly");
  status("real_test_card_saved_no_charge", { ok: true, ...summary, remains_pending: true, useful_deadline_present: Boolean(pending.body.confirm_by), checkout_ui: "not_exercised" });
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
  ensure(!view.body.confirm_by, "confirmed_visit_keeps_pending_deadline");
  verifyResponseSummary("confirmed_visit", view.body, fixture);
  verifyClientEmail("confirmation", fixture);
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
  const reportSummary = verifyResponseSummary("report", reportView.body, fixture);
  verifyClientEmail("report", fixture);
  if (REPEAT_RPC_AVAILABLE) ensure(reportView.body.report_visit_id === fixture.visitId, "report_visit_identity_mismatch");
  repeatScopes.set(fixture.visitId, { bookingId: fixture.bid, email: fixture.email, publication: reportView.body.publication_id });
  status(`${label}_confirmed_photos_report`, { ok: true, ...reportSummary, after_photos: checklist.rooms.length, confirmation_email_verified: true, report_email_verified: true, email: "intercepted" });
  return { ...fixture, publication: reportView.body.publication_id as string };
}


// Point-4 contract supplied by the delivery agent; run separately from the two
// payment paths so an unavailable migration never obscures their outcomes.
async function verifySameCleanerRequestAndDuplicate(fixture: Awaited<ReturnType<typeof publish>>, cleanerId: string) {
  ensure(REPEAT_RPC_AVAILABLE, "repeat_migration_not_verified");
  const before = (await db("gh_visits?id=eq." + fixture.visitId + "&select=*"))[0];
  ensure(before?.status === "paid" && before.cleaner_id === cleanerId && before.same_cleaner_requested_at == null, "same_cleaner_source_not_eligible");
  const createsBefore = paymentCreates, emailsBefore = emails.length, visitsBefore = visitIds.size;
  const identity = { bt: fixture.bt, visit_id: fixture.visitId, seen_publication_id: fixture.publication };
  const viewed = await call(fixture.frequency + "_view_report", report, { ...identity, action: "view_report" });
  ensure(viewed.body.same_cleaner === "available", "same_cleaner_not_available_after_view");
  const requested = await call(fixture.frequency + "_request_same_cleaner", report, { ...identity, action: "request_same_cleaner" });
  ensure(requested.body.same_cleaner === "requested", "same_cleaner_request_not_saved");
  const first = (await db("gh_visits?id=eq." + fixture.visitId + "&select=viewed_report_publication,same_cleaner_requested_at,same_cleaner_reviewed_at,status,payment_intent_id"))[0];
  ensure(first?.same_cleaner_requested_at && first.same_cleaner_reviewed_at == null && first.viewed_report_publication, "same_cleaner_persistence_missing");
  ensure(new Date(first.viewed_report_publication).getTime() === new Date(fixture.publication).getTime(), "view_not_bound_to_current_report");
  const repeated = await call(fixture.frequency + "_request_same_cleaner_repeat", report, { ...identity, action: "request_same_cleaner" });
  ensure(repeated.body.same_cleaner === "requested", "same_cleaner_duplicate_response_changed");
  const after = (await db("gh_visits?id=eq." + fixture.visitId + "&select=viewed_report_publication,same_cleaner_requested_at,same_cleaner_reviewed_at,status,payment_intent_id"))[0];
  ensure(JSON.stringify(after) === JSON.stringify(first), "same_cleaner_duplicate_mutated_request");
  ensure(after.status === "paid" && after.payment_intent_id === before.payment_intent_id && paymentCreates === createsBefore && visitIds.size === visitsBefore && emails.length === emailsBefore, "same_cleaner_request_changed_payment_or_created_extra_work");
  status(fixture.frequency + "_same_cleaner_request_duplicate", { ok: true, request_timestamp_stable: true, pending_owner_review: true, extra_payments: 0, extra_visits: 0, emails: 0 });
}
async function main() {
  ensure(DELIVERY_READY, "draft_waiting_for_reviewed_delivery_and_schema");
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
  status("email_and_ads_isolation", { ok: true, actual_email_sends: 0, actual_ads_requests: 0, mode: "local_email_sink_and_ads_denied" });
  if (process.env.READINESS_PREFLIGHT_ONLY === "1") {
    status("preflight_complete", { ok: true, stripe_mutations_allowed: enabledHooks.length === 0 && destinationsKnown && enabledDestinations.length === 0, real_customer_messages: 0, database_mutations: 0, stripe_mutations: 0 });
    return;
  }
  ensure(enabledHooks.length === 0, "enabled_external_webhook_requires_isolation");
  ensure(destinationsKnown && enabledDestinations.length === 0, "event_destination_requires_isolation");
  safeToMutate = true;
  status("preflight", { ok: true, run, stripe_livemode: false, database: "gatehouse-test", sms: "disabled", email: "local_sink", external_webhooks: "none_enabled" });

  const roster = await call("create_synthetic_cleaner", ownerAction, { action: "roster_add", cleaner_name: run + " Cleaner", cleaner_phone: "7705550101", active: true }, { owner: true });
  ensure(cleanerIds.has(roster.body.cleaner?.id), "synthetic_cleaner_missing");
  const cleanerId = roster.body.cleaner.id as string;
  const paidFixtures: Array<Awaited<ReturnType<typeof publish>>> = [];
  for (const config of AD_CASES) {
    const fixture = await publish(config.label, cleanerId);
    const initialCreates = paymentCreates, initialIntents = intentIds.size;
    const payload = { bt: fixture.bt, action: "approve", seen_publication_id: fixture.publication };
    const paid = await call(config.label + "_approve", report, payload);
    ensure(paid.body.state === "paid" && paymentCreates === initialCreates + 1, "payment_not_paid_once");
    verifyResponseSummary("paid_report", paid.body, fixture);
    ensure(paid.body.receipt_sent === true, "paid_receipt_not_recorded");
    verifyClientEmail("receipt", fixture);
    const row = (await db("gh_visits?booking_id=eq." + fixture.bid + "&select=*"))[0];
    ensure(row?.is_test === true && row.status === "paid" && row.amount_cents === config.amountCents && intentIds.has(row.payment_intent_id), "paid_row_mismatch");
    const intent = await stripe("/payment_intents/" + row.payment_intent_id);
    ensure(intent.livemode === false && intent.status === "succeeded" && intent.customer === fixture.customer && intent.amount === config.amountCents, "test_payment_not_verified");
    const emailCount = emails.length;
    const repeated = await call(config.label + "_approve_repeat", report, payload, { allowError: true });
    ensure(repeated.code === 409 && repeated.body.error === "already_paid" && paymentCreates === initialCreates + 1 && intentIds.size === initialIntents + 1 && emails.length === emailCount, "paid_repeat_not_idempotent");
    const refreshed = await call(config.label + "_paid_refresh", visit, undefined, { query: { bt: fixture.bt } });
    ensure(refreshed.body.state === "paid", "paid_refresh_mismatch");
    const verified = verifyResponseSummary("paid_visit_refresh", refreshed.body, fixture);
    const payments = await stripe("/payment_intents?" + new URLSearchParams({ customer: fixture.customer, limit: "100" }));
    ensure(payments.has_more === false && payments.data?.length === 1 && payments.data[0].id === row.payment_intent_id, "extra_test_payment");
    status(config.label + "_report_paid_duplicate_refresh", { ok: true, service: "Standard", bedrooms: 3, full_baths: 2, ...verified, stripe_amount_cents: intent.amount, stripe_livemode: intent.livemode, unique_intents: 1, confirmation_email_verified: true, report_email_verified: true, receipt_email_verified: true, email: "local_sink" });
    paidFixtures.push(fixture);
  }
  if (REPEAT_RPC_AVAILABLE) {
    for (const fixture of paidFixtures) await verifySameCleanerRequestAndDuplicate(fixture, cleanerId);
  } else {
    status("same_cleaner_remote_not_exercised", { ok: false, reason: "reviewed_migration_not_applied_to_test_database", payment_paths_verified: 2, separate_local_postgresql_check_required: true });
  }
  await call("deactivate_synthetic_cleaner", ownerAction, { action: "roster_update", cleaner_id: cleanerId, active: false }, { owner: true });
  const inactive = await db("gh_cleaners?id=eq." + cleanerId + "&select=active");
  ensure(inactive.length === 1 && inactive[0].active === false && !denied, "final_cleanup_not_verified");
  status("ad_orders_complete", { ok: true, new_orders: bookingIds.size, test_payments: intentIds.size, photos: storagePaths.size, same_cleaner_remote_verified: REPEAT_RPC_AVAILABLE, same_cleaner_requests: REPEAT_RPC_AVAILABLE ? 2 : 0, messages_sent: 0, ads_requests: 0, records_deleted: 0 });
}

try { await main(); }
catch (error) {
  const failureStep = activeStep, failure = error instanceof SafeFailure ? error.code : "unexpected_error_redacted";
  let held = 0, inactive = 0, cleanupErrors = 0;
  if (safeToMutate && !denied) {
    for (const id of visitIds) {
      try {
        const rows = await db("gh_visits?id=eq." + id + "&status=not.in.(paid,cancelled,refunded)", { issue_open: true, issue_ever: true });
        held += rows.filter(row => row.issue_open === true && row.issue_ever === true).length;
      } catch { cleanupErrors++; }
    }
    for (const id of cleanerIds) {
      try { inactive += (await db("gh_cleaners?id=eq." + id, { active: false })).filter(row => row.active === false).length; }
      catch { cleanupErrors++; }
    }
  }
  status("failed", { ok: false, at: failureStep, code: failure, denied: denied || undefined, new_orders: bookingIds.size, test_payment_requests: paymentCreates, held_unpaid: held, inactive_cleaners: inactive, cleanup_errors: cleanupErrors, actual_email_sends: 0, actual_ads_requests: 0, records_deleted: 0 });
  process.exitCode = 1;
}
