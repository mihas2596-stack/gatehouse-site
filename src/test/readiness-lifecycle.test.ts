// @vitest-environment node
// Real application handlers, one persistent in-memory provider fixture.
// No network fallback: Stripe, PostgREST, Storage and Resend are simulated.
// This validates transitions across handlers, NOT deployed integrations.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import book from "../../api/send-contact-email";
import checkout, { signBooking } from "../../api/create-checkout-session";
import cardStatus from "../../api/card-status";
import ownerAction from "../../api/booking-action";
import cleaner from "../../api/cleaner";
import report from "../../api/report";
import visit from "../../api/visit";
import autoCharge from "../../api/auto-charge";

type Row = Record<string, unknown> & {
  metadata?: Record<string, string>; detail?: Record<string, unknown>;
  booking?: { frequency?: string; first?: string };
  text?: string; subject?: string; idem?: string; report_sent_at?: string;
  id?: string | number; booking_id?: string; url?: string; upload_url?: string;
};
const ORIGIN = "https://www.gatehousehomecleaning.com";
const TODAY = "2026-12-04T15:00:00.000Z";
const VISIT_DATE = "2026-12-05";
const JSON_COPY = (value: unknown) => JSON.parse(JSON.stringify(value));
let tables: Record<string, Row[]>;
let customers: Row[], sessions: Row[], intents: Row[], emails: Row[];
let unknownRequests: string[], uploads: Set<string>;
let cardsSaved: boolean, failReportEmail: boolean;
let paymentOutcome: "succeeded" | "requires_action" | "requires_payment_method";
let seq = 0;

function reply(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function splitTopLevel(text: string) {
  let depth = 0, start = 0;
  const result: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    if (text[i] === ")") depth--;
    if (text[i] === "," && depth === 0) { result.push(text.slice(start, i)); start = i + 1; }
  }
  result.push(text.slice(start));
  return result;
}
function matches(row: Row, key: string, condition: string): boolean {
  if (key === "or" || key === "and") {
    const checks = splitTopLevel(condition.slice(1, -1)).map(part => {
      const dot = part.indexOf(".");
      return matches(row, part.slice(0, dot), part.slice(dot + 1));
    });
    return key === "or" ? checks.some(Boolean) : checks.every(Boolean);
  }
  let value = key.includes("->>") ? row[key.split("->>")[0]]?.[key.split("->>")[1]] : row[key];
  if (key.startsWith("gh_visits.")) {
    const parent = tables.gh_visits.find(v => v.id === row.visit_id);
    value = parent?.[key.slice("gh_visits.".length)];
  }
  if (condition.startsWith("not.")) return !matches(row, key, condition.slice(4));
  if (condition === "is.null") return value == null;
  if (condition === "is.true") return value === true;
  if (condition === "is.false") return value === false;
  const dot = condition.indexOf(".");
  const op = condition.slice(0, dot), rhs = condition.slice(dot + 1);
  if (op === "eq") return value != null && String(value) === rhs;
  if (op === "neq") return value != null && String(value) !== rhs;
  if (op === "in") return rhs.slice(1, -1).split(",").includes(String(value));
  if (op === "gt") return value != null && String(value) > rhs;
  if (op === "gte") return value != null && String(value) >= rhs;
  if (op === "lt") return value != null && String(value) < rhs;
  if (op === "lte") return value != null && String(value) <= rhs;
  throw new Error(`Unsupported fixture predicate: ${key}=${condition}`);
}
function select(rows: Row[], url: URL): Row[] {
  let result = rows.filter(row => [...url.searchParams].every(([key, condition]) =>
    ["select", "order", "limit", "offset", "on_conflict"].includes(key) || matches(row, key, condition)));
  const order = url.searchParams.get("order");
  if (order) {
    const fields = order.split(",");
    result = [...result].sort((a, b) => {
      for (const field of fields) {
        const [key, direction] = field.split(".");
        const delta = String(a[key] ?? "").localeCompare(String(b[key] ?? ""), undefined, { numeric: true });
        if (delta) return direction === "desc" ? -delta : delta;
      }
      return 0;
    });
  }
  const offset = Number(url.searchParams.get("offset") ?? 0);
  return result.slice(offset, offset + Number(url.searchParams.get("limit") ?? result.length));
}
function patchMeta(target: Row, params: URLSearchParams) {
  target.metadata ??= {};
  for (const [key, value] of params) {
    const meta = /^metadata\[(.+)\]$/.exec(key);
    if (meta) target.metadata[meta[1]] = value;
  }
  if (params.has("invoice_settings[default_payment_method]")) target.invoice_settings = { default_payment_method: params.get("invoice_settings[default_payment_method]") };
}
const card = () => ({ id: "pm_fixture", customer: customers[0]?.id, type: "card", allow_redisplay: "always", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } });

async function providerFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname, method = init.method ?? "GET";
  const params = new URLSearchParams(String(init.body ?? ""));
  const headers = new Headers(init.headers);
  const json = () => JSON.parse(String(init.body ?? "{}"));
  if (url.hostname === "api.stripe.com") {
    if (path === "/v1/customers" || path === "/v1/customers/search") {
      if (method === "POST") {
        const customer = { id: `cus_fixture_${customers.length}`, email: params.get("email"), name: params.get("name"), metadata: {} };
        patchMeta(customer, params); customers.push(customer); return reply(customer);
      }
      const query = url.searchParams.get("query") ?? "";
      const booking = /gh_booking_id'\]:'([^']+)'/.exec(query)?.[1];
      const state = /gh_state'\]:'([^']+)'/.exec(query)?.[1];
      const found = customers.filter(c => (!booking || c.metadata.gh_booking_id === booking) && (!state || c.metadata.gh_state === state) && (!url.searchParams.has("email") || c.email === url.searchParams.get("email")));
      return reply({ data: found, has_more: false });
    }
    const customerMatch = /^\/v1\/customers\/([^/]+)(\/payment_methods)?$/.exec(path);
    if (customerMatch) {
      const found = customers.find(c => c.id === customerMatch[1]);
      if (!found) return reply({ error: { message: "No such customer" } }, 404);
      if (customerMatch[2]) return reply({ data: cardsSaved ? [card()] : [], has_more: false });
      if (method === "POST") patchMeta(found, params);
      return reply(found);
    }
    if (path === "/v1/payment_methods/pm_fixture") return cardsSaved ? reply(card()) : reply({}, 404);
    if (path === "/v1/payment_methods") return reply({ data: cardsSaved ? [card()] : [], has_more: false });
    if (path === "/v1/checkout/sessions" && method === "POST") {
      const idem = headers.get("Idempotency-Key");
      const old = sessions.find(s => s.idem === idem);
      if (old) return reply(old);
      const session = { ...Object.fromEntries(params), id: `cs_test_fixture_${sessions.length}`, status: "open", url: "https://checkout.stripe.com/fixture", metadata: {}, idem };
      patchMeta(session, params); sessions.push(session); return reply(session);
    }
    if (path.startsWith("/v1/checkout/sessions/")) {
      const session = sessions.find(s => s.id === path.split("/").pop());
      return session ? reply(session) : reply({}, 404);
    }
    if (path === "/v1/setup_intents/seti_fixture") return reply({ id: "seti_fixture", status: "succeeded", payment_method: "pm_fixture", customer: customers[0].id });
    if (path === "/v1/payment_intents/search") {
      const booking = /gh_booking_id'\]:'([^']+)'/.exec(url.searchParams.get("query") ?? "")?.[1];
      return reply({ data: intents.filter(i => !booking || i.metadata.gh_booking_id === booking), has_more: false });
    }
    if (path === "/v1/payment_intents" && method === "POST") {
      const idem = headers.get("Idempotency-Key");
      const old = intents.find(i => i.idem === idem);
      if (old) return reply(old);
      const intent = { ...Object.fromEntries(params), id: `pi_fixture_${intents.length}`, status: paymentOutcome, client_secret: "pi_fixture_secret", amount: Number(params.get("amount")), created: Math.floor(Date.now() / 1000), metadata: {}, idem };
      if (paymentOutcome === "requires_payment_method") Object.assign(intent, {
        payment_method: null,
        last_payment_error: { code: "authentication_required", payment_method: card() },
      });
      patchMeta(intent, params); intents.push(intent);
      return paymentOutcome === "succeeded" ? reply(intent) : reply({ error: { code: "authentication_required", message: "Fixture challenge", payment_intent: intent } }, 402);
    }
    if (/^\/v1\/payment_intents\/[^/]+\/confirm$/.test(path) && method === "POST") {
      // A pending cardholder challenge belongs in Stripe.js. A blind server
      // confirmation without its browser parameters is not a challenge retry.
      return reply({ error: { type: "invalid_request_error", message: "A return_url is required to confirm this PaymentIntent." } }, 400);
    }
    if (path.startsWith("/v1/payment_intents/")) {
      const intent = intents.find(i => i.id === path.split("/").pop());
      return intent ? reply(intent) : reply({}, 404);
    }
  }
  if (url.hostname === "api.resend.com" && path === "/emails" && method === "POST") {
    const body = json();
    expect([body.to].flat().every((to: string) => to.endsWith("@example.test"))).toBe(true);
    if (failReportEmail && headers.get("Idempotency-Key")?.startsWith("report/")) return reply({ message: "fixture delivery failure" }, 503);
    const idem = headers.get("Idempotency-Key");
    const old = idem && emails.find(e => e.idem === idem);
    if (old) return reply({ id: old.id });
    const email = { ...body, id: `email_fixture_${emails.length}`, idem };
    emails.push(email); return reply({ id: email.id });
  }
  if (url.hostname === "fixture.supabase.co") {
    if (path.startsWith("/rest/v1/")) {
      const table = path.slice("/rest/v1/".length);
      if (!(table in tables)) throw new Error(`Unknown fixture table ${table}`);
      const rows = tables[table];
      if (method === "GET") return reply(select(rows, url));
      if (method === "POST") {
        const body = json();
        const clash = table === "gh_visits" ? rows.find(r => r.booking_id === body.booking_id && r.visit_no === body.visit_no)
          : table === "gh_photos" ? rows.find(r => r.storage_path === body.storage_path) : undefined;
        if (clash) return headers.get("Prefer")?.includes("resolution=") ? reply([clash]) : reply({}, 409);
        const row: Row = { ...(table === "gh_visits" ? { report_status: "none", issue_open: false, issue_ever: false, report_bounced: false, report_sent_at: null, payment_intent_id: null, stripe_customer_id: null } : {}), id: randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...body };
        rows.push(row); return reply([row], 201);
      }
      const found = select(rows, url);
      if (method === "PATCH") { for (const row of found) Object.assign(row, json()); return reply(found); }
      if (method === "DELETE") { tables[table] = rows.filter(row => !found.includes(row)); return reply(found); }
    }
    if (path.startsWith("/storage/v1/object/list/")) return reply([]);
    if (path.startsWith("/storage/v1/object/upload/sign/") && method === "POST") return reply({ url: path.slice("/storage/v1".length) + "?token=fixture" });
    if (path.startsWith("/storage/v1/object/upload/sign/") && method === "PUT") { uploads.add(path.split("/report-photos/")[1]); return reply({}); }
    if (path.startsWith("/storage/v1/object/sign/") && method === "POST") return reply({ signedURL: path.slice("/storage/v1".length) + "?token=fixture" });
    if (path.includes("/report-photos/") && (method === "HEAD" || method === "GET")) {
      const object = path.split("/report-photos/")[1];
      if (!uploads.has(object)) return reply({}, 404);
      const bytes = new Uint8Array([255, 216, 255, 224, 0, 1, 2, 3]);
      return new Response(method === "HEAD" ? null : bytes, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(bytes.length) } });
    }
  }
  unknownRequests.push(`${method} ${url.origin}${path}`);
  throw new Error(`Network denied: fixture has no route for ${method} ${url.origin}${path}`);
}

function response() {
  return { code: 0, body: {} as Row, status(code: number) { this.code = code; return this; }, json(body: Row) { this.body = body; }, setHeader: vi.fn(), end: vi.fn() };
}
type FixtureHandler = typeof book | typeof checkout | typeof cardStatus | typeof ownerAction
  | typeof cleaner | typeof report | typeof visit | typeof autoCharge;
async function call(handler: FixtureHandler, body?: Row, options: { query?: Record<string, string>; owner?: boolean } = {}) {
  vi.setSystemTime(Date.now() + 1000);
  const out = response();
  await handler({ method: body ? "POST" : "GET", headers: { origin: ORIGIN, "x-forwarded-for": `203.0.113.${seq}`, ...(options.owner ? { authorization: handler === autoCharge ? "Bearer fixture-cron" : "Bearer fixture-admin" } : {}) }, body, query: options.query }, out);
  return out;
}

const booking = () => ({
  request_id: randomUUID(), website: "", name: "Fixture Client", phone: "7705550100", email: "client@example.test", service: "Standard", date: VISIT_DATE, time: "morning",
  message: "1 BR · 1 full BA · ZIP 30518", notes: "Fixture only", bedrooms: "1", bathrooms: "1", half_baths: "0", zip: "30518", address: "123 Example St", city: "Sugar Hill", state: "GA",
  price: "149", reviewed_price_cents: 14900, frequency: "onetime", service_key: "standard", cleaned_recently: true,
  addons: { insideOven: false, insideFridge: false, insideCabinets: false, interiorWindows: 0, pets: false }, source: "quote", terms_consent: true, photo_consent: true, sms_consent: false,
});

beforeEach(() => {
  seq++;
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(TODAY);
  for (const [name, value] of Object.entries({ STRIPE_SECRET_KEY: "sk_test_fixture_never_network", STRIPE_PUBLISHABLE_KEY: "pk_test_fixture", BOOKING_LINK_SECRET: "fixture-booking-link", ADMIN_TOKEN: "fixture-admin", CRON_SECRET: "fixture-cron", CLEANER_LINK_SECRET: "fixture-cleaner-link", SUPABASE_URL: "https://fixture.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "fixture-service-role", RESEND_API_KEY: "fixture-resend", OWNER_NOTIFICATION_EMAIL: "owner@example.test", SMS_MODE: "off" })) vi.stubEnv(name, value);
  tables = { gh_visits: [], gh_events: [], gh_photos: [], gh_visit_access: [], gh_cleaners: [{ id: "11111111-2222-4333-8444-555555555555", name: "Fixture Cleaner", phone: "7705550101", email: "cleaner@example.test", active: true, photo_url: null }] };
  customers = []; sessions = []; intents = []; emails = []; unknownRequests = []; uploads = new Set(); cardsSaved = false; failReportEmail = false; paymentOutcome = "succeeded";
  vi.stubGlobal("fetch", vi.fn(providerFetch));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  const unexpected = [...unknownRequests];
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  expect(unexpected).toEqual([]);
});

async function requestedAndSaved(overrides: Row = {}) {
  const payload = { ...booking(), ...overrides };
  const created = await call(book, payload);
  expect(created.body, "booking creation").toMatchObject({ ok: true, created: true });
  expect(tables.gh_visits).toHaveLength(1);
  expect(intents).toHaveLength(0);
  const bookingEmailCount = emails.length;
  const duplicate = await call(book, payload);
  expect(duplicate.body).toMatchObject({ ok: true, created: false });
  expect(emails).toHaveLength(bookingEmailCount);
  expect(tables.gh_visits).toHaveLength(1);
  const bt = created.body.bt as string;
  const setupPayload = { bt, request_id: randomUUID() };
  expect((await call(checkout, setupPayload)).body).toMatchObject({ ok: true });
  expect((await call(checkout, setupPayload)).body).toMatchObject({ ok: true });
  expect(sessions).toHaveLength(1);
  expect(sessions[0].mode).toBe("setup");
  expect(intents).toHaveLength(0);
  // External Stripe UI is deliberately simulated, then application-side
  // validation processes the exact session/SetupIntent/payment-method IDs.
  cardsSaved = true; Object.assign(sessions[0], { status: "complete", setup_intent: "seti_fixture" });
  const session_id = String(sessions[0].id);
  expect((await call(cardStatus, undefined, { query: { bt, session_id } })).body).toMatchObject({ ok: true, verified: true, status: "saved" });
  const cardEmailCount = emails.length;
  expect((await call(cardStatus, undefined, { query: { bt, session_id } })).body).toMatchObject({ ok: true, verified: true, status: "saved" });
  expect(emails).toHaveLength(cardEmailCount);
  return { bt, bid: tables.gh_visits[0].booking_id as string };
}

async function publishFixtureReport(overrides: Row = {}) {
  const { bt, bid } = await requestedAndSaved(overrides);
  const assigned = await call(ownerAction, { action: "assign_confirm", booking_id: bid, cleaner_id: tables.gh_cleaners[0].id, confirmed_date: VISIT_DATE, confirmed_window: "morning" }, { owner: true });
  expect(assigned.body, "assignment").toMatchObject({ ok: true, booking_confirmed: true });
  const ct = new URL(assigned.body.url).searchParams.get("ct")!;
  const confirmationEmailCount = emails.length;
  expect(emails.find(e => /Your cleaning is confirmed/.test(e.subject))?.text).toContain("cancel for free any time before cleaning starts");
  expect(emails.some(e => e.text?.includes("Later cancellations cost $25"))).toBe(false);
  const repeat = await call(ownerAction, { action: "assign_confirm", booking_id: bid, cleaner_id: tables.gh_cleaners[0].id, confirmed_date: VISIT_DATE, confirmed_window: "morning" }, { owner: true });
  expect(repeat.body).toMatchObject({ ok: true, already_confirmed: true });
  expect(emails).toHaveLength(confirmationEmailCount);
  expect((await call(visit, undefined, { query: { bt } })).body).toMatchObject({ ok: true, state: "confirmed" });
  vi.setSystemTime("2026-12-05T18:00:00.000Z");
  const earlyPhoto = await call(cleaner, { action: "photo_sign", ct, room: "Kitchen", kind: "after" });
  expect(earlyPhoto.body).toMatchObject({ ok: false, error: "start_required" });
  expect((await call(cleaner, { action: "start_cleaning", ct })).body).toMatchObject({ ok: true });
  expect((await call(visit, undefined, { query: { bt } })).body).toMatchObject({ cleaning_started: true, schedule_locked: true });
  const read = await call(cleaner, undefined, { query: { ct } });
  expect(read.body).toMatchObject({ ok: true });
  const checklist = JSON_COPY(read.body.checklist);
  for (const room of checklist.rooms) {
    room.result = "complete";
    const signed = await call(cleaner, { action: "photo_sign", ct, room: room.name, kind: "after" });
    expect(signed.body, "photo signing").toMatchObject({ ok: true });
    await fetch(signed.body.upload_url, { method: "PUT", body: new Uint8Array([255, 216, 255, 224]) });
    const registered = await call(cleaner, { action: "photo_register", ct, room: room.name, kind: "after", storage_path: signed.body.storage_path });
    expect(registered.body, "photo registration").toMatchObject({ ok: true });
    expect((await call(cleaner, { action: "photo_register", ct, room: room.name, kind: "after", storage_path: signed.body.storage_path })).body).toMatchObject({ ok: true, already: true });
  }
  const sent = await call(cleaner, { action: "submit", ct, checklist });
  expect(sent.body, "report submit").toMatchObject({ ok: true });
  expect(tables.gh_visits[0].report_status).toBe("sent");
  expect((await call(cleaner, { action: "submit", ct, checklist })).body).toMatchObject({ ok: true });
  expect(tables.gh_events.filter(e => e.event === "report_sent")).toHaveLength(1);
  expect(emails.filter(e => e.idem?.startsWith("report/"))).toHaveLength(failReportEmail ? 0 : 1);
  const view = await call(report, undefined, { query: { bt } });
  expect(view.body, "report view").toMatchObject({ ok: true });
  return { bt, bid, ct, publication: view.body.publication_id as string };
}

describe("isolated real-handler lifecycle", () => {
  it.each([
    ["onetime", "One-time", 219],
    ["every2weeks", "Every other week", 189],
  ])("preserves %s and its price through minimal replacement links and payment messages", async (frequency, label, amount) => {
    const { bid, publication } = await publishFixtureReport({
      bedrooms: "3", bathrooms: "2", full_baths: "2", frequency,
      price: String(amount), reviewed_price_cents: Number(amount) * 100,
    });
    expect(tables.gh_events.find(event => event.event === "visit_created")?.detail.frequency).toBe(frequency);
    for (const subject of [/Card saved/, /Your cleaning is confirmed/, /Your cleaning report is ready/]) {
      const sent = emails.find(email => subject.test(email.subject));
      expect(sent?.text, String(subject)).toContain(`$${amount}`);
      expect(sent?.text, String(subject)).toContain(label);
    }
    // Report and confirmation emails mint links without price or plan fields.
    const bt = signBooking("fixture-booking-link", { bid, email: "client@example.test", name: "Fixture Client" }).token;
    for (const handler of [cardStatus, visit, report]) {
      const fresh = await call(handler, undefined, { query: { bt } });
      expect(fresh.body.booking.frequency).toBe(frequency);
      expect(Number(String(fresh.body.booking.first).replace(/[^0-9.]/g, ""))).toBe(amount);
    }
    expect((await call(report, { bt, action: "approve", seen_publication_id: publication })).body).toMatchObject({ ok: true, state: "paid" });
    expect(intents).toHaveLength(1);
    expect(intents[0].amount).toBe(Number(amount) * 100);
    expect(emails.find(email => /^Your Gatehouse receipt/.test(email.subject))?.text).toContain(`Amount paid: $${amount} · ${label}`);

    // The creation event remains authoritative after it leaves the recent feed.
    for (let i = 0; i < 65; i++) tables.gh_events.push({ id: 1000 + i, booking_id: bid, visit_id: tables.gh_visits[0].id, event: "fixture_activity", detail: {}, created_at: "2026-12-06T18:00:00.000Z" });
    for (const handler of [cardStatus, visit, report]) {
      expect((await call(handler, undefined, { query: { bt } })).body.booking.frequency).toBe(frequency);
    }
  });

  it("does not guess an old Standard plan from recurring_total or the price after its token is replaced", async () => {
    const { bid } = await requestedAndSaved({ bedrooms: "3", bathrooms: "2", price: "219", reviewed_price_cents: 21900 });
    const created = tables.gh_events.find(event => event.event === "visit_created");
    delete created!.detail.frequency;
    expect(created!.detail.recurring_total).toBe(189);
    const bt = signBooking("fixture-booking-link", { bid, email: "client@example.test", name: "Fixture Client" }).token;
    for (const handler of [cardStatus, visit, report]) {
      expect((await call(handler, undefined, { query: { bt } })).body.booking.frequency).toBeFalsy();
    }
  });

  it("creates one request, saves without charge, confirms, publishes after photos, and pays once on repeated approval", async () => {
    const { bt, publication } = await publishFixtureReport();
    expect(intents).toHaveLength(0);
    const approved = await call(report, { bt, action: "approve", seen_publication_id: publication });
    expect(approved.body, "client approval").toMatchObject({ ok: true, state: "paid" });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ amount: 14900, currency: "usd", customer: customers[0].id });
    expect((await call(report, { bt, action: "approve", seen_publication_id: publication })).body).toMatchObject({ ok: false, error: "already_paid" });
    expect((await call(visit, undefined, { query: { bt } })).body).toMatchObject({ ok: true, state: "paid" });
    expect(intents).toHaveLength(1);
  });

  it("blocks timer charging after a client issue and keeps the issue visible", async () => {
    const { bt } = await publishFixtureReport();
    const issue = await call(report, { bt, action: "issue", reason: "Kitchen counter still needs cleaning", room: "Kitchen" });
    expect(issue.body, "client issue").toMatchObject({ ok: true });
    expect(tables.gh_visits[0].issue_open).toBe(true);
    vi.setSystemTime("2026-12-07T18:00:00.000Z");
    expect((await call(autoCharge, undefined, { owner: true })).body).toMatchObject({ ok: true });
    expect(intents).toHaveLength(0);
    expect((await call(visit, undefined, { query: { bt } })).body).toMatchObject({ ok: true, state: "issue_open" });
  });

  it("waits for 24 hours and a reminder, then charges once across repeated timer runs", async () => {
    await publishFixtureReport();
    const sentAt = Date.parse(tables.gh_visits[0].report_sent_at);
    vi.setSystemTime(sentAt + 23 * 3600000);
    expect((await call(autoCharge, undefined, { owner: true })).body).toMatchObject({ ok: true });
    expect(intents).toHaveLength(0);
    vi.setSystemTime(sentAt + 25 * 3600000);
    expect((await call(autoCharge, undefined, { owner: true })).body).toMatchObject({ ok: true });
    expect(intents).toHaveLength(1);
    expect(tables.gh_visits[0].status).toBe("paid");
    expect((await call(autoCharge, undefined, { owner: true })).body).toMatchObject({ ok: true });
    expect(intents).toHaveLength(1);
  });

  it("keeps automatic billing blocked when the report email fails", async () => {
    failReportEmail = true;
    await publishFixtureReport();
    expect(tables.gh_visits[0].report_bounced).toBe(true);
    vi.setSystemTime("2026-12-07T18:00:00.000Z");
    expect((await call(autoCharge, undefined, { owner: true })).body).toMatchObject({ ok: true });
    expect(intents).toHaveLength(0);
    expect(tables.gh_visits[0].status).not.toBe("paid");
  });

  it("cancels an unconfirmed request for free, including when its requested date is less than 24 hours away", async () => {
    const { bt } = await requestedAndSaved();
    vi.setSystemTime("2026-12-05T06:00:00.000Z");
    const cancelled = await call(visit, { bt, action: "cancel", scope: "once", expected_fee_cents: 0 });
    expect(cancelled.body, "free cancellation").toMatchObject({ ok: true, state: "cancelled" });
    expect(tables.gh_visits[0].status).toBe("cancelled");
    expect(intents).toHaveLength(0);
    const cancellationEvent = tables.gh_events.find(e => e.event === "visit_cancelled");
    expect(cancellationEvent?.detail?.fee_cents).toBe(0);
  });

  it("rejects altered, expired and cross-role tokens without exposing the private visit", async () => {
    const { bt, ct } = await publishFixtureReport();
    const altered = bt.slice(0, 20) + (bt[20] === "A" ? "B" : "A") + bt.slice(21);
    const expired = signBooking("fixture-booking-link", { bid: tables.gh_visits[0].booking_id, name: "Fixture Client", email: "client@example.test", ts: Math.floor(Date.now() / 1000) - 31 * 86400 }).token;
    for (const token of [altered, expired, ct]) {
      const invalid = await call(visit, undefined, { query: { bt: token } });
      expect(invalid.body).toMatchObject({ ok: false, state: "invalid_link" });
      expect(JSON.stringify(invalid.body)).not.toContain("123 Example St");
    }
    expect((await call(cleaner, undefined, { query: { ct: bt } })).body).toMatchObject({ ok: false, error: "invalid_link" });
    expect((await call(ownerAction, { action: "status", booking_id: tables.gh_visits[0].booking_id })).code).toBe(401);
    expect(intents).toHaveLength(0);
  });

  it.each(["requires_action", "requires_payment_method"] as const)("resumes %s authentication on retry and reconciles the same intent after simulated completion", async status => {
    const { bt, publication } = await publishFixtureReport();
    paymentOutcome = status;
    const challenge = await call(report, { bt, action: "approve", seen_publication_id: publication });
    expect(challenge.code).toBe(402);
    expect(challenge.body).toMatchObject({ error: "payment_requires_action", state: "payment_issue", publishable_key: "pk_test_fixture" });
    expect(intents).toHaveLength(1);
    expect(tables.gh_visits[0].status).not.toBe("paid");
    expect((await call(report, undefined, { query: { bt } })).body).toMatchObject({ ok: true, state: "payment_issue", paid: false });
    const repeated = await call(report, { bt, action: "approve", seen_publication_id: publication });
    expect(repeated.code).toBe(402);
    expect(repeated.body).toMatchObject({ error: "payment_requires_action", state: "payment_issue", publishable_key: "pk_test_fixture", client_secret: challenge.body.client_secret, payment_intent: challenge.body.payment_intent });
    if (status === "requires_payment_method") expect(repeated.body.confirmation_method_id).toBe("pm_fixture");
    expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => init?.method === "POST" && String(url).endsWith("/confirm"))).toHaveLength(0);
    expect(intents).toHaveLength(1);
    expect(tables.gh_visits[0].status).not.toBe("paid");
    // Stripe's challenge UI/webhook is an explicit simulated boundary.
    intents[0].status = "succeeded";
    const settled = await call(report, { bt, action: "approve", seen_publication_id: publication });
    expect(settled.body, "reconciled payment").toMatchObject({ ok: true, state: "paid" });
    expect(intents).toHaveLength(1);
    expect(tables.gh_visits[0].status).toBe("paid");
  });

});
