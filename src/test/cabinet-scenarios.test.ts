// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { publishedPhotos } from "@/config/workPhotos";
import bookingAction from "../../api/booking-action";
import ownerHandler from "../../api/owner";
import cleanerHandler from "../../api/cleaner";
import reportHandler from "../../api/report";
import visitHandler from "../../api/visit";
import cardStatusHandler from "../../api/card-status";
import checkoutHandler from "../../api/create-checkout-session";
import quoteHandler from "../../api/send-contact-email";
import { signBooking } from "../../api/create-checkout-session";
import { mintCleanerLinkV2 } from "../../api/_cleaner_link";
import { hashToken } from "../../api/_db";
import { buildWorkRooms } from "../../api/_work_scope";
import { scopeReviewRooms } from "../../api/_room_report";
import { sendVisitReminders } from "../../api/_visit_notices";
import { atlantaArrivalMs } from "../../api/_visit_date";

// End-to-end cabinet scenarios on ONE shared mocked world (Stripe customers
// + Supabase rows + gh_events journal), so the chain is tested as a chain:
// owner approve -> assign & confirm -> cleaner finish -> auto-publish ->
// client approve -> paid, plus the fix-flow, payment retry and bounce paths.
// Branch cases already covered by focused unit tests (G1/G2/G4, decline+alt,
// propose-pending, same-name rotation) are NOT duplicated here.

const BID = "bid-scenario-1";
const EMAIL = "client@example.com";
const ROW_ID = "11111111-1111-4111-8111-111111111111";
const CLEANER_ID = "roster-ana-1";
// Today in America/New_York: the fixed 2026-11-10 aged past and the
// past-date guard (G3) now rejects it. Today satisfies BOTH gates —
// assign_confirm accepts today, and the cleaner submit gate allows
// submitting on the visit date — so a fixed future date would break
// the full-chain tests below.
const nyDate = (days: number) => {
  const d = new Date(Date.now() + days * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
};
const VISIT_DATE = nyDate(0);
const AUTH = "Bearer " + "adm-" + "secret";

type Row = Record<string, unknown>;
type Evt = Record<string, unknown>;
type Cust = { id: string; email: string; name: string; pm: string; metadata: Record<string, string> };

let rows: Row[];
let evts: Evt[];
let photos: Row[];
let customers: Cust[];
let piCalls: Array<{ booking: string; version: string; amount: string; id: string; ok: boolean; idemKey?: string; pm?: string }>;
let piFailNext: boolean;
let access: Row[];
let resendFail: boolean;
let resendSubjects: string[];
let evSeq: number;
let reportEmailLink: string;
let acceptedEmails: Map<string, { body: string; id: string }>;
let loseProviderResponse: boolean;
let storedImages: Map<string, Buffer>;

function res(code: number, body: unknown) {
  return { ok: code >= 200 && code < 300, status: code, json: async () => body, text: async () => JSON.stringify(body) };
}

function eqFilters(u: URL): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (v.startsWith("eq.")) out.push([k, v.slice(3)]);
  }
  return out;
}

function applyFilters<T extends Record<string, unknown>>(list: T[], u: URL): T[] {
  let out = [...list];
  for (const [k, v] of eqFilters(u)) out = out.filter((r) => String(r[k] ?? "") === v);
  for (const [k, v] of u.searchParams.entries()) {
    if (v.startsWith("neq.")) out = out.filter((r) => r[k] !== null && r[k] !== undefined && String(r[k]) !== decodeURIComponent(v.slice(4)));
    if (v === "is.null") out = out.filter((r) => r[k] === null || r[k] === undefined);
    if (v === "is.not.null") out = out.filter((r) => r[k] !== null && r[k] !== undefined);
    if (k === "or") {
      const inner = v.replace(/^\(|\)$/g, "");
      out = out.filter((r) => inner.split(",").some((c) => {
        const d1 = c.indexOf("."); const rest = c.slice(d1 + 1); const d2 = rest.indexOf(".");
        if (d1 <= 0 || d2 <= 0) return false;
        const field = c.slice(0, d1), op = rest.slice(0, d2), val = decodeURIComponent(rest.slice(d2 + 1));
        if (op === "eq") return String(r[field] ?? "") === val;
        if (op === "is") return val === "null" ? r[field] === null || r[field] === undefined : r[field] !== null && r[field] !== undefined;
        return false;
      }));
    }
  }
  // PostgREST in.(...) filters, used by compare-and-swap updates.
  for (const [k, v] of u.searchParams.entries()) {
    if (v.startsWith("in.(") && v.endsWith(")")) {
      const set = new Set(v.slice(4, -1).split(","));
      out = out.filter((r) => set.has(String(r[k] ?? "")));
    }
  }
  if (u.searchParams.get("order")?.startsWith("created_at.desc")) {
    out.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
      || (u.searchParams.get("order")?.includes("id.desc") ? Number(b.id ?? 0) - Number(a.id ?? 0) : 0));
  }
  const limit = u.searchParams.get("limit");
  const offset = Number(u.searchParams.get("offset") ?? 0);
  if (offset) out = out.slice(offset);
  if (limit) out = out.slice(0, parseInt(limit, 10));
  return out;
}

function parseForm(body: unknown): URLSearchParams {
  if (body instanceof URLSearchParams) return body;
  if (typeof body === "string") return new URLSearchParams(body);
  if (body && typeof body === "object") return new URLSearchParams(body as Record<string, string>);
  return new URLSearchParams();
}

async function fetchMock(url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) {
  const u = new URL(String(url));
  const method = (init?.method ?? "GET").toUpperCase();
  const host = u.hostname;

  if (host === "api.stripe.com") {
    if (u.pathname.includes("/customers/search")) {
      const q = u.searchParams.get("query") ?? "";
      const bidM = q.match(/gh_booking_id'\]:'([^']+)'/);
      const emailM = q.match(/email:'([^']+)'/);
      const found = customers.filter((c) =>
        (bidM ? c.metadata["gh_booking_id"] === bidM[1] : true) &&
        (emailM ? c.email === emailM[1] : true),
      );
      return res(200, { data: found.map((c) => ({ ...c, metadata: c.metadata })) });
    }
    const custM = u.pathname.match(/^\/v1\/customers\/([^/]+)(\/payment_methods)?$/);
    if (custM) {
      const cust = customers.find((c) => c.id === custM[1]);
      if (!cust) return res(404, { error: { message: "not found" } });
      if (custM[2]) return res(200, { data: [{ id: cust.pm, type: "card" }] });
      if (method === "GET") return res(200, { ...cust, metadata: cust.metadata });
      const params = parseForm(init?.body);
      for (const [k, v] of params.entries()) {
        const mm = k.match(/^metadata\[(.+)\]$/);
        if (mm) cust.metadata[mm[1]] = v;
      }
      return res(200, { ...cust, metadata: cust.metadata });
    }
    if (u.pathname === "/v1/payment_intents/search" && method === "GET") {
      // Strict Stripe search emulation: the intents created so far for
      // this booking, with the metadata the product reconciles on.
      const q = u.searchParams.get("query") ?? "";
      const bidM = q.match(/gh_booking_id'\]:'([^']+)'/);
      const data = piCalls
        .filter((p) => (bidM ? p.booking === bidM[1] : true))
        .map((p) => ({
          id: p.id,
          status: p.ok ? "succeeded" : "requires_payment_method",
          amount: Number(p.amount),
          created: 1,
          currency: "usd",
          customer: customers.find((c) => c.metadata["gh_booking_id"] === p.booking)?.id ?? null,
          metadata: { gh_booking_id: p.booking, gh_report_version: p.version },
        }));
      return res(200, { data });
    }
    const confirmM = u.pathname.match(/^\/v1\/payment_intents\/(pi_[^/]+)\/confirm$/);
    if (confirmM && method === "POST") {
      const pi = piCalls.find((p) => p.id === confirmM[1]);
      if (!pi) return res(404, { error: { message: "not found" } });
      const params = parseForm(init?.body);
      pi.pm = params.get("payment_method") ?? pi.pm;
      pi.ok = true;
      return res(200, { id: pi.id, status: "succeeded" });
    }
    const piGetM = u.pathname.match(/^\/v1\/payment_intents\/(pi_[^/]+)$/);
    if (piGetM && method === "GET") {
      const pi = piCalls.find((p) => p.id === piGetM[1]);
      if (!pi) return res(404, { error: { message: "not found" } });
      const cust = customers.find((c) => c.metadata["gh_booking_id"] === pi.booking);
      return res(200, {
        id: pi.id,
        status: pi.ok ? "succeeded" : "requires_payment_method",
        amount: Number(pi.amount),
        currency: "usd",
        customer: cust?.id ?? null,
        metadata: { gh_booking_id: pi.booking, gh_report_version: pi.version },
      });
    }
    if (u.pathname === "/v1/payment_intents" && method === "POST") {
      const params = parseForm(init?.body);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const idemKey = headers["Idempotency-Key"] ?? headers["idempotency-key"];
      const booking = params.get("metadata[gh_booking_id]") ?? "";
      const version = params.get("metadata[gh_report_version]") ?? "1";
      const amount = params.get("amount") ?? "";
      const pm = params.get("payment_method") ?? "";
      // Strict Stripe idempotency: the same key replays the stored
      // result for the same parameters; different parameters under one
      // key is an error, not a second charge.
      if (idemKey) {
        const prev = piCalls.find((p) => p.idemKey === idemKey);
        if (prev) {
          if (prev.amount === amount && prev.pm === pm) {
            return res(200, { id: prev.id, status: prev.ok ? "succeeded" : "requires_payment_method" });
          }
          return res(400, { error: { message: "Keys for idempotent requests can only be used with the same parameters" } });
        }
      }
      if (piFailNext) {
        piFailNext = false;
        piCalls.push({ booking, version, amount, id: "pi_fail_1", ok: false, idemKey, pm });
        return res(200, { id: "pi_fail_1", status: "requires_payment_method" });
      }
      const id = `pi_ok_${piCalls.length + 1}`;
      piCalls.push({ booking, version, amount, id, ok: true, idemKey, pm });
      return res(200, { id, status: "succeeded" });
    }
    return res(404, { error: { message: "stripe route not stubbed" } });
  }

  if (host === "api.resend.com") {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    resendSubjects.push(String(body.subject ?? ""));
    if (resendFail) return res(500, { error: "resend down" });
    const key = init?.headers?.["Idempotency-Key"];
    const original = key && acceptedEmails.get(key);
    if (original) return original.body === init?.body ? res(200, { id: original.id }) : res(409, { error: "payload changed" });
    const id = `email_${resendSubjects.length}`;
    if (key) acceptedEmails.set(key, { body: String(init?.body), id });
    if (body.subject === "Your cleaning report is ready") {
      reportEmailLink = String(body.text).match(/(?:^|\n)(?:Your visit:[ \t]*)?(https?:\/\/[^\s]+\/visit\?bt=[^\s]+#report)(?=\s|$)/)?.[1] ?? "";
      if (loseProviderResponse) { loseProviderResponse = false; throw new Error("response lost after acceptance"); }
    }
    return res(200, { id });
  }

  if (host.includes("supabase")) {
    // Storage signing (owner send_report signs the report photos
    // into long-lived URLs; the same stub b8 uses).
    if (u.pathname.includes("/storage/v1/object/upload/sign/") && method === "POST") {
      return res(200, { url: u.pathname.slice("/storage/v1".length) + "?token=fixture" });
    }
    if (u.pathname.includes("/storage/v1/object/upload/sign/report-photos/") && method === "PUT") {
      storedImages.set(u.pathname.split("/report-photos/")[1], Buffer.from(init?.body as Uint8Array));
      return res(200, {});
    }
    if (u.pathname.includes("/storage/v1/object/list/")) return res(200, []);
    if (u.pathname.includes("/storage/v1/object/") && (method === "GET" || method === "HEAD")) {
      const bytes = storedImages.get(u.pathname.split("/report-photos/")[1]);
      if (!bytes) return new Response(null, { status: 404 });
      return new Response(method === "HEAD" ? null : new Uint8Array(bytes), {
        headers: { "Content-Type": "image/jpeg", "Content-Length": String(bytes.length) },
      });
    }
    if (u.pathname.includes("/storage/v1/object/sign/")) {
      const tail = u.pathname.split("/object/sign/")[1] ?? "x.jpg";
      return res(200, { signedURL: `/object/sign/${tail}?token=stub` });
    }
    if (u.pathname.endsWith("/rpc/gh_cleaner_remove_photo") && method === "POST") {
      const args = JSON.parse(String(init?.body));
      const visit = rows.find((r) => r.id === args.p_visit);
      const idx = photos.findIndex((p) => p.visit_id === args.p_visit && p.id === args.p_photo && p.storage_path === args.p_path);
      if (!visit || idx < 0 || args.p_token_hash !== visit.cleaner_token_hash || args.p_revision !== visit.updated_at ||
        !["none", "draft", "returned"].includes(String(visit.report_status))) return res(200, { removed: false });
      photos.splice(idx, 1);
      visit.updated_at = new Date(Date.now() + 1).toISOString();
      return res(200, { removed: true, revision: visit.updated_at });
    }
    if (u.pathname.includes("/storage/v1/object/") && method === "DELETE") {
      for (const key of JSON.parse(String(init?.body)).prefixes) storedImages.delete(key);
      return res(200, {});
    }
    const table = u.pathname.split("/").pop() ?? "";
    if (method === "GET") {
      if (table === "gh_visit_access") return res(200, applyFilters(access, u));
      if (table === "gh_visits") {
        const visits = applyFilters(rows, u);
        if (u.searchParams.get("select")?.includes("email_only:checklist->email_only")) {
          return res(200, visits.map(v => ({
            ...v, email_only: (v.checklist as Row | null)?.email_only,
            started_at: (v.checklist as Row | null)?.started_at,
          })));
        }
        return res(200, visits);
      }
      if (table === "gh_events") {
        const events = applyFilters(evts, u);
        if (u.searchParams.get("select") === "visit_id,event,email_id:detail->>email_id") {
          return res(200, events.map(e => ({ visit_id: e.visit_id, event: e.event, email_id: (e.detail as Row | null)?.email_id ?? null })));
        }
        return res(200, events);
      }
      if (table === "gh_photos") return res(200, applyFilters(photos, u));
      if (table === "gh_cleaners") {
        const roster = [{ id: CLEANER_ID, name: "Ana Torres", active: true, phone: "+1 404 555 0100" }];
        return res(200, applyFilters(roster as Row[], u));
      }
      return res(200, []);
    }
    if (method === "POST") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (table === "gh_events") {
        evSeq += 1;
        const inserted = { ...body, created_at: new Date(Date.now() + evSeq).toISOString() };
        evts.push(inserted);
        return res(201, [inserted]);
      }
      if (table === "gh_photos") {
        const existing = photos.find((p) => p.storage_path === body.storage_path);
        if (existing) return res(200, [existing]);
        const photo = { ...body, id: "fixture-photo-" + photos.length, created_at: new Date().toISOString() };
        photos.push(photo);
        return res(201, [photo]);
      }
      if (table === "gh_visit_access") {
        access.push({ ...body, id: "test-access" });
        return res(201, access);
      }
      if (table === "gh_visits") {
        const saved = { id: ROW_ID, created_at: new Date().toISOString(), ...body };
        rows.push(saved);
        return res(201, [saved]);
      }
      return res(201, [body]);
    }
    if (method === "DELETE") {
      const tableRows = table === "gh_visit_access" ? access : table === "gh_visits" ? rows : table === "gh_photos" ? photos : [];
      const doomed = applyFilters(tableRows, u);
      for (const d of doomed) { const i = tableRows.indexOf(d); if (i >= 0) tableRows.splice(i, 1); }
      return res(200, doomed);
    }
    if (method === "PATCH") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const matched = applyFilters(table === "gh_visit_access" ? access : rows, u);
      for (const target of matched) Object.assign(target, body);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const prefer = headers["Prefer"] ?? headers["prefer"] ?? "";
      // PostgREST: return=representation yields the updated rows array;
      // return=minimal yields an empty body.
      return res(200, prefer.includes("return=representation") ? matched : {});
    }
  }
  return res(404, { error: { message: "route not stubbed" } });
}

function response() {
  const r = {
    code: 0, body: {} as Record<string, unknown>,
    status(code: number) { this.code = code; return this; },
    json(body: Record<string, unknown>) { this.body = body; },
    setHeader: vi.fn(), end: vi.fn(),
  };
  return r;
}

function bt() {
  return signBooking("link-secret", { bid: BID, email: EMAIL, name: "Casey Client" }).token;
}

function baseRow(over: Partial<Row> = {}): Row {
  return {
    id: ROW_ID, booking_id: BID, client_email: EMAIL, client_name: "Casey Client",
    status: "requested", report_status: "none", amount_cents: 20000,
    visit_date: VISIT_DATE, window: "midday", cleaner_name: null, cleaner_id: null,
    issue_open: false, issue_ever: false, report_bounced: false, report_sent_at: null,
    checklist: checklist(), ...over,
  };
}

function baseCustomer(over: Partial<Record<string, string>> = {}): Cust {
  return {
    id: "cus_scenario_1", email: EMAIL, name: "Casey Client", pm: "pm_scenario_1",
    metadata: {
      gh_booking_id: BID, gh_state: "card_ready", gh_payment_method: "pm_scenario_1",
      gh_first_price_cents: "20000", ...over,
    },
  };
}

function basePhotos(): Row[] {
  return [
    { id: "ph0", visit_id: ROW_ID, room: "Kitchen", kind: "before", created_at: new Date().toISOString(), storage_path: "r/kitchen-before.jpg" },
    { id: "ph1", visit_id: ROW_ID, room: "Kitchen", kind: "after", created_at: new Date().toISOString(), storage_path: "r/kitchen-after.jpg" },
    { id: "ph3", visit_id: ROW_ID, room: "Bathrooms", kind: "before", created_at: new Date().toISOString(), storage_path: "r/bath-before.jpg" },
    { id: "ph2", visit_id: ROW_ID, room: "Bathrooms", kind: "after", created_at: new Date().toISOString(), storage_path: "r/bath-after.jpg" },
  ];
}

function checklist() {
  return {
    rooms: [
      { name: "Kitchen", result: "complete" as const, items: [{ label: "Wipe counters", done: true }] },
      { name: "Bathrooms", result: "complete" as const, items: [{ label: "Scrub sink", done: true }] },
    ],
  };
}

function confirmedWorld() {
  rows = [baseRow({ status: "confirmed", cleaner_name: "Ana Torres", cleaner_id: CLEANER_ID })];
  const issuance = "aa".repeat(16);
  const token = mintCleanerLinkV2("test-cleaner-secret-123", ROW_ID, issuance);
  rows[0]["cleaner_token_hash"] = hashToken(token);
  rows[0]["cleaner_link_version"] = "v2";
  rows[0]["cleaner_link_issuance"] = issuance;
  evts = [
    { visit_id: ROW_ID, booking_id: BID, event: "visit_confirmed", detail: {}, created_at: new Date(Date.now() - 60000).toISOString() },
  ];
  photos = basePhotos();
  customers = [baseCustomer()];
  return token;
}

function sentWorld() {
  const token = confirmedWorld();
  rows[0]["status"] = "report_sent";
  rows[0]["report_status"] = "sent";
  rows[0]["report_sent_at"] = new Date().toISOString();
  rows[0]["checklist"] = checklist();
  customers[0].metadata = {
    ...customers[0].metadata,
    gh_state: "report_sent",
    gh_report_sent_at: new Date().toISOString(),
    gh_report_version: "1",
    gh_report_amount_cents: "20000",
  };
  evts.push({ visit_id: ROW_ID, booking_id: BID, event: "report_sent", detail: { version: 1 }, created_at: new Date().toISOString() });
  return token;
}

async function call(handler: (req: unknown, res: unknown) => Promise<void> | void, req: Record<string, unknown>) {
  const r = response();
  const headers = { "x-forwarded-for": `192.0.2.${scenario}`, ...(req.headers as Record<string, string>) };
  await handler({ ...req, headers }, r as never);
  return r;
}

// One client per independent scenario. Requests within a scenario still share the same rate limit.
let scenario = 0;
const BA = (body: Record<string, unknown>) =>
  call(bookingAction, { method: "POST", body, headers: {
    authorization: AUTH, origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `198.51.100.${scenario}`,
  } });
const CL = (body: Record<string, unknown>) =>
  call(cleanerHandler, { method: "POST", headers: {}, body });
const RP = (body: Record<string, unknown>) =>
  call(reportHandler, { method: "POST", headers: {}, body: { bt: bt(), ...body } });
const VS = (body: Record<string, unknown>) =>
  call(visitHandler, { method: "POST", headers: {}, body: { bt: bt(), ...body } });
const RPGET = () => call(reportHandler, { method: "GET", headers: {}, query: { bt: bt() } });
const VSGET = () => call(visitHandler, { method: "GET", headers: {}, query: { bt: bt() } });

beforeEach(() => {
  scenario++;
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("ADMIN_TOKEN", "adm-secret");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("BOOKING_LINK_SECRET", "link-secret");
  vi.stubEnv("CLEANER_LINK_SECRET", "test-cleaner-secret-123");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  rows = []; evts = []; photos = []; customers = [];
  reportEmailLink = ""; acceptedEmails = new Map(); loseProviderResponse = false; storedImages = new Map();
  access = [];
  piCalls = []; piFailNext = false; resendFail = false; resendSubjects = []; evSeq = 0;
  vi.stubGlobal("fetch", vi.fn(fetchMock));
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("cleaner replies across cabinets", () => {
  const readAsCleaner = (ct: string) => call(cleanerHandler, { method: "GET", headers: {}, query: { ct } });
  const version = "2026-12-19T12:30:00.000Z";
  const prepare = () => {
    const ct = confirmedWorld();
    Object.assign(rows[0], { updated_at: version, job_response: null, address: "Test home", checklist: { free_cancellation: true } });
    return ct;
  };

  it("keeps a declined job read-only and hides home details while the owner finds a replacement", async () => {
    const ct = prepare();
    expect((await readAsCleaner(ct)).body.dispatch).toMatchObject({ answer: null, version, today: true });
    rows[0].job_response = { answer: "declined", start_min: 660, end_min: 840 };
    expect((await readAsCleaner(ct)).body).toMatchObject({
      dispatch: { answer: "declined" }, visit: { address: null, client_name: null, client_phone: null, entry: null }, photos: [], editable: false,
    });
    const owner = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH }, query: { view: "list" } });
    const v = (owner.body.visits as Row[])[0];
    expect(v.dispatch).toMatchObject({ answer: "declined" });
    expect(v).not.toHaveProperty("job_response");
    expect((await CL({ ct, action: "start_cleaning" })).code).toBe(409);
    expect((await CL({ ct, action: "job_update", choice: "accept", version })).code).toBe(409);
    expect(rows[0].status).toBe("confirmed");
    expect(piCalls).toHaveLength(0);
    expect(acceptedEmails.size).toBe(0);
  });

  it("rejects stale and premature responses and holds an unresolved call without cancelling", async () => {
    const ct = prepare();
    expect((await CL({ ct, action: "job_update", choice: "accept", version: "old" })).body.error).toBe("visit_state_changed");
    expect((await CL({ ct, action: "job_update", choice: "cancel", version })).code).toBe(400);
    rows[0].visit_date = nyDate(1);
    expect((await CL({ ct, action: "job_update", choice: "late", version })).body.error).toBe("check_visit_date");
    rows[0].visit_date = VISIT_DATE;
    for (const access of ["unreachable", "cancel_requested"]) {
      rows[0].job_response = { answer: "accepted", access };
      expect((await CL({ ct, action: "start_cleaning" })).code).toBe(409);
      expect((await CL({ ct, action: "submit", checklist: checklist() })).code).toBe(409);
      expect(rows[0].status).toBe("confirmed");
    }
    expect(piCalls).toHaveLength(0);
    expect(acceptedEmails.size).toBe(0);
  });

  it.each(["set_cleaner", "assign_confirm"])("revokes the previous link in the %s assignment even when both link writes fail", async (action) => {
    const ct = prepare();
    Object.assign(rows[0], { cleaner_id: "previous", cleaner_name: "Previous cleaner", job_response: { answer: "declined" } });
    let failedWrites = 0;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetchMock>) => {
      const init = args[1];
      if (init?.method === "PATCH" && typeof init.body === "string" && JSON.parse(init.body).cleaner_token_hash) {
        failedWrites++;
        return res(503, { message: "simulated link write failure" });
      }
      return fetchMock(...args);
    }));
    const reply = await BA({ action, booking_id: BID, confirmed_date: VISIT_DATE, confirmed_window: "midday", cleaner_id: CLEANER_ID });
    expect(failedWrites).toBeGreaterThanOrEqual(2);
    expect(rows[0]).toMatchObject({ cleaner_id: CLEANER_ID, cleaner_token_hash: null, cleaner_link_issuance: null });
    expect((await readAsCleaner(ct)).body.ok).not.toBe(true);
    expect(reply.body.url).toBeFalsy();
    expect(piCalls).toHaveLength(0);
  });

  it("checks other visits on the server before confirming an overlapping assignment", async () => {
    prepare();
    rows[0].status = "requested";
    rows[0].cleaner_id = null;
    rows[0].cleaner_name = null;
    evts = [];
    rows.push(baseRow({ id: "other-visit", booking_id: "other-booking", window: "midday", cleaner_id: CLEANER_ID, status: "confirmed", job_response: null }));
    const reply = await BA({ action: "assign_confirm", booking_id: BID, confirmed_date: VISIT_DATE, confirmed_window: "12 PM–2 PM", cleaner_id: CLEANER_ID });
    expect(reply.body.error).toBe("schedule_conflict");
    expect(rows[0].status).toBe("requested");
    expect(acceptedEmails.size).toBe(0);
  });
});

describe("cancellation policy fixed at booking", () => {
  function freeVisit() {
    const ct = confirmedWorld();
    rows[0].checklist = { ...checklist(), free_cancellation: true };
    return ct;
  }
  it.each(["owner", "client"])("allows a same-day cancellation via %s and blocks even a stale fee instruction", async who => {
    const ct = freeVisit();
    expect((await VSGET()).body).toMatchObject({ schedule_locked: false, cancel_fee_cents: 0 });
    const result = who === "owner"
      ? await BA({ action: "owner_cancel", booking_id: BID, cancellation_requested_by: "client", expected_fee_cents: 0 })
      : await VS({ action: "cancel", scope: "once", expected_fee_cents: 0 });
    expect(result.body).toMatchObject({ fee_cents: 0 });
    expect((await CL({ ct, action: "start_cleaning" })).code).toBe(409);
    const cancelled = evts.find(e => e.event === "visit_cancelled")!;
    expect(cancelled.detail).toMatchObject({ fee_cents: 0 });
    cancelled.detail = { fee_cents: 2500, confirmed_at_cancellation: true };
    expect((await BA({ action: "charge_fee", booking_id: BID })).body.error).toBe("no_fee_due");
    expect(piCalls).toHaveLength(0);
  });
  it("can recover a new booking's cancellation policy from its own journal", async () => {
    confirmedWorld();
    evts.push({ visit_id: ROW_ID, booking_id: BID, event: "visit_created", detail: { terms_version: "2026-12-18" }, created_at: new Date(Date.now() - 120000).toISOString() });
    expect((await VSGET()).body.cancel_fee_cents).toBe(0);
    expect((await VS({ action: "cancel", scope: "once", expected_fee_cents: 0 })).body.fee_cents).toBe(0);
  });
  it("requires a dated start, rejects cancellation afterwards and never bills for the start", async () => {
    const ct = freeVisit();
    const start = { ct, action: "start_cleaning" };
    rows[0].visit_date = nyDate(1);
    expect((await CL(start)).body.error).toBe("check_visit_date");
    rows[0].visit_date = VISIT_DATE;
    expect((await CL({ ct, action: "submit", checklist: checklist() })).body.error).toBe("start_required");
    expect((await CL(start)).body.ok).toBe(true);
    expect((await CL(start)).body.already).toBe(true);
    expect(evts.filter(e => e.event === "cleaning_started")).toHaveLength(1);
    expect(resendSubjects.filter(s => s.includes("Your cleaning has started"))).toHaveLength(1);
    expect((await VSGET()).body).toMatchObject({ schedule_locked: true, cleaning_started: true, report_preparing: false });
    expect((await VS({ action: "cancel", scope: "once", expected_fee_cents: 0 })).body.error).toBe("cleaning_started");
    expect((await BA({ action: "owner_cancel", booking_id: BID, cancellation_requested_by: "client", expected_fee_cents: 0 })).body.error).toBe("cleaning_started");
    expect((await CL({ ct, action: "checklist", checklist: checklist() })).body.ok).toBe(true);
    expect((await VSGET()).body.cleaning_started).toBe(true);
    expect((await CL({ ct, action: "submit", checklist: checklist() })).body.published).toBe(true);
    expect(piCalls).toHaveLength(0);
  });
});

describe("visit exceptions at report handoff", () => {
  const scope = () => buildWorkRooms({ bedrooms: "3", fullBaths: "2", halfBaths: "0", deep: false });
  it("never publishes a visit with every room skipped, including client-requested skips and a stale owner retry", async () => {
    const ct = confirmedWorld();
    const rooms = scope().map(room => ({ ...room, result: "skipped", client_requested_skip: true, skip_reason: "Client asked us not to clean." }));
    rows[0].checklist = { rooms: scope() };
    photos = [];
    for (let i = 0; i < 2; i++) {
      const response = await CL({ ct, action: "submit", checklist: { rooms } });
      expect(response.code).toBe(409);
      expect(response.body.error).toBe("no_work_completed");
    }
    expect(rows[0].status).toBe("confirmed");
    Object.assign(rows[0], { status: "report_submitted", report_status: "submitted", checklist: { rooms } });
    expect((await BA({ action: "send_report", booking_id: BID, reviewed_scope: true })).body.error).toBe("no_work_completed");
    expect(evts.some(e => e.event === "report_sent")).toBe(false);
    expect(rows[0].report_sent_at).toBeNull();
    expect(acceptedEmails.size).toBe(0);
    expect(piCalls).toHaveLength(0);
  });

  it("holds even a customer-requested skip until the owner confirms full-price agreement", async () => {
    const ct = confirmedWorld();
    const rooms = checklist().rooms.map((room, i) => i === 0 ? { ...room, result: "skipped", client_requested_skip: true, skip_reason: "Client asked to skip" } : room);
    photos = photos.filter(photo => photo.room !== "Kitchen");
    expect((await CL({ ct, action: "submit", checklist: { rooms } })).body).toMatchObject({ held: true, published: false });
    expect(rows[0].report_sent_at).toBeNull();
    expect((await BA({ action: "send_report", booking_id: BID })).body.error).toBe("scope_review_required");
    expect(reportEmailLink).toBe("");
    expect(piCalls).toHaveLength(0);
    expect((await BA({ action: "send_report", booking_id: BID, reviewed_scope: true })).code).toBe(200);
    expect(rows[0].report_status).toBe("sent");
    expect(piCalls).toHaveLength(0);
  });

  it("requires a separate scope review before releasing a report with unfinished paid work", async () => {
    const ct = confirmedWorld();
    const booked = checklist();
    booked.rooms[0].items.push({ label: "Inside oven cleaned", done: false });
    rows[0].checklist = booked;
    const edit = { rooms: booked.rooms.map((room,i) => i === 0 ? { ...room, items: room.items.slice(0,1), result: "partial", skip_reason: "The oven was hot" } : room) };
    const result = await CL({ ct, action: "submit", checklist: edit });
    expect(result.body).toMatchObject({ published: false, held: true });
    expect(rows[0].report_sent_at).toBeNull();
    expect((await BA({ action: "send_report", booking_id: BID })).body.error).toBe("scope_review_required");
    expect((await VSGET()).body).toMatchObject({ schedule_locked: true, report_preparing: true });
    expect(evts.some(e => e.event === "report_sent")).toBe(false);
    const reviewed = await BA({ action: "send_report", booking_id: BID, reviewed_scope: true });
    expect(reviewed.code).toBe(200);
    expect(rows[0].report_status).toBe("sent");
    expect(piCalls).toHaveLength(0);
  });

  it("reviews paid add-ons even when the cleaner says a customer requested the skip", () => {
    const rooms = buildWorkRooms({ deep: true, addons: { pets: true, interiorWindows: 2 } });
    expect(scopeReviewRooms(rooms.map(room => ({ ...room, result: "skipped", client_requested_skip: true }))).map(r => r.name))
      .toEqual(rooms.map(room => room.name));
    expect(scopeReviewRooms(rooms.map(room => ({ ...room, result: "complete" })))).toEqual([]);
  });

  it("blocks cancellation and date changes on both sides during a publication failure", async () => {
    const ct = confirmedWorld();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: Parameters<typeof fetchMock>[1]) =>
      new URL(url).host === "api.stripe.com" ? res(503, {}) : fetchMock(url, init)));
    const result = await CL({ ct, action: "submit", checklist: checklist() });
    expect(result.body.published).toBe(false);
    vi.stubGlobal("fetch", vi.fn(fetchMock));
    expect((await VSGET()).body).toMatchObject({ report_preparing: true, schedule_locked: true, cancel_fee_cents: 0 });
    for (const action of ["cancel", "accept_alt_date", "propose_date"]) {
      expect((await VS({ action, date: nyDate(3), expected_fee_cents: 2500 })).body.error).toBe("report_locked");
    }
    for (const by of ["client", "gatehouse"]) {
      expect((await BA({ action: "owner_cancel", booking_id: BID, cancellation_requested_by: by, expected_fee_cents: 2500 })).body.error).toBe("report_locked");
    }
    expect(rows[0]).toMatchObject({ report_status: "submitted", status: "report_submitted" });
    expect(evts.some(e => e.event === "visit_cancelled")).toBe(false);
    expect((await BA({ action: "send_report", booking_id: BID })).code).toBe(200);
    expect(rows[0].report_status).toBe("sent");
    expect(piCalls).toHaveLength(0);
  });

  it("honors Nursery before signing, filters existing photos, never requires excluded photos", async () => {
    const ct = confirmedWorld();
    const rooms = scope().map(r => ({ ...r, result: "complete" }));
    rows[0].checklist = { rooms };
    photos = rooms.map((r, i) => ({ ...basePhotos()[1], id: "room-" + i, room: r.name, storage_path: "r/after-" + i + ".jpg" }));
    expect((await VS({ action: "update_access", no_photo_zones: "Nursery" })).code).toBe(200);
    for (const name of ["Bedroom 1", "Bedroom 2", "Bedroom 3"]) {
      expect((await CL({ ct, action: "photo_sign", room: name, kind: "after" })).code).toBe(403);
    }
    const view = await call(cleanerHandler, { method: "GET", headers: {}, query: { ct } });
    expect((view.body.photos as Row[]).map(p => p.room)).toEqual(["Kitchen", "Bathroom 1", "Bathroom 2", "Living room"]);
    photos = photos.filter(p => !String(p.room).startsWith("Bedroom"));
    expect((await CL({ ct, action: "submit", checklist: { rooms } })).body.published).toBe(true);
  });

  it("fails closed on unknown names, respects exact rooms and allows a fully private completed cleaning", async () => {
    const ct = confirmedWorld();
    rows[0].checklist = { rooms: scope() };
    const sign = (room: string) => CL({ ct, action: "photo_sign", room, kind: "after" });
    expect((await VS({ action: "update_access", no_photo_zones: "Kitchen, blue playroom" })).code).toBe(200);
    expect((await sign("Bedroom 2")).code).toBe(403);
    expect((await VS({ action: "update_access", no_photo_zones: "Bedroom 2" })).code).toBe(200);
    expect((await sign("Bedroom 2")).code).toBe(403);
    expect((await sign("Bedroom 1")).code).toBe(200);
    expect((await VS({ action: "update_access", no_photo_zones: "x".repeat(201) })).code).toBe(400);
    expect(rows[0].no_photo_zones).toBe("Bedroom 2");
    expect((await VS({ action: "update_access", no_photo_zones: "No photos" })).code).toBe(200);
    photos = [];
    const rooms = scope().map(room => ({ ...room, result: "complete" }));
    expect((await CL({ ct, action: "submit", checklist: { rooms } })).body.published).toBe(true);
  });
});

describe("two-cleaner visit through the real handlers", () => {
  const partnerId = "roster-lee-2";
  const read = (ct: string) => call(cleanerHandler, { method: "GET", headers: {}, query: { ct } });
  const readCustomer = (handler: typeof visitHandler | typeof reportHandler, token: string) =>
    call(handler, { method: "GET", headers: {}, query: { bt: token } });

  // Only external service boundaries are fixtures. Leave the real price,
  // link, permissions, dispatch, room, publication and payment gates in place.
  function teamServices(mobileOrigin?: string) {
    let checkout: Row | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: Parameters<typeof fetchMock>[1]) => {
      const u = new URL(url);
      if (u.hostname === "api.stripe.com") {
        const fields = parseForm(init?.body);
        if (u.pathname === "/v1/customers") {
          if (init?.method !== "POST") return res(200, { data: [] });
          const customer: Cust = {
            id: "cus_team", name: fields.get("name")!, email: fields.get("email")!, pm: "",
            metadata: { gh_booking_id: fields.get("metadata[gh_booking_id]")!, gh_first_price_cents: fields.get("metadata[gh_first_price_cents]")! },
          };
          customers.push(customer);
          return res(200, customer);
        }
        if (u.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
          checkout = { mode: fields.get("mode"), customer: fields.get("customer"), client_reference_id: fields.get("client_reference_id") };
          // Only Stripe is simulated. Follow the success URL assembled by
          // the checkout handler and let card-status verify the return.
          const success = new URL(fields.get("success_url")!.replace("{CHECKOUT_SESSION_ID}", "cs_test_pair"));
          const url = mobileOrigin ? mobileOrigin + success.pathname + success.search : "https://checkout.example.com/fixture";
          return res(200, { id: "cs_test_pair", url });
        }
        if (u.pathname === "/v1/checkout/sessions/cs_test_pair") {
          customers[0].pm = "pm_pair";
          return res(200, { ...checkout, status: "complete", setup_intent: "seti_pair" });
        }
        if (u.pathname === "/v1/setup_intents/seti_pair") return res(200, { status: "succeeded", payment_method: "pm_pair" });
        if (u.pathname === "/v1/payment_methods/pm_replacement") {
          return res(200, { id: "pm_replacement", type: "card", customer: "cus_team", allow_redisplay: "always",
            card: { brand: "visa", last4: "1234" } });
        }
        if (u.pathname === "/v1/payment_methods/pm_pair") {
          return res(200, { id: "pm_pair", type: "card", customer: "cus_team", card: { brand: "visa", last4: "4242" } });
        }
      }
      if (u.hostname === "test.supabase.co") {
        if (u.pathname.endsWith("/gh_cleaners")) return res(200, applyFilters([
          { id: CLEANER_ID, name: "Ana Torres", active: true, phone: "+1 404 555 0100" },
          { id: partnerId, name: "Lee Smith", active: true, phone: "+1 404 555 0101" },
        ], u));
        if (u.pathname.endsWith("/rpc/gh_write_visit_entry")) {
          // Match the transaction boundary, including the compare-and-swap.
          // The fixture receives only ciphertext from the real visit handler.
          const args = JSON.parse(String(init?.body));
          const v = rows.find(row => row.id === args.p_id);
          if (!v || v.updated_at !== args.p_version) return res(200, { ok: false, error: "entry_changed" });
          const current = access.find(a => a.visit_id === v.id);
          const epoch = randomUUID();
          const updated_at = new Date(Math.max(Date.now(), Date.parse(args.p_version) + 1)).toISOString();
          const remove = args.p_action === "delete" || args.p_action === "later";
          if (remove) {
            access = access.filter(a => a.visit_id !== v.id);
            Object.assign(v, { entry_method: args.p_action === "later" ? "decide_later" : null,
              entry_detail: null, entry_notes: null, lockup_on: null });
          } else {
            const noteOnly = args.p_action === "note";
            const saved = current ?? { id: randomUUID(), visit_id: v.id, booking_id: v.booking_id, created_at: updated_at };
            if (!current) access.push(saved);
            Object.assign(saved, { entry_note: args.p_note || null, updated_at });
            if (!noteOnly || !current) Object.assign(saved, {
              entry_method: args.p_method, assigned_cleaner_id: args.p_cleaner,
              expires_at: args.p_expires, entry_secret: args.p_secret_action === "replace" ? args.p_secret
                : args.p_secret_action === "delete" ? null : current?.entry_secret ?? null,
            });
            if (!noteOnly) Object.assign(v, {
              entry_method: args.p_method === "arrange" ? "arrange_before" : args.p_method === "someone" ? "other_person" : "home",
              entry_detail: args.p_method === "arrange" ? v.entry_detail : null,
              entry_notes: null, lockup_on: args.p_lockup ?? null,
            });
          }
          const checklist = v.checklist as Row;
          delete checklist.email_access;
          delete checklist.email_access_source;
          if ((v.job_response as Row)?.access === "confirmed") (v.job_response as Row).access = null;
          Object.assign(v, { entry_epoch: epoch, entry_phone_epoch: null, updated_at,
            ...(checklist.started_at ? { entry_changed_after_start: true } : {}) });
          return res(200, { ok: true, epoch, updated_at });
        }
        if (u.pathname.endsWith("/rpc/gh_record_job_response")) {
          const args = JSON.parse(String(init?.body));
          const v = rows[0];
          if (args.p_id !== v.id || args.p_link !== v.cleaner_token_hash || args.p_version !== v.updated_at ||
              !["accept", "entry_confirmed", "unreachable"].includes(args.p_choice)) return res(200, { error: "visit_state_changed" });
          const reply = { answer: "accepted", late: false, access: args.p_choice === "entry_confirmed"
            ? "confirmed" : args.p_choice === "unreachable" ? "unreachable" : null };
          v.job_response = reply;
          if (reply.access === "confirmed") {
            v.entry_epoch ??= randomUUID();
            v.entry_phone_epoch = v.entry_epoch;
          } else if (reply.access === "unreachable") {
            v.entry_epoch = randomUUID();
            v.entry_phone_epoch = null;
          }
          v.updated_at = new Date(Date.parse(args.p_version) + 1).toISOString();
          return res(200, { ok: true, dispatch: { ...reply, today: true, version: v.updated_at } });
        }
      }
      return fetchMock(url, init);
    }));
  }

  const ownerPost = (body: Row) => call(ownerHandler, { method: "POST", body, headers: {
    authorization: AUTH, origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `198.51.100.${scenario}`,
  } });

  const promoRequest = (body: Row) => call(quoteHandler, { method: "POST", body, headers: {
    origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `192.0.2.${scenario}`,
  } });
  const previewPromo = (promo_code: string, price_cents = 51000) =>
    promoRequest({ action: "preview_promo", promo_code, price_cents });
  async function issuePromo(amount_cents = 30000) {
    const response = await ownerPost({ action: "create_promo", amount_cents });
    expect(response.code).toBe(200);
    expect(response.body).toMatchObject({ ok: true, amount_cents, expires_at: expect.any(Number) });
    const code = String(response.body.promo_code);
    expect(code).toMatch(/^[A-Z0-9]{16}$/);
    expect(JSON.stringify(evts)).not.toContain(code);
    return code;
  }
  const submitPromo = (promo_code: string, updates: Row = {}) => promoRequest({
    source: "quote", request_id: "657c3744-d1f3-4c3a-9870-33e43f489668",
    name: "Casey Client", email: EMAIL, phone: "7705550100", address: "123 Example St",
    city: "Sugar Hill", state: "GA", zip: "30518", date: nyDate(2),
    terms_consent: true, terms_version: "2026-12-18", photo_consent: true,
    bedrooms: "3", bathrooms: "2", full_baths: "2", half_baths: "0",
    service: "Deep", service_key: "deep", frequency: "onetime",
    price: "300", reviewed_price_cents: 30000, promo_code, ...updates,
  });

  it("issues a public promo only to the owner and never creates a request on preview", async () => {
    const body = { action: "create_promo", amount_cents: 30000 };
    expect((await call(ownerHandler, { method: "POST", headers: {}, body })).code).toBe(401);
    for (const amount_cents of [0, 49, 100.5, "30000", 100000000]) {
      expect((await ownerPost({ ...body, amount_cents })).code).toBe(400);
    }
    expect(evts).toHaveLength(0);
    const code = await issuePromo();
    for (const value of [code, code.toLowerCase()]) {
      const preview = await previewPromo(value);
      expect(preview.body).toMatchObject({ ok: true, amount_cents: 30000, expires_at: expect.any(Number) });
      expect(preview.body).not.toHaveProperty("promo_code");
    }
    expect(evts.filter(e => e.event === "promo_issued")).toHaveLength(1);
    expect(rows).toHaveLength(0);
    expect(resendSubjects).toHaveLength(0);
    expect(customers).toHaveLength(0);
  });

  it("blocks expired, invalid, non-discounting and tampered public promo requests", async () => {
    const code = await issuePromo();
    const invalid = (code[0] === "A" ? "B" : "A") + code.slice(1);
    for (const preview of [await previewPromo(invalid), await previewPromo(code, 30000), await previewPromo(code, 22000)]) {
      expect(preview.code).toBeGreaterThanOrEqual(400);
    }
    for (const updates of [
      { promo_code: invalid }, { reviewed_price_cents: 500, price: "5" }, { price: "5" }, { reviewed_price_cents: undefined },
      { request_id: undefined }, { terms_version: undefined }, { service_key: undefined }, { frequency: undefined },
      { phone: "" }, { bedrooms: "2" }, { bedrooms: "6" },
      { force_new_booking: true }, { source: "contact", message: "Test" },
    ]) expect([400, 409]).toContain((await submitPromo(code, updates)).code);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 72 * 3600000 + 1000);
      expect((await previewPromo(code)).code).toBeGreaterThanOrEqual(400);
      expect((await submitPromo(code)).code).toBeGreaterThanOrEqual(400);
    } finally {
      vi.useRealTimers();
    }
    expect(rows).toHaveLength(0);
    expect(resendSubjects).toHaveLength(0);
    expect(customers).toHaveLength(0);
  });

  it.each([undefined, "morning", "midday", "evening", "flexible"])("keeps the original arrival preference (%s) separate on checkout retries", async choice => {
    const code = await issuePromo();
    expect((await submitPromo(code, { arrival_preference: "guaranteed" })).code).toBe(400);
    expect(rows).toHaveLength(0);
    const first = await submitPromo(code, { arrival_preference: choice });
    expect(first.body).toMatchObject({ created: true, server_first: "300" });
    const retry = await submitPromo(code, { arrival_preference: choice ? undefined : "morning" });
    expect(retry.body.booking_id).toBe(first.body.booking_id);
    expect(retry.body.arrival_preference).toBe(choice);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "requested", window: null, visit_date: nyDate(2) });
    expect((rows[0].checklist as Row).arrival_request).toEqual(choice && { date: nyDate(2), choice });
    expect(piCalls).toHaveLength(0);
  });

  it("only adds agreed tasks to a matching one-time deep promo and binds retries to the selection", async () => {
    const code = await issuePromo();
    const selected = ["basement", "garage", "laundry", "all_windows", "details"];
    const order = (changes: Row) => submitPromo(code, { agreed_extras: selected, ...changes });
    for (const change of [
      { promo_code: undefined }, { promo_code: "" }, { service_key: "standard" },
      { frequency: "every2weeks" }, { agreed_extras: ["outdoor"] }, { agreed_extras: ["garage", "garage"] },
      { extra_zones: "Office" }, { addons: { interiorWindows: 1 } }, { email_entry: true, phone: "7705550100" },
      { email_entry: true, agreed_extras: undefined, phone: undefined, promo_code: undefined },
    ]) expect((await order(change)).code).toBe(400);
    expect(rows).toHaveLength(0);
    expect(resendSubjects).toHaveLength(0);
    const first = await order({});
    expect(first.body).toMatchObject({ created: true, server_first: "300" });
    const again = await order({ agreed_extras: [...selected].reverse() });
    expect(again.body.booking_id).toBe(first.body.booking_id);
    for (const change of [{ agreed_extras: ["garage"] }, { agreed_extras: undefined }]) {
      const other = await order(change);
      expect(other.code).toBeGreaterThanOrEqual(400);
      expect(other.body.bt).toBeUndefined();
    }
    expect(rows).toHaveLength(1);
    const scope = (rows[0].checklist as { rooms: { name: string; items: { label: string }[] }[] }).rooms;
    expect(scope.find(room => room.name === "Garage")?.items.map(i => i.label))
      .toEqual(["Floor swept", "Cobwebs removed", "Reachable surfaces wiped"]);
    expect(scope.filter(room => room.name === "Additional agreed work")).toHaveLength(1);
  });

  it("never submits at full price if storage fails while checking a public promo", async () => {
    const code = await issuePromo();
    expect((await previewPromo(code)).code).toBe(200);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: Parameters<typeof fetchMock>[1]) => {
      if (new URL(url).pathname.endsWith("/gh_events")) return res(503, { error: "offline" });
      return fetchMock(url, init);
    }));
    expect((await previewPromo(code)).code).toBe(503);
    expect((await submitPromo(code)).code).toBe(503);
    expect(rows).toHaveLength(0);
    expect(resendSubjects).toHaveLength(0);
  });

  it("pins a public promo to one request, allows a lost-response retry and keeps later visits at full price", async () => {
    const code = await issuePromo(12550);
    const request = (changes: Row = {}) => submitPromo(code, {
      price: "125.50", reviewed_price_cents: 12550, service: "Standard",
      service_key: "standard", frequency: "every2weeks", ...changes,
    });
    const first = await request();
    expect(first.body).toMatchObject({ created: true, server_first: "125.5", server_recurring: "189" });
    expect((await request()).body.booking_id).toBe(first.body.booking_id);
    expect((await previewPromo(code)).code).toBeGreaterThanOrEqual(400);
    for (const changes of [
      { request_id: "88b3ab5c-f8a9-4619-ae8d-a8519448d991" }, { email: "other@example.com" },
      { address: "456 Other St" }, { frequency: "onetime" },
    ]) {
      const other = await request(changes);
      expect(other.code).toBeGreaterThanOrEqual(400);
      expect(other.body.bt).toBeUndefined();
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ client_email: EMAIL, amount_cents: 12550 });
    expect(evts.filter(e => e.event === "visit_created")).toMatchObject([
      { detail: { first_total: 125.5, recurring_total: 189, quoted_cents: 18900, discount_cents: 6350 } },
    ]);
    expect(JSON.stringify([rows, evts, [...acceptedEmails.values()]])).not.toContain(code);
  });

  it("allows only one customer to claim a public promo when two submissions race", async () => {
    // Mirror the production unique (booking_id, visit_no) constraint.
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: Parameters<typeof fetchMock>[1]) => {
      if (new URL(url).pathname.endsWith("/gh_visits") && init?.method === "POST") {
        const data = JSON.parse(String(init.body));
        if (rows.some(v => v.booking_id === data.booking_id && v.visit_no === data.visit_no)) {
          return res(409, { code: "23505" });
        }
      }
      return fetchMock(url, init);
    }));
    const code = await issuePromo();
    const results = await Promise.all([
      submitPromo(code), submitPromo(code, { request_id: "cd11eeb4-9126-46f3-9059-19c3f17bbd34", email: "other@example.com" }),
    ]);
    expect(results.filter(r => r.code === 200 && r.body.bt)).toHaveLength(1);
    const rejected = results.find(r => r.code === 409);
    expect(rejected?.body).toEqual({
      ok: false, requestId: expect.any(String), errors: { promo_code: expect.stringContaining("already been used") },
    });
    expect(rows).toHaveLength(1);
    for (const value of [EMAIL, "other@example.com", rows[0].booking_id, rows[0].id, code]) {
      expect(JSON.stringify(rejected?.body)).not.toContain(String(value));
    }
    expect(rows[0]).toMatchObject({ amount_cents: 30000, client_email: results[0].body.bt ? EMAIL : "other@example.com" });
    expect(evts.filter(e => e.event === "visit_created")).toHaveLength(1);
  });

  type RequestKind = "web" | "invite" | "promo";
  async function bookPair(kind: RequestKind = "web", publicPromo?: string) {
    teamServices();
    const date = nyDate(2);
    const headers = { origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `192.0.2.${scenario}` };
    const amount = publicPromo ? 30000 : kind === "web" ? 51000 : kind === "invite" ? 40000 : 27000;
    const quoteData: Row = {
      source: "quote", request_id: "85d12987-0734-403b-a7b4-608961b755a0",
      name: "Casey Client", email: EMAIL, phone: kind === "web" ? "7705550100" : "", sms_consent: false,
      address: "123 Example St", city: "Sugar Hill", state: "GA", zip: "30518", date,
      terms_consent: true, photo_consent: true, terms_version: "2026-12-18",
      service: "Deep", service_key: "deep", frequency: "onetime", bedrooms: "4", bathrooms: "3.5", full_baths: "3", half_baths: "1",
      price: String(amount / 100), reviewed_price_cents: amount,
      addons: { insideOven: true, insideFridge: true, insideCabinets: true, interiorWindows: 12, pets: true },
    };
    const request = (overrides: Row = {}) => call(quoteHandler, { method: "POST", headers, body: { ...quoteData, ...overrides } });
    if (kind === "web") {
      quoteData.extra_zones = "Finished basement, Garage, Laundry room";
      if (publicPromo) quoteData.promo_code = publicPromo;
    } else {
      // Deep cleaning includes all three appliance/cabinet tasks without extra flags.
      quoteData.addons = { interiorWindows: 12, pets: true };
      const invite = await ownerPost({
        action: "create_invite", email: EMAIL, zip: "30518", amount_cents: kind === "promo" ? 51000 : amount,
        bedrooms: 4, full_baths: 3, half_baths: 1, windows: 12, pets: true, garage: true, basement: true, laundry: true,
        ...(kind === "promo" ? { promo_amount_cents: amount } : {}),
      });
      expect(invite.code).toBe(200);
      quoteData.invite = new URL(String(invite.body.url)).hash.slice("#invite=".length);
      expect(quoteData.invite).toBeTruthy();
      const preview = (code?: unknown) => call(quoteHandler, { method: "POST", headers,
        body: { action: "preview_invite", invite: quoteData.invite, promo_code: code } });
      const previewed = (await preview()).body.quote;
      expect(previewed).toMatchObject({ has_promo: kind === "promo", amount_cents: kind === "promo" ? 51000 : amount });
      for (const field of ["email", "id", "promo_code", "promo_digest", "promo_amount_cents"]) {
        expect(previewed).not.toHaveProperty(field);
      }
      if (kind === "promo") {
        expect(invite.body.promo_code).toBeTruthy();
        expect((await preview("INVALID-CODE")).code).toBe(400);
        expect((await preview(invite.body.promo_code)).body.quote).toMatchObject({ promo_amount_cents: amount });
        expect((await request()).code).toBe(400);
        expect((await request({ promo_code: "INVALID-CODE" })).code).toBe(400);
        quoteData.promo_code = invite.body.promo_code;
      }
      expect((await request({ email: "other@example.com" })).code).toBe(400);
      expect((await request({ price: "5", reviewed_price_cents: 500 })).code).toBe(400);
      expect((await request({ bedrooms: "5" })).code).toBe(400);
      expect((await request({ phone: "7705550100", sms_consent: true })).code).toBe(400);
      expect(rows).toHaveLength(0);
      expect(customers).toHaveLength(0);
    }
    const quote = await request();
    expect(quote.body).toMatchObject({ created: true, server_first: String(amount / 100) });
    expect(rows).toHaveLength(1);
    const bid = String(quote.body.booking_id), client = String(quote.body.bt);
    expect(rows[0]).toMatchObject({ amount_cents: amount, booking_id: bid, status: "requested" });
    if (kind !== "web") {
      expect((await request({ address: "456 Other St" })).code).toBe(409);
      const retry = await request({ request_id: "85d12987-0734-403b-a7b4-608961b755a1" });
      expect(retry.body.booking_id).toBe(bid);
      expect(rows).toHaveLength(1);
      expect(rows[0].sms_opt_in_phone).toBeFalsy();
      expect(evts.filter(e => e.event === "visit_created")).toHaveLength(1);
      expect(evts.find(e => e.event === "visit_created")?.detail).toMatchObject({
        email_only: true, quoted_cents: kind === "promo" ? 51000 : amount, discount_cents: kind === "promo" ? 24000 : 0,
      });
    }
    // Database column defaults omitted by the in-memory PostgREST fixture.
    rows[0] = baseRow({ ...rows[0], job_response: null, entry_epoch: null, entry_phone_epoch: null, updated_at: new Date().toISOString() });
    const checkout = await call(checkoutHandler, { method: "POST", headers, body: { bt: client } });
    expect(checkout.body).toMatchObject({ ok: true, booking_id: bid });
    expect(customers[0].metadata.gh_first_price_cents).toBe(String(amount));
    const card = await call(cardStatusHandler, { method: "GET", headers, query: { bt: client, session_id: "cs_test_pair" } });
    expect(card.body).toMatchObject({ verified: true, status: "saved" });
    expect(piCalls).toHaveLength(0);
    expect((await BA({ action: "approve_request", booking_id: bid })).body.request_approved).toBe(true);
    const assignment = { action: "assign_confirm", booking_id: bid, cleaner_id: CLEANER_ID, partner_id: partnerId,
      confirmed_date: date, confirmed_window: "morning" };
    expect((await BA(assignment)).code).toBe(200);
    expect((await BA(assignment)).code).toBe(200);
    expect(evts.filter(e => e.event === "confirmation_email_sent")).toHaveLength(1);
    expect(rows[0].cleaner_profile).toMatchObject({ partner: { id: partnerId, name: "Lee Smith" } });
    const links = await BA({ action: "get_cleaner_link", booking_id: bid });
    expect(links.code).toBe(200);
    const token = (url: unknown) => new URL(String(url)).searchParams.get("ct")!;
    const lead = token(links.body.url), partner = token(links.body.partner_url);
    expect(Boolean(lead && partner && lead !== partner)).toBe(true);
    const customer = await readCustomer(visitHandler, client);
    expect((customer.body.cleaner as Row).name).toEqual(expect.stringMatching(/Ana.*Lee/));
    expect(JSON.stringify(customer.body).includes(partner)).toBe(false);
    return { date, bid, lead, partner, client, amount };
  }

  // No delivery calls. Check the real journal inputs used by gh_quo_phone,
  // gh_quo_schedule and gh_quo_report. This does not prove carrier delivery.
  it.each([
    ["public", true], ["public", false], ["private", false],
  ] as const)("Quo %s deep cleaning, USD 300, email entry, SMS consent %s", async (kind, texts) => {
    const { QUO_QUOTE_SMS, QUO_QUOTE_SMS_TEXT } = await import("../lib/smsDisclosure");
    const { formatQuoMessage, quoVisitLink } = await import("../../api/_quo_messages");
    vi.stubEnv("QUO_SMS_MODE", "pilot");
    vi.stubEnv("VERCEL_ENV", "development");
    teamServices();
    const date = nyDate(2), privateOffer = kind === "private";
    const agreed = ["basement", "garage", "laundry", "details", "all_windows"];
    const common = { bedrooms: "4", bathrooms: "3", full_baths: "3", half_baths: "1", date };
    let code: string, fields: Row;
    if (privateOffer) {
      const invite = await ownerPost({
        action: "create_invite", email: EMAIL, zip: "30518", amount_cents: 51000, promo_amount_cents: 30000,
        bedrooms: 4, full_baths: 3, half_baths: 1, windows: 12, pets: true, garage: true, basement: true, laundry: true,
      });
      expect(invite.code).toBe(200);
      code = String(invite.body.promo_code);
      fields = { invite: new URL(String(invite.body.url)).hash.slice("#invite=".length),
        phone: undefined, addons: { interiorWindows: 12, pets: true } };
    } else {
      code = await issuePromo();
      fields = { email_entry: true, agreed_extras: agreed, addons: { interiorWindows: 0, pets: true },
        sms_consent: texts, sms_version: QUO_QUOTE_SMS.version, phone: texts ? "7705550100" : undefined };
      const invalid = await submitPromo(code, { ...common, ...fields, phone: texts ? undefined : "7705550100" });
      expect(invalid.code).toBe(400);
      expect(rows).toHaveLength(0);
    }
    const quote = await submitPromo(code, { ...common, ...fields });
    expect(quote.body).toMatchObject({ created: true, server_first: "300" });
    expect(rows).toHaveLength(1);
    const booking_id = String(quote.body.booking_id), bt = String(quote.body.bt);
    expect(rows[0]).toMatchObject({ booking_id, amount_cents: 30000, checklist: { email_only: true } });
    const created = evts.find(e => e.event === "visit_created")?.detail as Row;
    expect(created.email_only).toBe(true);
    if (!privateOffer) expect(created.agreed_extras).toEqual(expect.arrayContaining(agreed));

    const clientMail = (subject: string) => {
      const out = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "https://api.resend.com/emails")
        .map(([, init]) => JSON.parse(String(init?.body))).filter(m => m.subject.startsWith(subject));
      expect(out).toHaveLength(1);
      expect(out[0].to).toEqual([EMAIL]);
      const text = String(out[0].text);
      expect(text.includes("$300")).toBe(true);
      expect(text.includes(code)).toBe(false);
      expect(text.includes("Your cleaner will call")).toBe(false);
      return text;
    };
    const request = clientMail("Request received");
    expect(request.includes("arrange entry by email")).toBe(true);
    if (!privateOffer) expect(request.includes("All safely reachable interior windows")).toBe(true);
    rows[0] = baseRow({ ...rows[0], job_response: null, entry_epoch: null, entry_phone_epoch: null, updated_at: new Date().toISOString() });
    const headers = { origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `192.0.2.${scenario}` };
    expect((await call(checkoutHandler, { method: "POST", headers, body: { bt } })).body.ok).toBe(true);
    expect(customers[0].metadata.gh_first_price_cents).toBe("30000");
    expect((await call(cardStatusHandler, { method: "GET", headers, query: { bt, session_id: "cs_test_pair" } })).body.status).toBe("saved");
    expect(piCalls).toHaveLength(0);
    expect((await BA({ action: "approve_request", booking_id })).body.request_approved).toBe(true);
    const assignment = { action: "assign_confirm", booking_id, cleaner_id: CLEANER_ID, partner_id: partnerId,
      confirmed_date: date, confirmed_window: "morning" };
    for (let n = 0; n < 2; n++) expect((await BA(assignment)).code).toBe(200);
    const confirmed = clientMail("Your cleaning is confirmed");
    expect(confirmed.includes("confirm entry by email")).toBe(true);
    expect(confirmed.includes("Ana Torres & Lee Smith")).toBe(true);
    expect(evts.filter(e => e.event === "visit_confirmed")).toHaveLength(1);
    expect(evts.find(e => e.event === "visit_confirmed")?.detail).toMatchObject({
      date, window: rows[0].window, arrival_start: expect.stringMatching(/^\d\d:\d\d$/),
    });
    const checkQuoInputs = (kind: "confirmed" | "report") => {
      const contacts = evts.filter(e => e.event === "client_contact");
      if (!texts) { expect(contacts).toHaveLength(0); return; }
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({ actor: "client", visit_id: rows[0].id,
        detail: { phone: "7705550100", sms_consent: { granted: true, source: "/quote", mode: "quo",
          version: QUO_QUOTE_SMS.version, text: QUO_QUOTE_SMS_TEXT } } });
      const payload = { kind, link_token: "a".repeat(32), date, window: String(rows[0].window),
        name: String(rows[0].cleaner_name).trim().split(" ")[0], ...(kind === "report" ? {
          report_at: String(rows[0].report_sent_at), deadline: new Date(Date.now() + 86400000).toISOString(),
        } : {}) };
      const content = formatQuoMessage(payload, quoVisitLink(payload));
      expect(Boolean(content?.includes(kind === "confirmed" ? "Confirmed: Ana" : "Your cleaning report is ready"))).toBe(true);
      expect(Boolean(content?.includes("Reply STOP"))).toBe(true);
      expect(Boolean(content?.includes(code))).toBe(false);
    };
    checkQuoInputs("confirmed");
    const links = (await BA({ action: "get_cleaner_link", booking_id })).body;
    const [lead, partner] = [links.url, links.partner_url].map(url => new URL(String(url)).searchParams.get("ct")!);
    expect(Boolean(lead && partner && lead !== partner)).toBe(true);
    const instructions = (await readCustomer(visitHandler, bt)).body;
    expect((await call(visitHandler, { method: "POST", headers, body: {
      bt, action: "save_entry", method: "someone", entry_revision: instructions.entry_revision,
    } })).body.entry_saved).toBe(true);
    const entry = () => ownerPost({ action: "email_access", visit_id: rows[0].id, revision: rows[0].updated_at });
    expect((await entry()).code).toBe(409);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(date + "T16:00:00Z"));
      for (const ct of [lead, partner]) {
        expect((await read(ct)).body).toMatchObject({ email_pending: true, restricted: true, visit: { address: null, client_phone: null } });
      }
      const version = ((await read(lead)).body.dispatch as Row).version;
      const accept = (await CL({ ct: lead, action: "job_update", choice: "accept", version })).body.dispatch as Row;
      expect(accept.answer).toBe("accepted");
      expect((await CL({ ct: lead, action: "job_update", choice: "entry_confirmed", version: accept.version })).code).toBe(409);
      expect((await CL({ ct: lead, action: "start_cleaning" })).body.error).toBe("email_access_pending");
      expect((await entry()).code).toBe(200);
      expect(evts.filter(e => e.event === "email_access_confirmed")).toHaveLength(1);
      expect((await CL({ ct: lead, action: "start_cleaning" })).code).toBe(200);
      for (const ct of [partner, lead]) {
        const { body } = await read(ct);
        expect(body.visit).toMatchObject({ client_phone: null, address: expect.stringContaining("123 Example St") });
        expect(JSON.stringify(body).includes("7705550100")).toBe(false);
        const rooms = (body.checklist as { rooms: ReturnType<typeof buildWorkRooms> }).rooms.map(room => ({
          name: room.name, result: "complete", items: room.items.map(item => ({ ...item, done: true })),
        }));
        expect(rooms.length).toBeGreaterThan(0);
        expect((await CL({ ct, action: "checklist", checklist: { rooms }, checklist_revision: body.checklist_revision })).code).toBe(200);
        for (const room of rooms) await upload(ct, room.name);
        const latest = (await read(ct)).body;
        const done = await CL({ ct, action: "submit", checklist: { rooms }, checklist_revision: latest.checklist_revision });
        expect(done.body).toMatchObject(ct === lead ? { published: true } : { partner_done: true });
        if (ct === partner) expect(reportEmailLink).toBe("");
      }
      const report = clientMail("Your cleaning report is ready");
      expect(report.includes("24 hours")).toBe(true);
      expect(report.includes("charges your card $300")).toBe(true);
      expect(rows[0]).toMatchObject({ status: "report_sent", report_status: "sent", report_email_id: expect.any(String) });
      const publication = evts.filter(e => e.event === "report_sent");
      expect(publication).toHaveLength(1);
      expect(publication[0].detail).toMatchObject({ email_sent: true, report_sent_at: rows[0].report_sent_at });
      checkQuoInputs("report");
      const token = new URL(reportEmailLink).searchParams.get("bt")!;
      const current = (await call(reportHandler, { method: "GET", headers, query: { bt: token } })).body;
      expect(current).toMatchObject({ state: "awaiting", amount_cents: 30000 });
      expect(piCalls).toHaveLength(0);
      const approved = await call(reportHandler, { method: "POST", headers, body: {
        bt: token, action: "approve", seen_publication_id: current.publication_id,
      } });
      expect(approved.code).toBe(200);
      expect(piCalls).toEqual([expect.objectContaining({ ok: true, amount: "30000", booking: booking_id })]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps an email-only private quote out of the phone repair workflow", async () => {
    const { bid } = await bookPair("promo");
    const result = await BA({ action: "set_client_phone", booking_id: bid, client_phone: "7705550100" });
    expect(result.code).toBe(409);
    expect(result.body.error).toBe("email_only");
    expect(evts.some(e => e.event === "client_contact")).toBe(false);
  });

  it("uses the private visit total for confirmation even when Stripe still shows the old amount", async () => {
    const { bid } = await bookPair("promo");
    customers[0].metadata.gh_first_price_cents = "51000";
    expect((await BA({ action: "resend_confirmation", booking_id: bid })).body.email_sent).toBe(true);
    const sent = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "https://api.resend.com/emails");
    const message = JSON.parse(String(sent.at(-1)?.[1]?.body));
    expect(message.text.includes("Price for this visit: $270")).toBe(true);
    expect(message.text.includes("$510")).toBe(false);
    expect(message.text.includes("confirm entry by email")).toBe(true);
    expect(piCalls).toHaveLength(0);
  });

  it("previews complementary room names before email confirmation without opening the home", async () => {
    const { lead, partner } = await bookPair("promo");
    const pending = await Promise.all([read(lead), read(partner)]);
    const [a, b] = pending.map(r => r.body.team as { own_rooms: string[]; other_rooms: string[] });
    expect(a.own_rooms).toEqual(b.other_rooms);
    expect(b.own_rooms).toEqual(a.other_rooms);
    const names = (rows[0].checklist as ReturnType<typeof checklist>).rooms.map(r => r.name);
    expect([...a.own_rooms, ...b.own_rooms].sort()).toEqual(names.sort());
    for (const { body } of pending) {
      expect(body).toMatchObject({ restricted: true, editable: false, email_pending: true, checklist: { rooms: [] },
        photos: [], visit: { address: null, client_name: null, client_phone: null, entry: null } });
    }
  });

  it("flags unfinished agreed garage, basement and laundry work on the private quote", async () => {
    await bookPair("promo");
    const extras = (rows[0].checklist as ReturnType<typeof checklist>).rooms.filter(r =>
      ["Garage", "Finished basement", "Laundry room"].includes(r.name));
    expect(extras).toHaveLength(3);
    for (const result of ["partial", "skipped"] as const) {
      expect(scopeReviewRooms(extras.map(r => ({ ...r, result, client_requested_skip: true })))).toHaveLength(3);
    }
    expect(scopeReviewRooms(extras.map(r => ({ ...r, result: "complete" })))).toHaveLength(0);
  });

  it("keeps a finished partner's photo opt-out when a client later relaxes restrictions", async () => {
    const lead = confirmedWorld();
    Object.assign(rows[0], { updated_at: new Date().toISOString(),
      cleaner_profile: { lead_name: "Ana Torres", partner: { id: partnerId, name: "Lee Smith" } } });
    const links = await BA({ action: "get_cleaner_link", booking_id: BID });
    const partner = new URL(String(links.body.partner_url)).searchParams.get("ct")!;
    photos = photos.filter(ph => ph.room !== "Bathrooms");
    expect((await VS({ action: "update_access", no_photo_zones: "Bathrooms" })).code).toBe(200);
    const finish = async (ct: string) => {
      const { body } = await read(ct);
      return CL({ ct, action: "submit", checklist: body.checklist, checklist_revision: body.checklist_revision });
    };
    expect((await finish(partner)).body.partner_done).toBe(true);
    expect((await VS({ action: "update_access", no_photo_zones: "" })).code).toBe(200);
    expect(rows[0].no_photo_zones).toBe("");
    expect((await finish(lead)).body).toMatchObject({ ok: true, published: true });
    expect((rows[0].checklist as ReturnType<typeof checklist>).rooms[1]).toMatchObject({ name: "Bathrooms", no_photos: true });
    expect(evts.filter(e => e.event === "report_sent")).toHaveLength(1);
  });

  it("reopens only the responsible cleaner for a held room, never the other report", async () => {
    const lead = confirmedWorld();
    Object.assign(rows[0], { updated_at: new Date().toISOString(),
      cleaner_profile: { lead_name: "Ana", partner: { id: partnerId, name: "Lee" } } });
    const links = await BA({ action: "get_cleaner_link", booking_id: BID });
    const partner = new URL(String(links.body.partner_url)).searchParams.get("ct")!;
    const a = (await read(lead)).body, b = (await read(partner)).body;
    const first = { ct: lead, action: "submit", checklist_revision: a.checklist_revision, checklist: a.checklist };
    expect((await CL(first)).body.published).toBe(false);
    const incomplete = { ct: partner, action: "submit", checklist_revision: b.checklist_revision,
      checklist: { rooms: [{ ...checklist().rooms[1], result: "partial", skip_reason: "Sink not finished" }] } };
    expect((await CL(incomplete)).body.held).toBe(true);
    expect((await BA({ action: "return_report", booking_id: BID, correction_room: "Bathrooms", note: "Finish the sink" })).code).toBe(200);
    expect((await CL(incomplete)).body.error).toBe("checklist_stale");
    expect((await CL({ ...first, action: "checklist" })).body.error).toBe("report_locked");
    expect((await read(lead)).body).toMatchObject({ editable: false, photos: [] });
    const pending = (await read(partner)).body;
    expect(pending).toMatchObject({ editable: true, checklist: { correction: { room: "Bathrooms" } } });
    const fixed = { ct: partner, checklist_revision: pending.checklist_revision, checklist: b.checklist };
    const saved = await CL({ ...fixed, action: "checklist" });
    expect(saved.code).toBe(200);
    expect(rows[0].report_status).toBe("returned");
    expect((await CL({ ...fixed, action: "submit", checklist_revision: saved.body.checklist_revision })).body.published).toBe(true);
    expect(evts.filter(e => e.event === "report_sent")).toHaveLength(1);
    expect((rows[0].checklist as ReturnType<typeof checklist>).rooms).toEqual(checklist().rooms);
    expect(piCalls).toHaveLength(0);
  });

  it("keeps a complaint follow-up limited to its assigned room, with new evidence and one payment", async () => {
    const lead = sentWorld();
    Object.assign(rows[0], { updated_at: new Date().toISOString(), entry_method: "home",
      cleaner_profile: { lead_name: "Ana", partner: { id: partnerId, name: "Lee" } },
      checklist: { ...checklist(), lead_done: "accepted", partner_done: "accepted" } });
    const pair = await BA({ action: "get_cleaner_link", booking_id: BID });
    const partner = new URL(String(pair.body.partner_url)).searchParams.get("ct")!;
    expect((await RP({ action: "issue", reason: "Bathroom sink" })).body.state).toBe("issue_open");
    expect((await BA({ action: "issue_arrange_reclean", booking_id: BID, resolution: "Clean the sink", reclean_date: nyDate(0) })).code).toBe(200);
    expect((await BA({ action: "return_report", booking_id: BID, correction_room: "Bathrooms", note: "Clean sink" })).code).toBe(200);
    const link = await BA({ action: "get_cleaner_link", booking_id: BID });
    expect(link.body.partner_url).toBeUndefined();
    const ct = new URL(String(link.body.url)).searchParams.get("ct")!;
    for (const previous of [lead, partner]) expect((await read(previous)).body.ok).not.toBe(true);
    const pending = (await read(ct)).body;
    expect(pending.entry_authorized).toBe(false);
    expect((await CL({ ct, action: "submit" })).body.error).toBe("entry_not_confirmed");
    expect((await CL({ ct, action: "photo_sign", room: "Bathrooms" })).body.error).toBe("entry_not_confirmed");
    expect((await CL({ ct, action: "confirm_reclean_entry", version: pending.reclean_entry_revision })).code).toBe(200);
    const work = (await read(ct)).body;
    expect(work.entry_authorized).toBe(true);
    expect(work).toMatchObject({ team_follow_up: true, photos: [], checklist: { rooms: [{ name: "Bathrooms" }] } });
    expect((await CL({ ct, action: "checklist", checklist: checklist() })).code).toBe(400);
    expect((await CL({ ct, action: "photo_sign", room: "Kitchen" })).code).toBe(403);
    const submit = { ct, action: "submit", checklist: { rooms: [checklist().rooms[1]] }, checklist_revision: work.checklist_revision };
    expect((await CL(submit)).body.error).toBe("rooms_incomplete");
    await upload(ct, "Bathrooms");
    expect((await CL(submit)).body).toMatchObject({ held: true, published: false });
    expect((rows[0].checklist as ReturnType<typeof checklist>).rooms).toEqual(checklist().rooms);
    expect((await BA({ action: "send_report", booking_id: BID, resolve_issue: true })).code).toBe(200);
    const report = (await RPGET()).body;
    expect(report.charge_timer_blocked).toBe(true);
    expect(piCalls).toHaveLength(0);
    expect((await RP({ action: "approve", seen_publication_id: report.publication_id })).body.state).toBe("paid");
    expect(piCalls).toHaveLength(1);
  });

  function clientEntry(client: string) {
    const headers = { "x-forwarded-for": `192.0.2.${scenario}` };
    const visit = async () => (await call(visitHandler, { method: "GET", headers, query: { bt: client } })).body;
    const write = (action: string, entry_revision: unknown, fields: Row = {}) =>
      call(visitHandler, { method: "POST", headers, body: { bt: client, action, entry_revision, ...fields } });
    return { visit, write };
  }

  it("shares only explicit team instructions after access and rejects stale, private or late edits", async () => {
    const { date, client, lead, partner } = await bookPair("promo");
    const { visit, write } = clientEntry(client);
    const save = (data: Row, team_note: string) => write("save_team_note", data.entry_revision,
      { team_note, team_note_version: data.team_note_version });
    const privateNote = "Use the side entrance.";
    const text = "Bedroom 1 is upstairs. Please clean it last.";
    expect((await write("save_entry", (await visit()).entry_revision,
      { method: "arrange", secret_action: "replace", secret: "fixture-private-A", note: privateNote })).code).toBe(200);
    const before = await visit();
    expect(before.team_note_version).toBeTruthy();
    for (const bad of ["Use fixture-private-A", "key behind planter", "4 3 2 1", "Door code ABC"]) {
      expect((await save(before, bad)).body.error).toBe("private_team_note");
    }
    expect((await save(before, "x".repeat(501))).code).toBe(400);
    expect((await save(before, "Earlier instructions")).code).toBe(200);
    expect((await save(before, "Lost edit")).code).toBe(409);
    expect((await save(await visit(), "")).body.team_note).toBe("");
    expect((await save(await visit(), text)).body.team_note).toBe(text);
    for (const ct of [lead, partner]) expect(JSON.stringify((await read(ct)).body)).not.toContain(text);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(date + "T16:00:00Z"));
      expect((await write("confirm_access", (await visit()).entry_revision)).code).toBe(200);
      const latest = await visit();
      for (const ct of [lead, partner]) {
        const result = (await read(ct)).body;
        expect(result.visit).toMatchObject({ team_note: text });
        expect(JSON.stringify(result).includes(privateNote)).toBe(ct === lead);
        expect(JSON.stringify(result).includes("fixture-private-A")).toBe(ct === lead);
      }
      expect((await CL({ ct: lead, action: "start_cleaning" })).code).toBe(200);
      expect((await save(latest, "Too late")).code).toBe(409);
      expect((await read(partner)).body.visit).toMatchObject({ team_note: text });
      expect(JSON.stringify(evts)).not.toContain(text);
      expect(piCalls).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(["web", "promo"] as const)("revokes today’s %s entry on replacement and deletion, even on late confirmation", async kind => {
    const { date, bid, client, lead, partner } = await bookPair(kind);
    const emailOnly = kind === "promo";
    const { visit, write } = clientEntry(client);
    const save = async (secret: string) => write("save_entry", (await visit()).entry_revision,
      { method: "arrange", secret_action: "replace", secret, lockup_on: date });
    const confirm = (entryRevision: unknown, phoneRevision: unknown) => emailOnly
      ? write("confirm_access", entryRevision)
      : CL({ ct: lead, action: "job_update", choice: "entry_confirmed", version: phoneRevision });
    const start = () => CL({ ct: lead, action: "start_cleaning" });
    const first = "fixture-guest-A", second = "fixture-guest-B";
    const assertHidden = (value: unknown) => {
      const text = JSON.stringify(value);
      expect(text.includes(first) || text.includes(second)).toBe(false);
    };
    const held = async () => {
      for (const ct of [lead, partner]) {
        const { body } = await read(ct);
        expect(body.ok).toBe(true);
        expect(body.entry_authorized).not.toBe(true);
        if (emailOnly) expect(body).toMatchObject({ email_pending: true, visit: { address: null } });
        assertHidden(body);
      }
      expect((await start()).code).toBe(409);
    };
    const disclosedOnlyToLead = async (code: string) => {
      const response = (await read(lead)).body;
      expect(response.entry_authorized).toBe(true);
      expect(((response.visit as Row).entry as Row)?.secret === code).toBe(true);
      const teammate = (await read(partner)).body;
      expect(teammate.entry_authorized).toBe(true);
      expect((teammate.visit as Row).entry).toBeNull();
      const preview = await call(cleanerHandler, { method: "GET", headers: {}, query: { ct: lead, pv: "1" } });
      const owner = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH },
        query: { view: "detail", visit_id: rows[0].id } });
      expect(owner.code).toBe(200);
      assertHidden([teammate, preview.body, (await read(client)).body, owner.body, await visit()]);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // 03:30 UTC is still yesterday in Atlanta in both winter and summer.
      vi.setSystemTime(new Date(date + "T03:30:00Z"));
      expect((await save(first)).body.entry_saved).toBe(true);
      await held();
      expect((await confirm((await visit()).entry_revision, rows[0].updated_at)).code).toBe(409);
      vi.setSystemTime(new Date(date + "T13:00:00Z"));
      await held();
      const old = await visit(), oldVersion = rows[0].updated_at;
      const firstConfirmation = () => confirm(old.entry_revision, oldVersion);
      expect((await firstConfirmation()).code).toBe(200);
      await disclosedOnlyToLead(first);
      expect((await save(second)).body.entry_saved).toBe(true);
      expect((await firstConfirmation()).code).toBe(409);
      await held();
      const next = await visit();
      expect(next.entry_revision).not.toBe(old.entry_revision);
      const newVersion = rows[0].updated_at;
      expect((await confirm(next.entry_revision, newVersion)).code).toBe(200);
      await disclosedOnlyToLead(second);
      const beforeDelete = await visit();
      expect((await write("delete_entry", beforeDelete.entry_revision)).code).toBe(200);
      expect(access).toHaveLength(0);
      expect((await confirm(next.entry_revision, newVersion)).code).toBe(409);
      if (emailOnly) {
        expect((await visit()).email_access_confirmed).toBe(false);
        expect((await ownerPost({ action: "email_access", visit_id: rows[0].id, revision: rows[0].updated_at })).code).toBe(409);
        expect(evts.filter(e => e.event === "client_access_confirmed")).toHaveLength(2);
      } else {
        expect(((await read(lead)).body.dispatch as Row).access).toBeNull();
        expect((await confirm(undefined, rows[0].updated_at)).code).toBe(409);
      }
      await held();
      expect((await save(first)).body.entry_saved).toBe(true);
      expect((await confirm((await visit()).entry_revision, rows[0].updated_at)).code).toBe(200);
      const cancel = await BA({ action: "owner_cancel", booking_id: bid, cancellation_requested_by: "gatehouse", expected_fee_cents: 0 });
      expect(cancel.body.fee_cents).toBe(0);
      expect(access).toHaveLength(0);
      for (const ct of [lead, partner]) {
        const closed = (await read(ct)).body;
        expect(closed.entry_authorized).not.toBe(true);
        assertHidden(closed);
      }
      expect((await start()).code).toBe(409);
      assertHidden([evts, customers, rows, ...acceptedEmails.values(), vi.mocked(fetch).mock.calls,
        vi.mocked(console.log).mock.calls, vi.mocked(console.error).mock.calls]);
      expect(piCalls).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("requires a fresh call on legacy visits even when the unversioned answer looks identical", async () => {
    const { date, client, lead } = await bookPair("web");
    const { visit, write } = clientEntry(client);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(date + "T13:00:00Z"));
      expect((await write("save_entry", (await visit()).entry_revision, { method: "home" })).code).toBe(200);
      Object.assign(rows[0], { entry_epoch: null, entry_phone_epoch: null,
        job_response: { answer: "accepted", access: "confirmed", late: false } });
      expect((await read(lead)).body.entry_authorized).toBe(false);
      expect((await CL({ ct: lead, action: "start_cleaning" })).code).toBe(409);
      const service = vi.mocked(fetch).getMockImplementation()!;
      let staleAnswerAtRpc = true;
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (String(url).endsWith("/rpc/gh_record_job_response"))
          staleAnswerAtRpc = (rows[0].job_response as Row).access === "confirmed";
        return service(url, init);
      });
      vi.setSystemTime(Date.now() + 1000);
      const response = await CL({ ct: lead, action: "job_update", choice: "entry_confirmed", version: rows[0].updated_at });
      expect(response.code).toBe(200);
      expect(staleAnswerAtRpc).toBe(false);
      expect((await read(lead)).body.entry_authorized).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("loses a confirmation racing deletion and keeps work open after revocation during cleaning", async () => {
    const { date, client, lead, partner } = await bookPair("promo");
    const { visit, write } = clientEntry(client);
    const secret = "guest-code-for-race";
    const save = async () => write("save_entry", (await visit()).entry_revision,
      { method: "arrange", secret_action: "replace", secret });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(date + "T13:00:00Z"));
      expect((await save()).body.entry_saved).toBe(true);
      const pending = await visit();
      expect(pending.email_access_can_confirm).toBe(true);
      const service = vi.mocked(fetch).getMockImplementation()!;
      let deletion: number | undefined;
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (deletion === undefined && init?.method === "PATCH" && String(url).includes("/gh_visits?") &&
            JSON.parse(String(init.body)).checklist?.email_access_source === "client") {
          deletion = (await write("delete_entry", pending.entry_revision)).code;
        }
        return service(url, init);
      });
      const stale = await write("confirm_access", pending.entry_revision);
      expect(deletion).toBe(200);
      expect(stale.code).toBe(409);
      expect(access).toHaveLength(0);
      expect((await read(lead)).body.email_pending).toBe(true);
      expect(evts.filter(e => e.event === "client_access_confirmed")).toHaveLength(0);
      vi.mocked(fetch).mockImplementation(service);
      vi.setSystemTime(Date.now() + 1000);
      expect((await save()).body.entry_saved).toBe(true);
      const revision = (await visit()).entry_revision;
      const confirm = () => write("confirm_access", revision);
      expect((await confirm()).code).toBe(200);
      expect((await confirm()).code).toBe(200);
      expect(evts.filter(e => e.event === "client_access_confirmed")).toHaveLength(1);
      const start = () => CL({ ct: lead, action: "start_cleaning" });
      expect((await start()).code).toBe(200);
      const changed = await write("delete_entry", (await visit()).entry_revision);
      expect(changed.code).toBe(200);
      expect(rows[0].entry_changed_after_start).toBe(true);
      for (const ct of [lead, partner]) {
        const { body } = await read(ct);
        expect(body).toMatchObject({ editable: true, entry_authorized: false, entry_changed_after_start: true });
        expect(JSON.stringify(body).includes(secret)).toBe(false);
        expect((await CL({ ct, action: "checklist", checklist: body.checklist, checklist_revision: body.checklist_revision })).code).toBe(200);
      }
      expect((await start()).body.already).toBe(true);
      expect(evts.filter(e => e.event === "cleaning_started")).toHaveLength(1);
      expect(piCalls).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("invalidates both old links together and preserves one customer request", async () => {
    const { bid, lead, partner } = await bookPair();
    expect((await read(lead)).body.team).toMatchObject({ role: "lead" });
    expect((await read(partner)).body.team).toMatchObject({ role: "partner" });
    expect((await BA({ action: "cleaner_link", booking_id: bid })).code).toBe(200);
    for (const ct of [lead, partner]) {
      expect((await read(ct)).body.ok).not.toBe(true);
      expect((await CL({ ct, action: "start_cleaning" })).body.ok).not.toBe(true);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount_cents: 51000, report_status: "none" });
    expect(piCalls).toHaveLength(0);
  });

  async function upload(ct: string, room: string) {
    const signed = await CL({ ct, action: "photo_sign", room, kind: "after" });
    expect(signed.code).toBe(200);
    const upload = await fetch(String(signed.body.upload_url), {
      method: "PUT", body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(upload.ok).toBe(true);
    const register = { ct, action: "photo_register", room, kind: "after", storage_path: signed.body.storage_path };
    expect((await CL(register)).code).toBe(200);
    expect((await CL(register)).body.already).toBe(true);
  }

  it.each([
    ["web", "approve"],
    ["web", "approve with USD 300 public promo"],
    ["web", "USD 300 concurrent"],
    ["web", "USD 300 lead first"],
    ["web", "USD 300 missing task"],
    ["web", "USD 300 entry withdrawn"],
    ["web", "USD 300 dispute"],
    ["promo", "approve"],
    ["promo", "replace declined card"],
    ["promo", "unfinished garage"],
    ["promo", "unfinished bathroom"],
    ["promo", "unfinished lead bedroom"],
    ["invite", "replace declined card"],
    ["promo", "resolve issue"],
  ] as const)("%s — two phones merge a deep clean, %s", async (kind, resolution) => {
    const code = resolution.includes("USD 300") ? await issuePromo() : undefined;
    const { date, bid, lead, partner, client, amount } = await bookPair(kind, code);
    const confirmAccess = () => ownerPost({ action: "email_access", visit_id: rows[0].id, revision: rows[0].updated_at });
    if (kind !== "web") expect((await confirmAccess()).code).toBe(409);
    const entry = await call(visitHandler, { method: "POST", headers: {}, body: {
      bt: client, action: "save_entry", method: "home", entry_revision: (await readCustomer(visitHandler, client)).body.entry_revision,
    } });
    expect(entry.body.entry_saved).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(date + "T16:00:00Z"));
      const dispatch = (await read(lead)).body.dispatch as Row;
      const accept = await CL({ ct: lead, action: "job_update", choice: "accept", version: dispatch.version });
      expect(accept.body.dispatch).toMatchObject({ answer: "accepted" });
      const confirmByPhone = () => CL({ ct: lead, action: "job_update", choice: "entry_confirmed", version: (accept.body.dispatch as Row).version });
      if (kind === "web") {
        expect((await CL({ ct: partner, action: "start_cleaning" })).body.error).toBe("entry_not_confirmed");
        expect((await confirmByPhone()).body.dispatch).toMatchObject({ access: "confirmed" });
      } else {
        for (const ct of [lead, partner]) {
          const pending = (await read(ct)).body;
          expect(pending).toMatchObject({
            email_pending: true, restricted: true, checklist: { rooms: [] }, photos: [],
            visit: { address: null, client_name: null, entry: null, client_phone: null },
          });
          expect(JSON.stringify(pending).includes("123 Example St")).toBe(false);
          expect((await CL({ ct, action: "photo_sign", room: "Kitchen" })).body.error).toBe("email_access_pending");
        }
        expect((await confirmByPhone()).code).toBe(409);
        const blocked = await CL({ ct: lead, action: "start_cleaning" });
        expect(blocked.code).toBe(409);
        expect(blocked.body.error).toBe("email_access_pending");
        expect((await ownerPost({ action: "email_access", visit_id: rows[0].id, revision: dispatch.version })).code).toBe(409);
        expect((await confirmAccess()).code).toBe(200);
        expect(evts.filter(e => e.event === "email_access_confirmed")).toHaveLength(1);
        for (const ct of [lead, partner]) expect(((await read(ct)).body.visit as Row).address).toContain("123 Example St");
      }
      expect((await CL({ ct: partner, action: "job_update", choice: "entry_confirmed", version: dispatch.version })).code).toBeGreaterThanOrEqual(400);
      const startNow = (ct: string) => CL({ ct, action: "start_cleaning" });
      const starts = resolution === "USD 300 concurrent"
        ? await Promise.all([startNow(lead), startNow(partner)])
        : [await startNow(resolution === "USD 300 lead first" ? lead : partner), await startNow(lead)];
      expect(starts.map(r => r.code)).toEqual([200, 200]);
      expect(starts.filter(r => r.body.already)).toHaveLength(1);
      expect(evts.filter(e => e.event === "cleaning_started")).toHaveLength(1);
      expect((await BA({ action: "set_cleaner", booking_id: bid, cleaner_id: CLEANER_ID, partner_id: "" })).code).toBe(409);

      type Work = { rooms: ReturnType<typeof buildWorkRooms> };
      const completed = async (ct: string, role: string) => {
        const { body } = await read(ct);
        expect(body.team).toMatchObject({ role, partner_done: false });
        if (code) {
          expect(JSON.stringify(body)).not.toContain("promo_receipt");
          expect(JSON.stringify(body)).not.toContain(code);
        }
        const rooms = (body.checklist as Work).rooms.map(room => ({
          name: room.name, items: room.items.map(item => ({ ...item, done: true })),
          ...((resolution === "unfinished garage" && room.name === "Garage") ||
              (resolution === "unfinished bathroom" && room.name === "Bathroom 1") ||
              (resolution === "unfinished lead bedroom" && room.name === "Bedroom 3")
            ? { result: "partial", skip_reason: "Stored items blocked access to part of the floor." }
            : { result: "complete" }),
        }));
        expect(rooms.length).toBeGreaterThan(0);
        expect(body.checklist_revision).toBeTruthy();
        return { ct, checklist_revision: body.checklist_revision, checklist: { rooms } };
      };
      const [a, b] = await Promise.all([completed(lead, "lead"), completed(partner, "partner")]);
      const assigned = [...a.checklist.rooms, ...b.checklist.rooms].map(r => r.name).sort();
      expect(assigned).toEqual([
        "Bedroom 1", "Bedroom 2", "Bedroom 3", "Bedroom 4", "Bathroom 1", "Bathroom 2", "Bathroom 3", "Half bathroom",
        "Kitchen", "Living room", "Finished basement", "Laundry room", "Garage", "Additional agreed work",
      ].sort());
      const allRooms = (rows[0].checklist as Work).rooms;
      expect(allRooms.find(r => r.name === "Kitchen")?.items.map(i => i.label)).toEqual(
        expect.arrayContaining(["Inside cabinets cleaned", "Inside oven cleaned", "Inside fridge cleaned"]));
      expect(allRooms.find(r => r.name === "Additional agreed work")?.items.map(i => i.label)).toEqual(
        expect.arrayContaining([expect.stringContaining("12 windows"), expect.stringContaining("pet-hair")]));

      if (kind !== "web") {
        expect(allRooms.find(r => r.name === "Garage")?.items.map(i => i.label)).toContain("Floor swept");
        expect(allRooms.find(r => r.name === "Additional agreed work")?.items.map(i => i.label)).toEqual(
          expect.arrayContaining(["Baseboards and doors wiped", "Stairs cleaned", "Blinds and window sills cleaned"]));
      }
      const forbiddenRoom = a.checklist.rooms[0].name;
      expect((await CL({ ct: partner, action: "photo_sign", room: forbiddenRoom })).code).toBeGreaterThanOrEqual(400);
      const crossSave = await CL({ ...b, action: "checklist", checklist: a.checklist });
      expect([400, 403]).toContain(crossSave.code);
      const saves = await Promise.all([a, b].map(payload => CL({ ...payload, action: "checklist" })));
      expect(saves.map(r => r.code)).toEqual([200, 200]);
      expect((rows[0].checklist as Work).rooms.every(r => r.items.every(i => i.done))).toBe(true);
      expect((await CL({ ...b, action: "checklist" })).code).toBe(409);
      a.checklist_revision = saves[0].body.checklist_revision;
      b.checklist_revision = saves[1].body.checklist_revision;

      if (code) {
        expect((await CL({ ...a, action: "submit" })).body.error).toBe("rooms_incomplete");
        expect(rows[0].report_sent_at).toBeNull();
        expect((await read(lead)).body.editable).toBe(true);
        const list = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH }, query: { view: "list" } });
        expect(list.body.visits).toMatchObject([{ team_attention: true }]);
        expect(reportEmailLink).toBe("");
      }

      // Independent phone camera uploads, including replayed registrations.
      for (const payload of [a, b]) {
        for (const room of payload.checklist.rooms) await upload(payload.ct, room.name);
      }
      expect(photos).toHaveLength(assigned.length);
      const leadPhoto = photos.find(p => p.room === forbiddenRoom)!;
      expect((await CL({ ct: partner, action: "photo_delete", photo_id: leadPhoto.id, checklist_revision: b.checklist_revision })).code)
        .toBeGreaterThanOrEqual(400);
      for (const payload of [a, b]) {
        const fresh = await read(payload.ct);
        expect((fresh.body.photos as Row[]).map(p => p.room).sort()).toEqual(payload.checklist.rooms.map(r => r.name).sort());
        payload.checklist_revision = fresh.body.checklist_revision;
      }

      if (resolution === "USD 300 missing task") a.checklist.rooms[0].items[0].done = false;
      if (resolution === "USD 300 entry withdrawn") rows[0].entry_changed_after_start = true;
      const finish = { ...a, action: "submit" };
      const partnerDone = { ...b, action: "submit" };
      const leadFirst = resolution === "USD 300 lead first";
      const concurrent = resolution === "USD 300 concurrent";
      const [first, last] = leadFirst ? [finish, partnerDone] : [partnerDone, finish];
      if (!concurrent) {
        const pair = await Promise.all([CL(first), CL(first)]);
        for (const response of pair) expect(response.body).toMatchObject({ ok: true, submitted: true, published: false });
        expect(evts.filter(e => e.event === (leadFirst ? "lead_finished" : "partner_finished"))).toHaveLength(1);
        expect((await CL(first)).body.already).toBe(true);
        expect((await read(first.ct)).body).toMatchObject({ editable: false, team: { submitted: true },
          visit: { address: null, entry: null, client_phone: null }, photos: [] });
        expect((await CL({ ...first, action: "checklist" })).body.error).toBe("report_locked");
        expect((await read(last.ct)).body).toMatchObject({ editable: true, team: { submitted: false, partner_done: !leadFirst } });
        expect(rows[0]).toMatchObject({ report_status: "draft", report_sent_at: null });
        expect((await BA({ action: "send_report", booking_id: bid })).body.error).toBe("report_not_ready");
        expect(reportEmailLink).toBe("");
        expect(piCalls).toHaveLength(0);
      }
      if (resolution === "USD 300 entry withdrawn" || resolution === "USD 300 missing task") {
        expect((await CL(finish)).body).toMatchObject({ published: false, held: true });
        expect((await BA({ action: "send_report", booking_id: bid })).body.error).toBe("scope_review_required");
        expect(rows[0]).toMatchObject({ report_status: "submitted", report_sent_at: null, amount_cents: 30000 });
        expect(reportEmailLink).toBe("");
        expect(piCalls).toHaveLength(0);
        return;
      }

      if (resolution.startsWith("unfinished")) {
        const handoff = (await read(lead)).body.team;
        if (resolution === "unfinished lead bedroom") expect(handoff).toMatchObject({ review_required: false });
        else expect(handoff).toMatchObject({ review_required: true,
          unfinished_rooms: [resolution === "unfinished bathroom" ? "Bathroom 1" : "Garage"] });
        expect(JSON.stringify(handoff)).not.toContain("Stored items");
        expect((await CL(finish)).body).toMatchObject({ ok: true, held: true, published: false });
        expect((await CL(finish)).body).toMatchObject({ already: true, held: true });
        expect((await BA({ action: "send_report", booking_id: bid })).body.error).toBe("scope_review_required");
        expect(rows[0]).toMatchObject({ report_status: "submitted", report_sent_at: null, amount_cents: 27000 });
        expect(reportEmailLink).toBe("");
        expect(piCalls).toHaveLength(0);
        return;
      }

      const submissions = await Promise.all(concurrent ? [CL(finish), CL(partnerDone), CL(finish), CL(partnerDone)] : [CL(last), CL(last)]);
      for (const response of submissions) expect(response.body.ok).toBe(true);
      expect(evts.filter(e => e.event === "partner_finished")).toHaveLength(1);
      expect(evts.filter(e => e.event === "lead_finished")).toHaveLength(1);
      expect(evts.filter(e => e.event === "report_submitted")).toHaveLength(1);
      expect((await CL(partnerDone)).body.already).toBe(true);
      expect(submissions.some(r => r.body.published === true)).toBe(true);
      expect((await CL(finish)).body.already).toBe(true);
      expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
      expect(evts.filter(event => event.event === "report_sent")).toHaveLength(1);
      expect(rows[0].report_status).toBe("sent");
      expect(access).toHaveLength(0);
      const emailToken = new URL(reportEmailLink).searchParams.get("bt")!;
      const report = (await readCustomer(reportHandler, emailToken)).body;
      expect(report).toMatchObject({ state: "awaiting", amount_cents: amount, cleaner_name: expect.stringMatching(/Ana.*Lee/) });
      if (code) {
        expect(JSON.stringify(report)).not.toContain("promo_receipt");
        expect(JSON.stringify(report)).not.toContain(code);
      }
      expect((report.checklist as Work).rooms.map(r => r.name).sort()).toEqual(assigned);
      expect(report.photos).toHaveLength(assigned.length);
      expect(piCalls).toHaveLength(0);
      const reply = (fields: Row) => call(reportHandler, { method: "POST", headers: {}, body: {
        bt: emailToken, seen_publication_id: report.publication_id, ...fields,
      } });
      const approve = (resolve = false) => reply({ action: "approve", ...(resolve ? { resolve_issue: true } : {}) });
      if (resolution === "replace declined card") {
        piFailNext = true;
        expect((await approve()).body.error).toBe("payment_failed");
        expect((await readCustomer(reportHandler, emailToken)).body.state).toBe("payment_issue");
        expect(piCalls).toEqual([expect.objectContaining({ ok: false, amount: String(amount), booking: bid })]);
        customers[0].pm = "pm_replacement";
        const change = await call(cardStatusHandler, { method: "POST",
          headers: { origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": `192.0.2.${scenario}` },
          body: { action: "confirm_card", bt: emailToken, payment_method_id: "pm_replacement" } });
        expect(change.body).toMatchObject({ ok: true });
        expect(piCalls[0].ok).toBe(false);
      }
      const disputed = resolution === "resolve issue" || resolution === "USD 300 dispute";
      if (disputed) {
        const issue = await reply({ action: "issue", reason: "Please check the garage floor." });
        expect(issue.body.state).toBe("issue_open");
        expect((await approve()).body.error).toBe("issue_open");
        const decision = await BA({ action: "issue_request_payment", booking_id: bid, resolution: "See garage photo." });
        expect(decision.body.decision).toBe("payment_requested");
        const review = await readCustomer(reportHandler, emailToken);
        expect(review.body).toMatchObject({ state: "issue_open", amount_cents: amount, issue_decision: { decision: "payment_requested" } });
        expect((await approve()).body.error).toBe("issue_open");
        expect(piCalls).toHaveLength(0);
      }
      expect((await approve(disputed)).body).toMatchObject({ state: "paid", receipt_sent: true });
      expect((await approve()).body.error).toBe("already_paid");
      if (disputed) expect(rows[0]).toMatchObject({ issue_ever: true, issue_open: false });
      if (resolution === "replace declined card") expect(piCalls[0].pm).toBe("pm_replacement");
      expect((await readCustomer(visitHandler, client)).body.state).toBe("paid");
      expect(piCalls).toEqual([expect.objectContaining({ ok: true, amount: String(amount), booking: bid })]);
      for (const ct of [lead, partner]) {
        expect((await read(ct)).body).toMatchObject({ restricted: true, visit: { address: null }, photos: [] });
        expect((await CL({ ct, action: "submit" })).body.error).toBe("visit_closed");
      }
      expect(rows).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  async function openOwner(context: import("@playwright/test").BrowserContext, url: string) {
    const owner = await context.newPage();
    owner.setDefaultTimeout(10000);
    await owner.addInitScript(() => {
      sessionStorage.setItem("gh_admin_token", "adm-secret");
      // Keep even synthetic private links out of the system clipboard.
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (value: string) => sessionStorage.setItem("fixtureCopy", value),
      } });
    });
    await owner.goto(url);
    return owner;
  }

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("mobile visit through the real handlers: private quote, promo and verified card", async () => {
    const { browser, context, page, origin } = await mobileWorld();
    try {
      teamServices(origin);
      const owner = await openOwner(context, origin + "/owner");
      await owner.getByRole("button", { name: "Owner tools" }).click();
      await owner.getByText("Custom deep clean · email only", { exact: true }).click();
      await owner.getByLabel("Include a private promo code").check();
      for (const [field, value] of Object.entries({
        email: EMAIL, zip: "30518", amount: "510", promo_price: "270",
        bedrooms: "4", full_baths: "3", half_baths: "1", windows: "12",
      })) await owner.locator(`input[name="${field}"]`).fill(value);
      for (const field of ["pets", "garage", "basement", "laundry"]) await owner.locator(`input[name="${field}"]`).check();
      await owner.getByRole("button", { name: "Review quote" }).click();
      await owner.getByText(/With promo code.*\$270\.00/).waitFor();
      await owner.getByRole("button", { name: "Create private link" }).click();
      await owner.getByRole("button", { name: "Copy private quote link" }).click();
      await owner.getByText("Copied. Send the link privately to the client before copying the code.").waitFor();
      const link = new URL(await owner.evaluate(() => sessionStorage.getItem("fixtureCopy")!));
      await owner.getByRole("button", { name: "Copy promo code" }).click();
      await owner.getByText("Promo code copied.").waitFor();
      const code = await owner.evaluate(() => sessionStorage.getItem("fixtureCopy")!);
      expect(Boolean(code && link.hash.startsWith("#invite=") && !link.href.includes(code))).toBe(true);
      expect(resendSubjects).toHaveLength(0);

      let checkoutRequests = 0;
      page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/create-checkout-session") checkoutRequests++;
      });
      await page.goto(origin + link.pathname + link.hash);
      const promo = page.getByLabel("Promo code", { exact: true });
      const submit = page.getByRole("button", { name: "Send request & save card", exact: true });
      const next = page.getByRole("button", { name: "Continue to card", exact: true });
      await next.waitFor();
      expect(new URL(page.url()).hash === "#invite").toBe(true);
      await page.getByText("$510", { exact: true }).first().waitFor();
      await page.getByText(/12 interior windows with blinds and sills/).first().waitFor();
      await page.getByText(/Finished basement/).first().waitFor();
      await page.getByText(/Garage · sweep/).first().waitFor();
      expect(await promo.count()).toBe(0);
      expect(await page.locator("#q-zip, #b-phone, #b-sms").count()).toBe(0);
      const date = nyDate(3);
      for (const [field, value] of Object.entries({ date, name: "Casey Client", email: EMAIL, address: "123 Example St", city: "Sugar Hill" })) {
        await page.locator("#b-" + field).fill(value);
      }
      await next.click();
      await page.getByRole("heading", { name: "Save a card", exact: true }).waitFor();
      await promo.waitFor();
      expect(rows).toHaveLength(0);
      expect(checkoutRequests).toBe(0);
      const apply = page.getByRole("button", { name: "Apply", exact: true });
      for (const width of [320, 390, 430, 820, 1440]) {
        await page.setViewportSize({ width, height: width < 390 ? 640 : 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
        for (const field of [promo, apply]) {
          expect(await field.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= window.innerWidth + 1 && rect.width > 0 && rect.height >= 44;
          })).toBe(true);
        }
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await promo.fill("INVALID-CODE");
      await apply.click();
      await page.getByText(/Check the code from Gatehouse/).waitFor();
      expect(await submit.count()).toBe(0);
      expect(await page.getByText("$270", { exact: true }).count()).toBe(0);
      expect(rows).toHaveLength(0);
      expect(checkoutRequests).toBe(0);
      await promo.fill(code);
      await apply.click();
      const review = page.locator('aside[aria-labelledby="request-heading"]');
      await review.getByText(/Promo applied.*\$240 off/).waitFor();
      await review.getByText(/\$270 one-time/).waitFor();
      await review.getByText(/1 half bathroom.*30518/).waitFor();
      expect(await page.locator("#b-phone, #b-sms").count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      expect(rows).toHaveLength(0);
      expect(checkoutRequests).toBe(0);
      await page.locator("#b-photo").check();
      await page.locator("#b-terms").check();
      await submit.click();
      await page.getByText("Card saved. $0 charged today.").waitFor();
      await page.getByRole("heading", { name: "Cleaning request received" }).waitFor();
      await page.locator("dd").filter({ hasText: /\$270/ }).waitFor();
      expect(checkoutRequests).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "requested", amount_cents: 27000, visit_date: date, checklist: { email_only: true } });
      expect(rows[0].sms_opt_in_phone).toBeFalsy();
      expect(customers).toHaveLength(1);
      expect(customers[0].metadata.gh_first_price_cents).toBe("27000");
      expect(evts.filter(event => event.event === "card_confirmed")).toHaveLength(1);
      expect(rows[0].status).toBe("requested");
      expect(piCalls).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 60000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL).each([
    { mode: "phone", windows: 12, total: 510 },
    { mode: "email", windows: 0, total: 414 },
  ])("mobile visit through the real handlers: public deep clean with extra rooms and USD 300 personal discount ($mode)", async ({ mode, windows, total }) => {
    const emailOnly = mode === "email";
    const { browser, context, page, origin } = await mobileWorld();
    try {
      teamServices(origin);
      const owner = await openOwner(context, origin + "/owner");
      await owner.getByRole("button", { name: "Personal discount" }).click();
      const discount = owner.getByRole("dialog");
      await discount.getByLabel("Final price ($)").fill("300");
      await discount.getByRole("button", { name: "Generate code" }).click();
      await discount.getByText("$300.00", { exact: true }).waitFor();
      await discount.getByRole("button", { name: "Copy code" }).click();
      await discount.getByText("Code copied.").waitFor();
      const code = await owner.evaluate(() => sessionStorage.getItem("fixtureCopy")!);
      expect(Boolean(code && /^[A-Z0-9]{16}$/.test(code))).toBe(true);
      expect(evts.filter(e => e.event === "promo_issued")).toHaveLength(1);
      expect(resendSubjects).toHaveLength(0);

      const orders: Row[] = [];
      let checkoutRequests = 0;
      page.on("request", request => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path === "/api/create-checkout-session") checkoutRequests++;
        if (path === "/api/send-contact-email") {
          const body = request.postDataJSON();
          if (body.source === "quote") orders.push(body);
        }
      });
      await page.goto(origin + "/");
      await page.locator(".hero-section a[data-main-cta]").click();
      await page.getByText("Change cleaning type").click();
      await page.getByRole("radio", { name: /^Deep For a lived-in home/ }).click();
      await page.getByText("Change cleaning type").click();
      await page.locator("#q-zip").fill("30518");
      for (const [field, value] of Object.entries({ bed: "4", fullba: "3", halfba: "1" })) {
        await page.locator("#q-" + field).selectOption(value);
      }
      await page.getByRole("button", { name: /Add extras \(optional\)/ }).click();
      for (const field of ["basement", "garage", "laundry", "details", "addon-pets"]) await page.locator("#q-" + field).check();
      if (emailOnly) {
        await page.locator("#q-all_windows").check();
        expect(await page.locator("#q-windows").isDisabled()).toBe(true);
      } else await page.locator("#q-windows").fill(String(windows));
      await page.getByRole("button", { name: "Choose a date" }).click();
      const review = page.locator('aside[aria-labelledby="request-heading"]');
      await review.getByText("$" + total + " one-time").waitFor();
      expect(await page.getByRole("button", { name: "Send request", exact: true }).isDisabled()).toBe(true);
      if (emailOnly) {
        for (const width of [320, 430, 820, 1440, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const position = await page.locator("#visit-promo").boundingBox();
          expect(position && position.x >= 0 && position.x + position.width <= width).toBe(true);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
      }
      await review.getByText(/1 half bathroom.*30518/).waitFor();
      const date = nyDate(2);
      for (const [field, value] of Object.entries({
        date, name: "Casey Client", email: EMAIL, address: "123 Example St", city: "Sugar Hill",
      })) await page.locator("#b-" + field).fill(value);
      const choice = emailOnly ? "evening" : "midday";
      const label = emailOnly ? "Evening · 5 PM–7 PM ET" : "Midday · 11 AM–2 PM ET";
      expect(await page.getByRole("radio", { name: "Flexible" }).isChecked()).toBe(true);
      await page.locator('input[name="arrival"][value="' + choice + '"]').check();
      expect(await page.locator("#b-date").inputValue()).toBe(date);
      if (emailOnly) {
        await page.locator("#b-email-entry").check();
        expect(await page.locator("#b-phone").isVisible()).toBe(false);
        expect(await page.locator("#b-sms").isVisible()).toBe(false);
      } else {
        await page.locator("#b-phone").fill("7705550100");
        const texts = page.getByRole("button", { name: /Text updates.*Off/ });
        expect(await texts.getAttribute("aria-expanded")).toBe("false");
        await texts.click();
        expect(await page.locator("#b-sms").isChecked()).toBe(false);
        await texts.click();
      }
      const ask = page.getByRole("link", { name: /No code.*custom quote/ });
      const draftLink = new URL((await ask.getAttribute("href"))!);
      expect(draftLink.protocol).toBe("mailto:");
      expect(draftLink.searchParams.get("body")).toContain("Finished basement");
      expect(draftLink.searchParams.get("body")).toContain("Garage");
      expect(draftLink.href).not.toContain(code);
      await page.getByLabel(/Promo code/).fill(code);
      await page.getByRole("button", { name: "Apply", exact: true }).click();
      await page.getByText("Promo applied · $" + (total - 300).toFixed(2) + " off", { exact: true }).waitFor();
      await page.getByText("Your total: $300", { exact: true }).waitFor();
      // On mobile the summary gives way to the total beside the card action.
      await review.getByText(/\$300 one-time/).waitFor({ state: "attached" });
      expect(rows).toHaveLength(0);
      expect(checkoutRequests).toBe(0);
      await page.locator("#b-photo").check();
      await page.locator("#b-terms").check();
      await page.getByRole("button", { name: "Send request & save card", exact: true }).click();
      await page.getByText("Card saved. $0 charged today.").waitFor();
      await page.getByRole("heading", { name: "Cleaning request received" }).waitFor();
      await page.locator("dd").filter({ hasText: /\$300/ }).waitFor();
      await page.getByText(label, { exact: true }).waitFor();
      expect(orders[0].arrival_preference).toBe(choice);
      const notices = [...acceptedEmails.values()].map(m => JSON.parse(m.body).text as string);
      expect(notices.filter(text => text.includes(`Arrival preference: ${label} (not confirmed)`))).toHaveLength(2);
      expect(rows[0]).toMatchObject({ window: null, checklist: { arrival_request: { date, choice } } });
      expect(orders).toHaveLength(1);
      expect(orders[0]).not.toHaveProperty("invite");
      expect(orders[0].promo_code === code).toBe(true);
      expect(orders[0]).toMatchObject({
        service_key: "deep", bedrooms: "4", full_baths: "3", half_baths: "1", zip: "30518",
        addons: { pets: true, interiorWindows: windows }, reviewed_price_cents: 30000,
        agreed_extras: expect.arrayContaining(["basement", "garage", "laundry", "details", ...(emailOnly ? ["all_windows"] : [])]),
      });
      if (emailOnly) {
        expect(orders[0].phone).toBeFalsy();
        expect(orders[0].sms_consent).toBeFalsy();
        expect(evts.some(e => e.event === "client_contact")).toBe(false);
      } else {
        expect(orders[0].sms_consent).toBe(false);
        expect(orders[0].agreed_extras).not.toContain("all_windows");
      }
      expect(checkoutRequests).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "requested", amount_cents: 30000, visit_date: date });
      expect(Boolean((rows[0].checklist as Row).email_only)).toBe(emailOnly);
      expect(rows[0].sms_opt_in_phone).toBeFalsy();
      expect(customers).toHaveLength(1);
      expect(customers[0].metadata.gh_first_price_cents).toBe("30000");
      expect(evts.filter(e => e.event === "card_confirmed")).toHaveLength(1);
      expect(evts.find(e => e.event === "visit_created")?.detail).toMatchObject({
        quoted_cents: total * 100, discount_cents: (total - 300) * 100,
      });
      expect(piCalls).toHaveLength(0);
      // Fill in only the database column defaults omitted by this fixture.
      rows[0] = baseRow({ ...rows[0], job_response: null, entry_epoch: null, entry_phone_epoch: null, updated_at: new Date().toISOString() });
      const bid = String(rows[0].booking_id);
      const visitUrl = origin + "/owner?visit=" + rows[0].id;
      await owner.goto(visitUrl);
      await owner.locator("#block-summary").getByText(/\$300/).first().waitFor();
      const lead = await context.newPage();
      lead.setDefaultTimeout(10000);
      const partner = await context.newPage();
      partner.setDefaultTimeout(10000);
      await owner.locator("#block-summary summary").filter({ hasText: "More actions" }).click();
      const accept = owner.getByRole("button", { name: "Accept request for scheduling" });
      await accept.click();
      await accept.waitFor({ state: "hidden" });
      const schedule = owner.locator("#block-schedule");
      await schedule.getByLabel("Cleaner", { exact: true }).selectOption(CLEANER_ID);
      const second = schedule.getByLabel("Second cleaner (optional)");
      await second.selectOption(partnerId);
      expect(await second.locator('option[value="' + CLEANER_ID + '"]').count()).toBe(0);
      await schedule.getByText(label, { exact: false }).waitFor();
      expect(await schedule.getByLabel("Arrival start").inputValue()).toBe("");
      expect(await schedule.getByLabel("Arrival end").inputValue()).toBe("");
      await schedule.getByLabel("Confirmed visit date").fill(date);
      await schedule.getByLabel("Arrival start").fill("11:00");
      await schedule.getByLabel("Arrival end").fill("14:00");
      await owner.getByRole("button", { name: "Assign & confirm visit" }).click();
      await owner.getByRole("button", { name: /Copy link · Ana Torres/ }).waitFor();
      if (emailOnly) {
        await owner.getByText(/Keep both cleaners on hold/).waitFor();
        expect(await owner.getByRole("button", { name: "Record email confirmation" }).count()).toBe(0);
      }
      expect(evts.filter(e => e.event === "confirmation_email_sent")).toHaveLength(1);
      await page.getByRole("link", { name: "Your visit", exact: true }).click();
      const teamNote = "Bedroom 1 is next to the stairs. Clean it last.";
      const guestCode = "test-guest-code-41077";
      const confirmToday = page.getByRole("button", { name: "Confirm access for today", exact: true });
      const assertFits = async (user: typeof page, element: import("@playwright/test").Locator) => {
        await element.waitFor();
        for (const width of [320, 430, 820, 1440, 390]) {
          await user.setViewportSize({ width, height: 844 });
          expect(await user.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
          expect(await element.evaluate(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1;
          })).toBe(true);
        }
      };
      await page.getByRole("button", { name: "Add entry instructions" }).click();
      await page.getByLabel(/I’ll arrange entry before/).check();
      await page.getByLabel(/No one will be home/).check();
      await page.locator("#v-entry-secret").fill(guestCode);
      await assertFits(page, page.locator("#v-entry-secret"));
      await page.getByRole("button", { name: "Save entry details" }).click();
      await page.getByRole("button", { name: "Edit entry instructions" }).waitFor();
      expect(await confirmToday.count()).toBe(0);
      expect(rows[0]).toMatchObject({ entry_method: "arrange_before", lockup_on: date });
      expect(access).toHaveLength(1);
      expect(String(access[0].entry_secret).startsWith("v1.")).toBe(true);
      expect(JSON.stringify(access).includes(guestCode)).toBe(false);
      if (emailOnly) {
        await page.getByText("Cleaning instructions for both cleaners", { exact: true }).click();
        const field = page.getByLabel("Room locations, pets or cleaning order");
        await field.fill(teamNote);
        await assertFits(page, field);
        await page.getByRole("button", { name: "Save team instructions" }).click();
        await page.getByText("Instructions saved for both cleaners.", { exact: true }).waitFor();
      }
      // Use the confirmed window, not the time requested by the client.
      const visitTime = new Date(atlantaArrivalMs(date, 11 * 60));
      const reminderAt = visitTime.getTime() - 24 * 3600_000;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(reminderAt);
      expect(await sendVisitReminders(reminderAt - 1)).toBe(0);
      expect(await sendVisitReminders(reminderAt)).toBe(1);
      expect(await sendVisitReminders(reminderAt + 300_000)).toBe(0);
      const reminders = acceptedClientMail().filter(m => /Your upcoming cleaning|Entry details for your cleaning/.test(m.subject));
      expect(reminders).toHaveLength(1);
      expect(reminders[0].to).toEqual([EMAIL]);
      expect(reminders[0].text).toMatch(/11(:00)? AM/i);
      expect(reminders[0].text).toContain(emailOnly ? "by replying to Gatehouse" : "when your cleaner calls");
      expect(JSON.stringify(reminders)).not.toContain(guestCode);
      // Simulate the visit date. No external call or text is sent.
      const callTime = new Date(visitTime.getTime() - 90 * 60_000);
      await context.clock.setFixedTime(callTime);
      vi.setSystemTime(callTime);
      const tokens = new Set<string>();
      for (const [name, phone] of [["Ana Torres", lead], ["Lee Smith", partner]] as const) {
        await owner.getByRole("button", { name: `Copy link · ${name}` }).click();
        await owner.getByText(`Link copied for ${name}. Send it privately.`).waitFor();
        const link = new URL(await owner.evaluate(() => sessionStorage.getItem("fixtureCopy")!));
        const key = link.searchParams.get("ct");
        expect(Boolean(key)).toBe(true);
        tokens.add(key!);
        await phone.goto(origin + link.pathname + link.search);
      }
      expect(tokens.size).toBe(2);
      const [leadToken, partnerToken] = [...tokens];
      for (const ct of tokens) expect(JSON.stringify((await read(ct)).body).includes(guestCode)).toBe(false);
      await page.reload();
      await page.getByRole("button", { name: "Edit entry instructions" }).waitFor();
      if (emailOnly) {
        for (const phone of [lead, partner]) {
          await assertFits(phone, phone.getByRole("heading", { name: "Wait for Gatehouse" }));
          expect(await phone.getByText(/123 Example St/).count()).toBe(0);
          expect(await phone.getByRole("button", { name: "Start cleaning" }).count()).toBe(0);
        }
        await lead.getByRole("button", { name: "Accept job" }).click();
        await lead.getByText("Job accepted. Entry is still pending.").waitFor();
        await owner.goto(visitUrl);
        const fallback = owner.getByRole("button", { name: "Record email confirmation" });
        await assertFits(owner, fallback);
        expect(await fallback.isDisabled()).toBe(true);
        // The client grants access from the private visit. Never acknowledge
        // a second time in Owner or trigger a second confirmation message.
        await page.reload();
        await assertFits(page, confirmToday);
        await page.getByText(/This does not authorize payment/).waitFor();
        await confirmToday.click();
        await page.getByText("Access confirmed for today.", { exact: true }).first().waitFor();
        expect(await confirmToday.count()).toBe(0);
        expect(evts.filter(e => e.event === "client_access_confirmed")).toHaveLength(1);
        expect(evts.filter(e => e.event === "email_access_confirmed")).toHaveLength(0);
        await owner.goto(visitUrl);
        await owner.getByText(/Access confirmed for today/).first().waitFor();
        expect(await fallback.count()).toBe(0);
        for (const phone of [lead, partner]) {
          await phone.getByRole("button", { name: "Refresh", exact: true }).click();
          await phone.getByText(/The client confirmed entry for today/).first().waitFor();
          expect(await phone.locator('a[href="tel:+17705550100"]').count()).toBe(0);
        }
      } else {
        expect(await confirmToday.count()).toBe(0);
        await owner.goto(visitUrl);
        await assertFits(owner, owner.getByRole("heading", { name: "Casey Client" }));
      }
      await lead.getByRole("heading", { name: /Your teammate.*Lee Smith/ }).waitFor();
      await partner.getByRole("heading", { name: /Your teammate.*Ana Torres/ }).waitFor();
      expect(await partner.getByRole("button", { name: "Start cleaning" }).isDisabled()).toBe(!emailOnly);
      if (!emailOnly) {
        const callClient = 'a[href="tel:+17705550100"]';
        await lead.locator(callClient).first().waitFor();
        expect(await partner.locator(callClient).count()).toBe(0);
        const dispatch = lead.getByRole("region", { name: "Job response and entry" });
        await dispatch.getByRole("button", { name: "Accept job" }).click();
        await dispatch.getByText("Job accepted.", { exact: true }).waitFor();
        expect(await lead.getByRole("button", { name: "Start cleaning", exact: true }).isDisabled()).toBe(true);
        await dispatch.getByRole("button", { name: "Can’t reach client" }).click();
        await dispatch.getByText(/Do not travel.*If you reach the client/).waitFor();
        expect((await CL({ ct: leadToken, action: "start_cleaning" })).code).toBe(409);
        expect(await lead.getByText(guestCode).count()).toBe(0);
        await dispatch.getByRole("button", { name: "Entry confirmed", exact: true }).click();
        await dispatch.getByText("Entry confirmed with the client.").waitFor();
        expect(rows[0].job_response).toMatchObject({ answer: "accepted", access: "confirmed" });
      }
      await lead.bringToFront();
      await assertFits(lead, lead.getByText(guestCode).first());
      for (const phone of [lead, partner]) {
        await assertFits(phone, phone.getByText(/Match each bedroom/));
        if (emailOnly) await phone.getByText(teamNote).waitFor();
      }
      await assertFits(partner, partner.getByRole("heading", { name: /Your teammate.*Ana Torres/ }));
      for (const restricted of [partner, owner, page]) expect(await restricted.getByText(guestCode).count()).toBe(0);
      expect(JSON.stringify((await read(partnerToken)).body).includes(guestCode)).toBe(false);
      expect(piCalls).toHaveLength(0);
      await context.clock.setFixedTime(visitTime);
      vi.setSystemTime(visitTime);
      const [firstInside, teammate] = emailOnly ? [partner, lead] : [lead, partner];
      await firstInside.bringToFront();
      await firstInside.getByRole("button", { name: "Start cleaning", exact: true }).click();
      await firstInside.getByRole("heading", { name: "2. Clean each room" }).waitFor();
      await teammate.getByRole("button", { name: "Refresh", exact: true }).click();
      expect(evts.filter(e => e.event === "cleaning_started")).toHaveLength(1);
      expect(resendSubjects.filter(s => s.includes("Your cleaning has started"))).toHaveLength(1);
      const expectedRooms = [
        "Bedroom 1", "Bedroom 2", "Bedroom 3", "Bedroom 4", "Bathroom 1", "Bathroom 2", "Bathroom 3", "Half bathroom",
        "Kitchen", "Living room", "Finished basement", "Laundry room", "Garage", "Additional agreed work",
      ].sort();
      const assigned: string[] = [];
      const image = await page.evaluate(() => {
        const c = document.createElement("canvas"); c.width = 160; c.height = 120;
        c.getContext("2d")!.fillRect(0, 0, 160, 120); return c.toDataURL("image/png").split(",")[1];
      });
      const file = { name: "room.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") };
      for (const phone of [lead, partner]) {
        await phone.getByRole("heading", { name: "2. Clean each room" }).waitFor();
        const panels = phone.locator("details.scroll-mt-24");
        const names = await panels.locator("summary strong").allTextContents();
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
          const room = panels.filter({ has: phone.locator("summary").getByText(name, { exact: true }) });
          if (await room.getAttribute("open") === null) await room.locator("summary").first().click();
          expect(await room.locator("ul li").count()).toBeGreaterThan(0);
          if (name === "Garage") await room.getByText("Floor swept", { exact: true }).waitFor();
          if (name === "Finished basement") await room.getByText(/Floors vacuumed and mopped/).waitFor();
          if (name === "Laundry room") await room.getByText(/Appliance exteriors and surfaces wiped/).waitFor();
          if (name === "Additional agreed work") {
            await room.getByText(/Baseboards/i).waitFor();
            if (emailOnly) {
              await room.getByText(/All safely reachable interior windows/i).waitFor();
              await room.getByText(/Blinds and window sills/i).waitFor();
              expect(await room.getByText(/12 windows/).count()).toBe(0);
            } else await room.getByText(/Interior windows cleaned.*12 windows/).waitFor();
            await room.getByText(/pet-hair/).waitFor();
          }
          if (name === "Kitchen") {
            for (const task of ["Inside oven cleaned", "Inside fridge cleaned", "Clean inside cabinets and drawers"]) {
              await room.getByText(task, { exact: true }).waitFor();
            }
          }
          await room.getByLabel("Complete", { exact: true }).check();
          await phone.getByText("All changes saved.", { exact: true }).waitFor();
          await room.getByLabel("Gallery (after)").setInputFiles(file);
          if (!assigned.length) await room.getByRole("button", { name: "Retry", exact: true }).click();
          await room.getByAltText(name + " after", { exact: true }).waitFor();
          assigned.push(name);
        }
      }
      expect(assigned).toHaveLength(14);
      expect(photos).toHaveLength(14);
      expect(assigned.sort()).toEqual(expectedRooms);
      expect(photos.filter(p => p.kind === "after").map(p => p.room).sort()).toEqual(expectedRooms);
      expect(piCalls).toHaveLength(0);
      const mine = (phone: typeof lead) => phone.getByRole("button", { name: "Submit my report" });
      const lock = lead.getByLabel("I locked up and left the home.");
      expect(await mine(lead).isDisabled()).toBe(true);
      expect(await mine(partner).isEnabled()).toBe(true);
      expect(await partner.getByLabel("I locked up and left the home.").count()).toBe(0);
      await lock.check();
      const [first, last] = emailOnly ? [lead, partner] : [partner, lead];
      await assertFits(first, mine(first));
      await mine(first).click();
      await first.getByText("Your report was received.").waitFor();
      expect(reportEmailLink).toBe("");
      expect(rows[0].report_sent_at).toBeNull();
      expect(JSON.stringify((await read(leadToken)).body).includes(guestCode) && emailOnly).toBe(false);
      await owner.goto(visitUrl);
      const individual = owner.getByRole("region", { name: "Individual reports" });
      await individual.getByText("Report submitted", { exact: true }).waitFor();
      await individual.getByText("In progress", { exact: true }).waitFor();
      const row = individual.locator("details").filter({ hasText: "Report submitted" });
      await row.locator("summary").click();
      await row.getByText("Done", { exact: false }).first().waitFor();
      expect(await row.locator("img").count()).toBeGreaterThan(0);
      await assertFits(last, mine(last));
      await mine(last).click();
      await last.getByText("Your report was received.").waitFor();
      expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
      expect(rows[0].checklist).toMatchObject({ locked_on: date });
      expect(access).toHaveLength(0);
      expect(JSON.stringify((await read(leadToken)).body).includes(guestCode)).toBe(false);
      const reportMail = [...acceptedEmails.values()].map(m => JSON.parse(m.body))
        .filter(m => m.subject === "Your cleaning report is ready");
      expect(reportMail).toHaveLength(1);
      expect(reportMail[0].text).toContain("locked up and left");
      expect(JSON.stringify([rows, evts, customers, piCalls, ...acceptedEmails.values()]).includes(guestCode)).toBe(false);
      const client = page;
      const report = new URL(reportEmailLink);
      await client.goto(origin + report.pathname + report.search + report.hash);
      await client.getByRole("heading", { name: "Room results" }).waitFor();
      await client.getByRole("group", { name: "Room overview" }).getByText("14 of 14 rooms marked complete").waitFor();
      for (const name of expectedRooms) {
        const card = client.getByRole("article", { name, exact: true });
        await card.getByText("Complete", { exact: true }).waitFor();
      }
      const token = report.searchParams.get("bt")!;
      const published = (await readCustomer(reportHandler, token)).body;
      expect(published).toMatchObject({ state: "awaiting", amount_cents: 30000, cleaner_name: expect.stringMatching(/Ana.*Lee/) });
      expect((published.checklist as { rooms: { name: string }[] }).rooms.map(r => r.name).sort()).toEqual(expectedRooms);
      expect(published.photos).toHaveLength(expectedRooms.length);
      expect(JSON.stringify(published).includes(code)).toBe(false);
      expect(piCalls).toHaveLength(0);
      await client.getByRole("button", { name: /Approve & pay.*300/i }).click();
      await client.getByText(/Paid — thank you/).waitFor();
      expect(piCalls).toEqual([expect.objectContaining({ booking: bid, ok: true, amount: "30000" })]);
      expect((await readCustomer(visitHandler, token)).body.state).toBe("paid");
      await client.reload();
      await client.getByText(/Paid — thank you/).waitFor();
      expect(await client.getByRole("button", { name: /Approve & pay/i }).count()).toBe(0);
      expect(piCalls).toHaveLength(1);
      expect(rows).toHaveLength(1);
      expect(rows[0].amount_cents).toBe(30000);
      expect(evts.filter(e => e.event === "report_sent")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await browser.close();
    }
  }, 150000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("mobile visit through the real handlers: owner fallback after a written reply, someone meets the team", async () => {
    const { date, client, lead, partner } = await bookPair("promo");
    const { browser, context, page, origin } = await mobileWorld();
    try {
      await page.goto(origin + "/visit?bt=" + client);
      await page.getByRole("button", { name: "Add entry instructions" }).click();
      await page.getByLabel(/Someone else will meet/).check();
      await page.getByRole("button", { name: "Save entry choice" }).click();
      await page.getByRole("button", { name: "Edit entry instructions" }).waitFor();
      const morning = new Date(date + "T13:00:00Z");
      await context.clock.setFixedTime(morning);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(morning);
      const owner = await openOwner(context, origin + "/owner?visit=" + rows[0].id);
      const record = owner.getByRole("button", { name: "Record email confirmation" });
      expect(await record.isDisabled()).toBe(true);
      await owner.getByLabel("The client replied and confirmed access for this visit.").check();
      await record.click();
      await owner.getByText(/Tell both cleaners/).first().waitFor();
      expect(evts.filter(e => e.event === "email_access_confirmed")).toHaveLength(1);
      expect(evts.filter(e => e.event === "client_access_confirmed")).toHaveLength(0);
      for (const ct of [lead, partner]) {
        await page.goto(origin + "/cleaner?ct=" + ct);
        await page.getByText(/Gatehouse confirmed entry by email/).first().waitFor();
        expect(await page.getByLabel("I locked up and left the home.").count()).toBe(0);
      }
      expect(piCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      await browser.close();
    }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("mobile visit through the real handlers: separate team links and one customer payment", async () => {
    teamServices();
    rows = [baseRow({ checklist: {
      free_cancellation: true,
      rooms: ["Kitchen", "Bathrooms"].map(name => ({ name, items: [{ label: "Wipe counters", done: false }] })),
    } })];
    customers = [baseCustomer()];
    photos = basePhotos().filter(p => p.kind === "after");
    const { browser, context, page: lead, origin } = await mobileWorld();
    try {
      const owner = await openOwner(context, origin + "/owner?visit=" + ROW_ID);
      const partner = await context.newPage();
      partner.setDefaultTimeout(10000);
      await owner.locator("#block-summary summary").filter({ hasText: "More actions" }).click();
      const accept = owner.getByRole("button", { name: "Accept request for scheduling" });
      await accept.click();
      await accept.waitFor({ state: "hidden" });
      const schedule = owner.locator("#block-schedule");
      await schedule.getByLabel("Cleaner", { exact: true }).selectOption(CLEANER_ID);
      const second = schedule.getByLabel("Second cleaner (optional)");
      await second.selectOption(partnerId);
      expect(await second.locator('option[value="' + CLEANER_ID + '"]').count()).toBe(0);
      await schedule.getByLabel("Confirmed visit date").fill(VISIT_DATE);
      await schedule.getByLabel("Arrival start").fill("11:00");
      await schedule.getByLabel("Arrival end").fill("14:00");
      await owner.getByRole("button", { name: "Assign & confirm visit" }).click();
      for (const [name, phone] of [["Ana Torres", lead], ["Lee Smith", partner]] as const) {
        await owner.getByRole("button", { name: `Copy link · ${name}` }).click();
        await owner.getByText(`Link copied for ${name}. Send it privately.`).waitFor();
        const link = new URL(await owner.evaluate(() => sessionStorage.getItem("fixtureCopy")!));
        await phone.goto(origin + link.pathname + link.search);
      }
      await lead.getByRole("heading", { name: /Your teammate.*Lee Smith/ }).waitFor();
      await partner.getByRole("heading", { name: /Your teammate.*Ana Torres/ }).waitFor();
      for (const phone of [lead, partner]) expect(await phone.getByRole("button", { name: "Start cleaning" }).isDisabled()).toBe(true);
      // Simulate a confirmed phone arrangement for today's visit.
      Object.assign(rows[0], { entry_method: "home", entry_epoch: "current", entry_phone_epoch: "current",
        job_response: { answer: "accepted", access: "confirmed" } });
      await lead.getByRole("button", { name: "Refresh", exact: true }).click();
      await lead.getByRole("button", { name: "Start cleaning", exact: true }).click();
      await lead.getByRole("heading", { name: "2. Clean each room" }).waitFor();
      await partner.getByRole("button", { name: "Refresh", exact: true }).click();
      await Promise.all(([ [lead, "Kitchen"], [partner, "Bathrooms"] ] as const).map(async ([phone, name]) => {
        await phone.getByRole("heading", { name: "2. Clean each room" }).waitFor();
        const room = phone.locator("details.scroll-mt-24");
        await room.filter({ hasText: name }).waitFor();
        expect(await room.count()).toBe(1);
        if (await room.getAttribute("open") === null) await room.locator("summary").first().click();
        await room.getByLabel("Complete", { exact: true }).check();
        await phone.getByText("All changes saved.", { exact: true }).waitFor();
      }));
      await Promise.all([lead, partner].map(async phone => {
        await phone.getByRole("button", { name: "Submit my report" }).click();
        await phone.getByText("Your report was received.").waitFor();
      }));
      expect(evts.filter(e => e.event === "report_sent")).toHaveLength(1);
      expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
      const client = await context.newPage();
      client.setDefaultTimeout(10000);
      const report = new URL(reportEmailLink);
      await client.goto(origin + report.pathname + report.search + report.hash);
      await client.getByRole("heading", { name: "Room results" }).waitFor();
      expect(piCalls).toHaveLength(0);
      await client.getByRole("button", { name: /Approve & pay.*200/i }).click();
      await client.getByText(/Paid — thank you/).waitFor();
      expect(piCalls.map(p => p.amount)).toEqual(["20000"]);
    } finally {
      await browser.close();
    }
  }, 60000);
});

describe("full cabinet chain", () => {
  it("renews a stored visit’s expired cleaner link without a Stripe customer or a billing change", async () => {
    const expired = confirmedWorld();
    rows[0].cleaner_token_expires = new Date(Date.now() - 3600000).toISOString();
    customers = [];
    expect((await BA({ action: "get_cleaner_link", booking_id: BID })).code).toBe(410);
    const issued = await BA({ action: "cleaner_link", booking_id: BID });
    expect(issued.code).toBe(200);
    const current = await BA({ action: "get_cleaner_link", booking_id: BID });
    expect(current.body.url).toBe(issued.body.url);
    const token = new URL(String(issued.body.url)).searchParams.get("ct");
    const job = await call(cleanerHandler, { method: "GET", headers: {}, query: { ct: token } });
    expect(job.body).toMatchObject({ ok: true, confirmed: true, editable: true });
    expect((await CL({ ct: expired, action: "submit" })).body.error).toBe("invalid_link");
    expect(rows[0]).toMatchObject({ amount_cents: 20000, status: "confirmed", report_sent_at: null });
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("api.stripe.com"))).toBe(false);
    expect(resendSubjects).toHaveLength(0);
  });

  it.each(["confirm", "assign_confirm"])("rejects an unresolved arrival range for %s", async (action) => {
    rows = [baseRow()]; customers = [baseCustomer()];
    for (const window of ["TBD", "flexible", "2 PM–1 PM", "8:99 AM–10 AM"]) {
      const result = await BA({ action, booking_id: BID, cleaner_id: CLEANER_ID, confirmed_date: VISIT_DATE, confirmed_window: window });
      expect(result.body.error).toBe("confirmed_window_required");
    }
    expect(rows[0].status).toBe("requested");
  });

  it("pins one valid priority alongside the server price on the original booking only", async () => {
    const submit = (priority: string) => call(quoteHandler, {
      method: "POST", headers: { origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": "192.0.2.191" },
      body: {
        source: "quote", request_id: "385a71cd-84dd-4311-91e4-ccbcba052230",
        name: "Test Client", email: EMAIL, phone: "7705550100", address: "123 Example St", city: "Suwanee",
        state: "GA", zip: "30024", date: nyDate(2), terms_consent: true, photo_consent: true, terms_version: "2026-12-18",
        service: "Deep", service_key: "deep", frequency: "onetime", bedrooms: "3", bathrooms: "2", full_baths: "2", half_baths: "0",
        price: "329", reviewed_price_cents: 32900, addons: { insideOven: true, insideFridge: true, insideCabinets: true },
        visit_priority: priority,
      },
    });
    expect((await submit("not-a-priority")).code).toBe(400);
    expect(rows).toHaveLength(0);
    const first = await submit("bathrooms");
    expect({ code: first.code, error: first.body.error }).toMatchObject({ code: 200 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount_cents: 32900, checklist: { free_cancellation: true, visit_priority: "bathrooms" } });
    expect((await submit("floors")).code).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0].checklist).toMatchObject({ visit_priority: "bathrooms" });
    expect(piCalls).toHaveLength(0);
  });

  it("keeps the client priority through autosave and requires the correct review before publishing", async () => {
    const ct = confirmedWorld();
    rows[0].checklist = { ...checklist(), visit_priority: "bathrooms" };
    const changed = { ...checklist(), visit_priority: "floors", priority_reviewed: true };
    expect((await CL({ ct, action: "checklist", checklist: changed })).code).toBe(200);
    expect(rows[0].checklist).toMatchObject({ visit_priority: "bathrooms" });
    expect(rows[0].checklist).not.toHaveProperty("priority_reviewed");
    expect((await VSGET()).body.visit_priority).toBe("bathrooms");
    const send = { ct, action: "submit", checklist: changed };
    expect((await CL(send)).body.error).toBe("priority_review_required");
    expect((await CL({ ...send, reviewed_priority: "floors" })).body.error).toBe("priority_review_required");
    expect(resendSubjects).toHaveLength(0);
    const reviewed = { ...send, reviewed_priority: "bathrooms" };
    expect((await CL(reviewed)).body.published).toBe(true);
    expect((await CL(reviewed)).body.already).toBe(true);
    expect((await RPGET()).body.checklist).toMatchObject({ visit_priority: "bathrooms" });
    expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
    expect(piCalls).toHaveLength(0);
  });

  it("requires the cleaner to lock up only for an explicit request, then includes it once", async () => {
    const ct = confirmedWorld();
    const saved = await VS({ action: "save_entry", method: "arrange", secret: "test-only-entry", lockup_on: VISIT_DATE });
    expect(saved.body.lockup_requested).toBe(true);
    const submit = { ct, action: "submit", checklist: { ...checklist(), locked_on: VISIT_DATE } };
    expect((await CL(submit)).body.error).toBe("lockup_changed");
    expect((await CL({ ...submit, locked_on: nyDate(-1) })).code).toBe(409);
    expect(resendSubjects).toHaveLength(0);
    const confirmed = { ...submit, locked_on: VISIT_DATE };
    expect((await CL(confirmed)).body.email_sent).toBe(true);
    expect((await CL(confirmed)).body.already).toBe(true);
    expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
    const message = JSON.parse([...acceptedEmails.values()][0].body);
    expect(message.text).toContain("locked up and left");
    expect(message.html).toContain("locked up and left");
    expect((await VSGET()).body.locked_on).toBe(VISIT_DATE);
    expect(resendSubjects.filter(s => s.includes("Your visit has ended"))).toHaveLength(0);
    expect(rows[0].lockup_on).toBeNull();
    expect(access).toHaveLength(0);
    const detail = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH },
      query: { view: "detail", visit_id: ROW_ID } });
    expect(detail.body.visit).toMatchObject({ checklist: { locked_on: VISIT_DATE } });
    expect(piCalls).toHaveLength(0);
  });

  it("shows lock-up in the visit when an issue holds the report, without starting payment", async () => {
    const ct = confirmedWorld();
    Object.assign(rows[0], { lockup_on: VISIT_DATE, issue_open: true, issue_ever: true });
    const result = await CL({ ct, action: "submit", checklist: checklist(), locked_on: VISIT_DATE });
    expect(result.body.held).toBe(true);
    expect(resendSubjects.filter(s => s.includes("Your visit has ended"))).toHaveLength(1);
    expect([...acceptedEmails.values()].some(m => m.body.includes("confirmed the door was locked"))).toBe(true);
    expect((await VSGET()).body.locked_on).toBe(VISIT_DATE);
    expect(resendSubjects).not.toContain("Your cleaning report is ready");
    expect(rows[0].report_sent_at).toBeNull();
    expect(piCalls).toHaveLength(0);
  });

  it("does not infer absence or accept a forged checklist after a date change", async () => {
    const ct = confirmedWorld();
    rows[0].lockup_on = nyDate(-2);
    const submit = { ct, action: "submit", checklist: { ...checklist(), locked_on: VISIT_DATE } };
    expect((await CL({ ...submit, locked_on: VISIT_DATE })).code).toBe(409);
    expect((await CL(submit)).body.email_sent).toBe(true);
    expect([...acceptedEmails.values()][0].body).not.toContain("locked up and left");
    expect((await VSGET()).body.locked_on).toBeNull();
  });

  it("protects the published photo if another tab was already removing it", async () => {
    const ct = confirmedWorld();
    rows[0].updated_at = new Date(Date.now() - 1000).toISOString();
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deleting = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetchMock>) => {
      if (args[0].includes("/rpc/gh_cleaner_remove_photo") ||
        (args[1]?.method === "DELETE" && args[0].includes("/gh_photos?"))) {
        started();
        await gate;
      }
      return fetchMock(...args);
    }));
    const removal = CL({ ct, action: "photo_delete", photo_id: "ph1" });
    await deleting;
    const sent = await CL({ ct, action: "submit", checklist: checklist() });
    release();
    expect(sent.body.published).toBe(true);
    expect((await removal).code).toBe(409);
    expect(photos.some((p) => p.id === "ph1")).toBe(true);
    const report = await RPGET();
    expect(report.body.photo_items).toContainEqual(expect.objectContaining({ room: "Kitchen", kind: "after" }));
    expect(piCalls).toHaveLength(0);
  });

  it("does not publish an old photo snapshot if removal finishes before the submit update", async () => {
    const ct = confirmedWorld();
    rows[0].updated_at = new Date(Date.now() - 1000).toISOString();
    let removed = false;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetchMock>) => {
      if (!removed && args[1]?.method === "PATCH" && args[0].includes("/gh_visits?") &&
        JSON.parse(String(args[1].body)).report_status === "submitted") {
        removed = true;
        expect((await CL({ ct, action: "photo_delete", photo_id: "ph1" })).body.ok).toBe(true);
      }
      return fetchMock(...args);
    }));
    const sent = await CL({ ct, action: "submit", checklist: checklist() });
    expect(removed).toBe(true);
    expect(sent.code).toBe(409);
    expect(photos.some((p) => p.id === "ph1")).toBe(false);
    expect((await CL({ ct, action: "submit", checklist: checklist() })).body.error).toBe("rooms_incomplete");
    expect(acceptedEmails.size).toBe(0);
    expect(piCalls).toHaveLength(0);
  });

  it("request -> approve -> assign & confirm -> cleaner finish -> publish -> client approve -> paid, no double charge", async () => {
    rows = [baseRow()];
    evts = [];
    photos = basePhotos();
    customers = [baseCustomer()];

    const approved = await BA({ action: "approve_request", booking_id: BID });
    expect(approved.code).toBe(200);
    expect(approved.body.request_approved).toBe(true);

    const assigned = await BA({
      action: "assign_confirm", booking_id: BID,
      cleaner_id: CLEANER_ID, confirmed_date: VISIT_DATE, confirmed_window: "midday",
    });
    expect(assigned.code).toBe(200);
    expect(evts.find(e => e.event === "confirmation_email_sent")?.detail).toEqual({ email_id: "email_1" });
    expect(rows[0]["status"]).toBe("confirmed");
    expect(rows[0]["cleaner_id"]).toBe(CLEANER_ID);
    const ct = String((assigned.body as Record<string, unknown>)["url"] ?? "").split("ct=")[1] ?? "";
    expect(ct.length).toBeGreaterThan(10);

    const submitted = await CL({ ct, action: "submit", checklist: checklist() });
    expect(submitted.code).toBe(200);
    expect(submitted.body.published).toBe(true);
    expect(submitted.body.email_sent).toBe(true);
    expect(rows[0]["report_status"]).toBe("sent");
    expect(rows[0]["report_sent_at"]).toBeTruthy();

    const repBefore = await RPGET();
    expect(repBefore.body.state).toBe("awaiting");
    expect(repBefore.body.amount_cents).toBe(20000);
    const visBefore = await VSGET();
    expect(visBefore.body.state).toBe("report_sent");

    const paid = await RP({ action: "approve", seen_publication_id: repBefore.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(paid.body.receipt_sent).toBe(true);
    expect(rows[0]["status"]).toBe("paid");
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
    expect(piCalls.filter((p) => p.ok)[0].amount).toBe("20000");

    const visAfter = await VSGET();
    expect(visAfter.body.state).toBe("paid");

    const again = await RP({ action: "approve" });
    expect(again.code).toBe(409);
    expect(again.body.error).toBe("already_paid");
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
  });

  it("issue -> owner return -> resolve -> cleaner resubmit -> republish -> client approve pays the pinned price", async () => {
    const ct = sentWorld();

    const issued = await RP({ action: "issue", reason: "Kitchen floor not mopped" });
    expect(issued.code).toBe(200);
    expect(issued.body.state).toBe("issue_open");
    expect(rows[0]["issue_open"]).toBe(true);

    const returned = await BA({ action: "return_report", booking_id: BID, correction_room: "Kitchen", note: "Fix the floor, please" });
    expect(returned.code).toBe(200);
    expect(rows[0]["report_status"]).toBe("returned");
    expect(rows[0]["report_sent_at"]).toBeTruthy();

    const resolved = await BA({ action: "resolve", booking_id: BID });
    expect(resolved.code).toBe(200);
    expect(rows[0]["issue_open"]).toBe(false);
    expect(customers[0].metadata["gh_issue_open"]).not.toBe("1");

    const resubmitted = await CL({ ct, action: "submit", checklist: checklist() });
    expect(resubmitted.code).toBe(200);
    expect(resubmitted.body.held).toBe(true);
    expect(piCalls).toHaveLength(0);
    const published = await BA({ action: "send_report", booking_id: BID });
    expect(published.code).toBe(200);
    expect(customers[0].metadata["gh_report_version"]).toBe("2");

    const rep = await RPGET();
    expect(rep.body.state).toBe("awaiting");
    expect(rep.body.amount_cents).toBe(20000);

    const paid = await RP({ action: "approve", seen_publication_id: rep.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
    expect(piCalls.filter((p) => p.ok)[0].amount).toBe("20000");
  });

  // Cabinets audit B2 (decision scenarios, on test fixtures with
  // mocked Stripe): the decision itself never charges; the client
  // sees the owner's reply and consciously approves exactly the
  // pinned amount.
  it("issue -> owner request payment -> client sees the reply and approves exactly the pinned amount; the decision itself never charges", async () => {
    sentWorld();

    const issued = await RP({ action: "issue", reason: "Kitchen floor not mopped" });
    expect(issued.code).toBe(200);
    expect(issued.body.state).toBe("issue_open");
    expect(piCalls).toHaveLength(0);

    const decided = await BA({ action: "issue_request_payment", booking_id: BID, resolution: "The original amount stays due — the kitchen was cleaned twice." });
    expect(decided.code).toBe(200);
    expect(decided.body["decision"]).toBe("payment_requested");
    expect(piCalls).toHaveLength(0);
    expect(rows[0]["issue_open"]).toBe(true);

    const rep = await RPGET();
    expect(rep.body.state).toBe("issue_open");
    expect(rep.body["issue_decision"]).toMatchObject({
      decision: "payment_requested",
      resolution: "The original amount stays due — the kitchen was cleaned twice.",
    });
    expect(rep.body.amount_cents).toBe(20000);

    const paid = await RP({ action: "approve", resolve_issue: true, seen_publication_id: rep.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(rows[0]["issue_open"]).toBe(false);
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
    expect(piCalls.filter((p) => p.ok)[0].amount).toBe("20000");
  });

  // Cabinets audit B2 (decision scenarios): the re-clean is agreed
  // (owner and client see the same date), the cleaner gets working
  // access under the current process — the owner returns the report
  // for changes and the same link still opens the job — and the
  // re-clean + new report end in a client approval of exactly the
  // pinned amount.
  it("issue -> owner arrange re-clean -> client sees the agreed date -> owner returns the report -> cleaner resubmits -> client approves the pinned amount", async () => {
    const ct = sentWorld();

    const issued = await RP({ action: "issue", reason: "Kitchen floor not mopped" });
    expect(issued.code).toBe(200);
    expect(piCalls).toHaveLength(0);

    const decided = await BA({ action: "issue_arrange_reclean", booking_id: BID, resolution: "We'll come back Tuesday to re-clean the kitchen.", reclean_date: nyDate(0) });
    expect(decided.code).toBe(200);
    expect(decided.body["decision"]).toBe("reclean");
    expect(piCalls).toHaveLength(0);
    expect(rows[0]["issue_open"]).toBe(true);

    const rep = await RPGET();
    expect(rep.body.state).toBe("issue_open");
    expect(rep.body["issue_decision"]).toMatchObject({
      decision: "reclean",
      resolution: "We'll come back Tuesday to re-clean the kitchen.",
    });
    expect(rep.body["reclean_date"]).toBe(nyDate(0));

    // Arranging the re-clean rotates the cleaner link when the old
    // one would expire before the re-clean (the fixture row carries
    // no expiry, so it rotates here): the cleaner works on the fresh
    // link, fetched the way the owner panel does.
    const freshLink = await BA({ action: "get_cleaner_link", booking_id: BID });
    expect(freshLink.code).toBe(200);
    const ct2 = String((freshLink.body as Record<string, unknown>)["url"] ?? "").split("ct=")[1] ?? "";
    expect(ct2.length).toBeGreaterThan(10);
    const stale = await CL({ ct, action: "submit", checklist: checklist() });
    expect(stale.body["error"]).toBe("invalid_link");

    const returned = await BA({ action: "return_report", booking_id: BID, correction_room: "Kitchen", note: "Re-clean the kitchen floor, please" });
    expect(returned.code).toBe(200);
    expect(rows[0]["report_status"]).toBe("returned");

    const resubmitted = await CL({ ct: ct2, action: "submit", checklist: checklist() });
    expect(resubmitted.code).toBe(200);
    expect(resubmitted.body["published"]).toBe(false);
    // An open issue holds the resubmitted report in the owner review
    // queue — the cleaner never publishes to the client while a
    // dispute is open.
    expect(resubmitted.body["published"]).toBe(false);
    expect(resubmitted.body["held"]).toBe(true);
    expect(rows[0]["report_status"]).toBe("submitted");
    expect(rows[0]["issue_open"]).toBe(true);

    // The owner reviews the re-clean and publishes the new report,
    // resolving the issue with the publish.
    const published = await BA({ action: "send_report", booking_id: BID, resolve_issue: true });
    expect(published.code).toBe(200);
    expect(rows[0]["report_status"]).toBe("sent");
    expect(rows[0]["issue_open"]).toBe(false);

    const rep2 = await RPGET();
    expect(rep2.body.state).toBe("awaiting");
    expect(rep2.body.amount_cents).toBe(20000);
    const paid = await RP({ action: "approve", seen_publication_id: rep2.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(rows[0]["issue_open"]).toBe(false);
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
    expect(piCalls.filter((p) => p.ok)[0].amount).toBe("20000");
  });

  it("payment failure -> retry with the same pinned price succeeds, no duplicate intent", async () => {
    sentWorld();
    piFailNext = true;

    const repBefore = await RPGET();
    const failed = await RP({ action: "approve", seen_publication_id: repBefore.body.publication_id });
    expect(failed.code).toBe(402);
    expect(failed.body.error).toBe("payment_failed");

    const rep = await RPGET();
    expect(rep.body.state).toBe("payment_issue");

    const paid = await RP({ action: "approve", seen_publication_id: rep.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(piCalls.filter((p) => p.ok)).toHaveLength(1);
    expect(piCalls.filter((p) => p.ok)[0].amount).toBe("20000");
  });

  it("P05: decline -> card change -> retry confirms the live intent, no second charge", async () => {
    sentWorld();
    piFailNext = true;

    const repBefore = await RPGET();
    const failed = await RP({ action: "approve", seen_publication_id: repBefore.body.publication_id });
    expect(failed.code).toBe(402);
    expect(piCalls).toHaveLength(1);
    expect(piCalls[0].ok).toBe(false);

    // The client replaces the declined card, then retries. A naive
    // re-create under the same idempotency key with a different
    // payment method would fail Stripe's parameter check — the retry
    // must confirm the live intent with the new card instead.
    customers[0].metadata["gh_payment_method"] = "pm_scenario_2";
    const paid = await RP({ action: "approve", seen_publication_id: repBefore.body.publication_id });
    expect(paid.code).toBe(200);
    expect(paid.body.state).toBe("paid");
    expect(piCalls).toHaveLength(1);
    expect(piCalls[0].ok).toBe(true);
    expect(piCalls[0].pm).toBe("pm_scenario_2");
    expect(piCalls[0].amount).toBe("20000");
  });

  it("email bounce -> report marked bounced, client sees delivery failure, clock flags set", async () => {
    const ct = confirmedWorld();
    resendFail = true;

    const submitted = await CL({ ct, action: "submit", checklist: checklist() });
    expect(submitted.code).toBe(200);
    expect(submitted.body.published).toBe(true);
    expect(submitted.body.email_sent).toBe(false);
    expect(rows[0]["report_bounced"]).toBe(true);
    expect(customers[0].metadata["gh_report_bounced"]).toBe("1");

    const rep = await RPGET();
    expect(rep.body.delivery_failed).toBe(true);
  });

  it("records unconfirmed access before departure without a fee, a report or a second cancellation", async () => {
    const ct = confirmedWorld();
    const payload = { action: "owner_cancel", booking_id: BID, cancellation_requested_by: "gatehouse", entry_unconfirmed: true, expected_fee_cents: 0 };
    expect((await BA({ ...payload, cancellation_requested_by: "client" })).code).toBe(409);
    expect((await BA(payload)).body).toMatchObject({ ok: true, fee_cents: 0 });
    expect((await BA(payload)).body.error).toBe("already_cancelled");
    const cancelled = evts.filter(e => e.event === "visit_cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].detail).toMatchObject({ requested_by: "gatehouse", entry_unconfirmed: true, fee_cents: 0 });
    expect((await VSGET()).body).toMatchObject({ state: "cancelled", cancelled_by_gatehouse: true });
    expect((await call(cleanerHandler, { method: "GET", headers: {}, query: { ct } })).body).toMatchObject({ cancelled: true, editable: false });
    expect((await BA({ action: "charge_fee", booking_id: BID })).body.error).toBe("no_fee_due");
    expect(rows[0].report_sent_at).toBeNull();
    expect(piCalls).toHaveLength(0);
  });

  it("keeps a same-day cleaner no-show free across the visit, report, cleaner and fee handlers", async () => {
    const ct = confirmedWorld();
    expect((await VSGET()).body.state).toBe("confirmed");
    const cancel = await BA({ action: "owner_cancel", booking_id: BID, cancellation_requested_by: "gatehouse", expected_fee_cents: 0 });
    expect(cancel.body).toMatchObject({ ok: true, fee_cents: 0 });
    expect((await VSGET()).body).toMatchObject({ state: "cancelled", cancelled_by_gatehouse: true });
    expect((await RPGET()).body.state).toBe("cancelled");
    const cleaner = await call(cleanerHandler, { method: "GET", headers: {}, query: { ct } });
    expect(cleaner.body).toMatchObject({ cancelled: true, editable: false });
    const charge = await BA({ action: "charge_fee", booking_id: BID });
    expect(charge.code).toBe(409);
    expect(charge.body.error).toBe("no_fee_due");
    expect(piCalls).toHaveLength(0);
    expect(evts.filter(e => e.event === "visit_cancelled")).toHaveLength(1);
  });

  it("cancelled visit is read-only for the cleaner", async () => {
    const ct = confirmedWorld();
    rows[0]["status"] = "cancelled";
    const r = response();
    await cleanerHandler({ method: "GET", headers: {}, query: { ct } }, r as never);
    expect(r.body.cancelled).toBe(true);
    expect(r.body.editable).toBe(false);
  });
});

// P0-4 (audit 17.11): the owner's "Preview client view" mints a token
// with preview: true. The client routes serve the live view for it but
// refuse every visit change server-side (403 preview_read_only), and the
// pages hide the action buttons. A live token is unaffected.
describe("preview mode (P0-4)", () => {
  function previewBt() {
    return signBooking("link-secret", { bid: BID, email: EMAIL, name: "Casey Client", preview: true }).token;
  }
  const RPP = (body: Record<string, unknown>) =>
    call(reportHandler, { method: "POST", headers: {}, body: { bt: previewBt(), ...body } });
  const VSP = (body: Record<string, unknown>) =>
    call(visitHandler, { method: "POST", headers: {}, body: { bt: previewBt(), ...body } });
  const RPGETP = () => call(reportHandler, { method: "GET", headers: {}, query: { bt: previewBt() } });
  const VSGETP = () => call(visitHandler, { method: "GET", headers: {}, query: { bt: previewBt() } });

  it("preview GET on /visit and /report returns the live view with preview:true", async () => {
    sentWorld();
    const v = await VSGETP();
    expect(v.code).toBe(200);
    expect(v.body.ok).toBe(true);
    expect(v.body.preview).toBe(true);
    expect(v.body.state).toBe("report_sent");
    const r = await RPGETP();
    expect(r.code).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.preview).toBe(true);
    expect(r.body.state).toBe("awaiting");
  });

  it("preview POST approve on /report is refused and charges nothing", async () => {
    sentWorld();
    const evtsBefore = evts.length;
    const r = await RPP({ action: "approve" });
    expect(r.code).toBe(403);
    expect(r.body.error).toBe("preview_read_only");
    expect(rows[0]["status"]).toBe("report_sent");
    expect(evts).toHaveLength(evtsBefore);
    expect(piCalls).toHaveLength(0);
  });

  it("preview POST issue on /report is refused and opens nothing", async () => {
    sentWorld();
    const r = await RPP({ action: "issue", reason: "The kitchen was missed", room: "Kitchen" });
    expect(r.code).toBe(403);
    expect(r.body.error).toBe("preview_read_only");
    expect(rows[0]["issue_open"]).toBe(false);
    expect(rows[0]["issue_ever"]).toBe(false);
  });

  it("preview POST cancel and propose_date on /visit are refused and change nothing", async () => {
    confirmedWorld();
    const c = await VSP({ action: "cancel", scope: "once" });
    expect(c.code).toBe(403);
    expect(c.body.error).toBe("preview_read_only");
    expect(rows[0]["status"]).toBe("confirmed");
    const p = await VSP({ action: "propose_date", date: nyDate(3) });
    expect(p.code).toBe(403);
    expect(p.body.error).toBe("preview_read_only");
    expect(rows[0]["status"]).toBe("confirmed");
  });

  it("preview POST confirm_card is refused", async () => {
    confirmedWorld();
    const r = await call(cardStatusHandler, { method: "POST", headers: {}, body: { bt: previewBt(), action: "confirm_card" } });
    expect(r.code).toBe(403);
    expect(r.body.error).toBe("preview_read_only");
  });

  it("preview POST create-checkout-session is refused", async () => {
    confirmedWorld();
    const r = await call(checkoutHandler, { method: "POST", headers: {}, body: { bt: previewBt() } });
    expect(r.code).toBe(403);
    expect(r.body.error).toBe("preview_read_only");
  });

  it("a live token still approves after the preview refusal (no state leak)", async () => {
    sentWorld();
    const refused = await RPP({ action: "approve" });
    expect(refused.code).toBe(403);
    const rep = await RPGET();
    const live = await RP({ action: "approve", seen_publication_id: rep.body.publication_id });
    expect(live.code).toBe(200);
    expect(live.body.ok).toBe(true);
    expect(piCalls).toHaveLength(1);
  });
});

describe("visit guide and report delivery", () => {
  it("retries an owner publication after provider acceptance without sending a second email", async () => {
    confirmedWorld();
    Object.assign(rows[0], { report_status: "submitted", status: "report_submitted" });
    loseProviderResponse = true;
    const first = await BA({ action: "send_report", booking_id: BID });
    expect(first.code).toBe(502);
    expect(rows[0].report_bounced).toBe(true);
    expect(rows[0].report_status).toBe("submitted");
    expect(acceptedEmails.size).toBe(1);
    const delivery = (rows[0].checklist as { delivery: { at: string; photo_ids: string[] } }).delivery;
    const originalIds = photos.map((photo) => photo.id);
    expect(delivery.photo_ids).toEqual(originalIds);
    const retry = await BA({ action: "send_report", booking_id: BID });
    expect(retry.body).toMatchObject({ ok: true, email_sent: true });
    expect(acceptedEmails.size).toBe(1);
    expect(rows[0].report_bounced).toBe(false);
    const publication = evts.find((event) => event.event === "report_sent");
    expect(publication?.detail).toMatchObject({ photo_ids: originalIds, photo_report_sent_at: delivery.at });
    const confirmedAt = rows[0].report_sent_at;
    expect((await BA({ action: "send_report", booking_id: BID })).body.already_sent).toBe(true);
    expect(rows[0].report_sent_at).toBe(confirmedAt);
    expect(piCalls).toHaveLength(0);
  });

  it("retries the same accepted email after a lost response and keeps one review window and pinned amount", async () => {
    const ct = confirmedWorld();
    loseProviderResponse = true;
    const first = await CL({ ct, action: "submit", checklist: checklist() });
    expect(first.code).toBe(200);
    expect(first.body.email_sent).toBe(false);
    const snapshot = (rows[0].checklist as { delivery: { at: string; photo_ids: string[] } }).delivery;
    expect(snapshot.photo_ids).toEqual(photos.map((photo) => photo.id));
    expect(rows[0].report_bounced).toBe(true);
    expect(acceptedEmails.size).toBe(1);
    const recovered = await BA({ action: "send_report", booking_id: BID });
    expect(recovered.body, JSON.stringify(recovered.body)).toMatchObject({ ok: true, email_sent: true });
    expect(rows[0].report_bounced).toBe(false);
    expect(evts.find((event) => event.event === "report_sent" && (event.detail as Row)?.retry === true)?.detail).toMatchObject({
      photo_ids: snapshot.photo_ids, photo_report_sent_at: snapshot.at,
    });
    const firstConfirmed = rows[0].report_sent_at;
    const again = await BA({ action: "send_report", booking_id: BID });
    expect(again.body.already_sent).toBe(true);
    expect(acceptedEmails.size).toBe(1);
    expect(rows[0].report_sent_at).toBe(firstConfirmed);
    expect(rows[0].amount_cents).toBe(20000);
    expect(piCalls).toHaveLength(0);
  });
});

// Drive the built cabinet in a touch browser. Only vendor services are
// faked. Every form uses its normal endpoint, verification and payment guards.
let browserScenario = 0;
async function mobileWorld() {
  // Give each isolated test browser one stable fixture address; otherwise
  // prior direct-handler tests spend the same in-memory request budget.
  const fixtureIp = `192.0.2.${++browserScenario}`;
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const origin = process.env.GATEHOUSE_MOBILE_URL!;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const apiRoutes = {
    "/api/cleaner": cleanerHandler, "/api/booking-action": bookingAction, "/api/report": reportHandler,
    "/api/visit": visitHandler, "/api/owner": ownerHandler, "/api/card-status": cardStatusHandler,
    "/api/send-contact-email": quoteHandler, "/api/create-checkout-session": checkoutHandler,
  };
  let interruptUpload = true;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname === "test.supabase.co") {
      const path = url.pathname.split("/report-photos/")[1];
      if (req.method() === "PUT") {
        if (interruptUpload) { interruptUpload = false; return route.abort("connectionreset"); }
        const image = req.postDataBuffer();
        if (!image?.length) return route.fulfill({ status: 400 });
        storedImages.set(path, image);
        return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" } });
      }
      const image = storedImages.get(path);
      return route.fulfill({ status: 200, contentType: "image/jpeg", body: image ?? Buffer.from([255, 216, 255, 217]) });
    }
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) {
      if (req.method() !== "GET") return route.abort();
      // Load only the public HTML on a live host. The private fixture URL
      // stays in the browser and cannot reach its server or access logs.
      if (req.isNavigationRequest() && url.search) {
        const shell = await route.fetch({ url: origin + url.pathname });
        return route.fulfill({ response: shell });
      }
      return route.continue();
    }
    const handler = apiRoutes[url.pathname as keyof typeof apiRoutes];
    if (!handler) return route.fulfill({ status: 404, json: { error: "unexpected_test_endpoint" } });
    const r = await call(handler, { method: req.method(), query: Object.fromEntries(url.searchParams),
      headers: { ...req.headers(), origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": fixtureIp },
      body: req.method() === "POST" ? req.postDataJSON() : undefined });
    return route.fulfill({ status: r.code || 500, json: r.body });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const room = (name: string) => page.locator("details.scroll-mt-24").filter({ has: page.getByText(name, { exact: true }) });
  const openRoom = async (name: string) => {
    const panel = room(name);
    if (await panel.getAttribute("open") === null) await panel.locator("summary").first().click();
    return panel;
  };
  return { browser, context, page, origin, openRoom };
}

function seedOwnerEmailFailures() {
  confirmedWorld();
  rows[0].visit_date = nyDate(2);
  rows[0].entry_method = "home";
  const requestedId = "11111111-2222-4333-8444-555555555555";
  const requestedBooking = "queue-request-without-card";
  rows.push(baseRow({ id: requestedId, booking_id: requestedBooking, client_name: "New Request", visit_date: nyDate(2) }));
  const created_at = new Date(Date.now() - 1000).toISOString();
  evts.push(
    { id: 12, visit_id: ROW_ID, booking_id: BID, event: "confirmation_email_sent", created_at },
    { id: 13, visit_id: ROW_ID, booking_id: BID, event: "confirmation_email_failed", created_at },
    { id: 14, visit_id: requestedId, booking_id: requestedBooking, event: "owner_notification_failed", created_at },
  );
  return { requestedId, requestedBooking };
}

it("shows the failure on list and detail only for the current confirmation, even after a late callback", async () => {
  confirmedWorld();
  const record = (id: number, event: string, email_id: string) => evts.push({
    id, event, visit_id: ROW_ID, booking_id: BID, detail: { email_id }, created_at: "2026-12-14T11:00:00Z",
  });
  const check = async (expected: string) => {
    for (const query of [{ view: "list" }, { view: "detail", visit_id: ROW_ID }]) {
      const r = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH }, query });
      expect(r.code).toBe(200);
      const visit = r.body.visit ?? (r.body.visits as Row[]).find(v => v.id === ROW_ID);
      expect(visit).toMatchObject({ confirmation_email: expected, visit_confirmed: true });
    }
  };
  record(101, "confirmation_email_sent", "original");
  record(102, "confirmation_email_bounced", "original");
  await check("failed");
  record(103, "confirmation_email_sent", "replacement");
  record(104, "confirmation_email_bounced", "original");
  await check("sent");
  record(105, "confirmation_email_bounced", "replacement");
  await check("failed");
});

it("reads both latest email outcomes through the real owner list and clears both on resend", async () => {
  const { requestedId, requestedBooking } = seedOwnerEmailFailures();
  const read = async (visitId?: string) => {
    const r = await call(ownerHandler, { method: "GET", headers: { authorization: AUTH },
      query: visitId ? { view: "detail", visit_id: visitId } : { view: "list" } });
    expect(r.code).toBe(200);
    return r.body;
  };
  const lookup = (body: Row, id: string) => (body.visits as Row[]).find((row) => row.id === id);
  const first = await read();
  expect(lookup(first, requestedId)).toMatchObject({ owner_notification: "failed", card_confirmed: false, confirmation_email: null });
  expect(lookup(first, ROW_ID)).toMatchObject({ confirmation_email: "failed", visit_confirmed: true, owner_notification: null });
  expect((await read(ROW_ID)).visit).toMatchObject({ confirmation_email: "failed" });
  resendFail = true;
  const failAgain = await BA({ action: "resend_owner_notification", booking_id: requestedBooking });
  expect(failAgain.body).toMatchObject({ ok: true, email_sent: false });
  expect(lookup(await read(), requestedId)).toMatchObject({ owner_notification: "failed" });
  resendFail = false;
  const notice = await BA({ action: "resend_owner_notification", booking_id: requestedBooking });
  const confirmation = await BA({ action: "resend_confirmation", booking_id: BID });
  expect(notice.body).toMatchObject({ ok: true, email_sent: true });
  expect(confirmation.body).toMatchObject({ ok: true, email_sent: true });
  const after = await read();
  expect(lookup(after, requestedId)).toMatchObject({ owner_notification: "sent" });
  expect(lookup(after, ROW_ID)).toMatchObject({ confirmation_email: "sent" });
  expect(piCalls).toHaveLength(0);
});

it("keeps only an accepted client JPEG and blocks automatic payment", async () => {
  sentWorld();
  const response = await RP({ action: "issue", reason: "Missed counter", room: "Kitchen",
    photo: "data:image/jpeg;base64,/9j/2Q==", issue_request_id: "test-client-jpeg" });
  expect(response.body).toMatchObject({ state: "issue_open", photo_save_failed: false, charge_timer_blocked: true });
  const attached = photos.filter(p => p.kind === "client");
  expect(attached).toHaveLength(1);
  expect(storedImages.get(String(attached[0].storage_path))).toEqual(Buffer.from("/9j/2Q==", "base64"));
  expect(piCalls).toHaveLength(0);
});

it("records a complaint and flags an attachment over the API limit", async () => {
  sentWorld();
  const response = await RP({ action: "issue", reason: "Missed counter", room: "Kitchen",
    photo: "data:image/jpeg;base64,/9j/" + "a".repeat(1_400_000), issue_request_id: "test-large-jpeg" });
  expect(response.body).toMatchObject({ state: "issue_open", photo_save_failed: true, charge_timer_blocked: true });
  expect(photos.filter(p => p.kind === "client")).toHaveLength(0);
  expect(piCalls).toHaveLength(0);
});

it("shows the open damage window, then closes the issue form after both deadlines", async () => {
  sentWorld();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(now + 25 * 3600000);
  expect((await RPGET()).body).toMatchObject({ issue_window_closed: false, review_elapsed: true });
  clock.mockReturnValue(now + 80 * 3600000);
  expect((await RPGET()).body).toMatchObject({ issue_window_closed: true, review_elapsed: true });
  expect((await RP({ action: "issue", reason: "Missed sink" })).body.error).toBe("issue_window_expired");
  expect(piCalls).toHaveLength(0);
});

it("acknowledges a paid concern immediately even if the receipt could not be sent", async () => {
  sentWorld();
  resendFail = true;
  const view = await RPGET();
  const paid = await RP({ action: "approve", seen_publication_id: view.body.publication_id });
  expect(paid.body).toMatchObject({ state: "paid", receipt_sent: false });
  expect((await RPGET()).body.receipt_sent).toBe(false);
  resendFail = false;
  const issue = await RP({ action: "issue", room: "Kitchen", reason: "Missed sink" });
  expect(issue.body).toMatchObject({ state: "paid", postpay_issue: true });
  expect((await RPGET()).body.postpay_issue).toBe(true);
  expect(piCalls).toHaveLength(1);
});

function acceptedClientMail() {
  return [...acceptedEmails.values()].map(message => JSON.parse(message.body));
}

function expectHeldVisitNotice() {
  expect(acceptedClientMail()).toEqual([expect.objectContaining({
    to: [EMAIL], subject: expect.stringMatching(/^Your visit has ended/),
    text: expect.stringContaining("Your report is under review."),
  })]);
  expect(acceptedClientMail()[0].text).not.toMatch(/door was locked|#report|approve & pay/i);
  expect(reportEmailLink).toBe("");
}

function expectReleasedReport() {
  expect(acceptedClientMail().map(m => m.subject)).toEqual([
    expect.stringMatching(/^Your visit has ended/), "Your cleaning report is ready",
  ]);
  expect(reportEmailLink).toContain("#report");
}

describe("mobile visit through the real handlers", () => {
  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("routes a declined job to owner review without changing the visit", async () => {
    confirmedWorld();
    Object.assign(rows[0], { updated_at: new Date().toISOString(), entry_method: "home", job_response: { answer: "declined" } });
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner");
      await page.getByRole("button", { name: "Find a replacement: Casey Client" }).click();
      await page.getByText("Check with a replacement", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Review assignment for Ana Torres" }).count()).toBe(0);
      expect(rows[0]).toMatchObject({ status: "confirmed", cleaner_id: CLEANER_ID });
      expect(piCalls).toHaveLength(0);
      expect(acceptedEmails.size).toBe(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("checks an overdue arrival and clears the warning after a real start", async () => {
    const ct = confirmedWorld();
    Object.assign(rows[0], { entry_method: "home", window: "morning", checklist: { ...checklist(), free_cancellation: true } });
    const { browser, context, page, origin } = await mobileWorld();
    try {
      await context.clock.install({ time: new Date(VISIT_DATE + "T18:00:00Z") });
      await page.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner");
      await page.getByRole("button", { name: "Check arrival: Casey Client" }).click();
      await page.getByText("Next: Contact the cleaner to confirm arrival", { exact: true }).waitFor();
      expect(acceptedEmails.size).toBe(0);
      expect((await CL({ ct, action: "start_cleaning" })).body.ok).toBe(true);
      await context.clock.fastForward(46_000);
      await page.getByText("Next: Waiting for the cleaner’s report", { exact: true }).waitFor();
      expect(await page.getByText("Next: Contact the cleaner to confirm arrival", { exact: true }).count()).toBe(0);
      expect(piCalls).toHaveLength(0);
      expect(acceptedClientMail()).toEqual([expect.objectContaining({
        to: [EMAIL], subject: expect.stringMatching(/^Your cleaning has started/),
        text: expect.stringContaining("Your cleaner marked the visit as started."),
      })]);
      expect(reportEmailLink).toBe("");
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("loads the illustrated hero and the public gallery directly and from home", async () => {
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.goto(origin + "/");
      const hero = page.locator("#work-photo");
      await hero.getByText("After cleaning · Bedroom", { exact: true }).waitFor();
      await hero.locator("img").evaluate((img: HTMLImageElement) => img.decode());
      expect(await hero.locator("img").getAttribute("src")).toContain("room-45.webp");
      await hero.getByRole("link", { name: "Our Work" }).click();
      await page.getByRole("heading", { level: 1, name: "Our Work" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/gallery");
      const response = await page.reload();
      expect(response?.status()).toBe(200);
      await page.getByRole("heading", { level: 1, name: "Our Work" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/gallery");
      expect(await page.locator('link[rel="canonical"]').getAttribute("href")).toBe("https://www.gatehousehomecleaning.com/gallery");
      expect(await page.locator('main img[src*="hero-real-bedroom"]').count()).toBe(0);
      const gallery = page.getByRole("list", { name: "Cleaning photos" });
      await gallery.getByRole("button").first().click();
      const viewer = page.getByRole("dialog");
      await viewer.getByRole("button", { name: "Before", exact: true }).click();
      await viewer.locator("img").evaluate((img: HTMLImageElement) => img.decode());
      expect(await viewer.locator("img").getAttribute("src")).toBe(publishedPhotos[0].before![0].src);
      await viewer.getByRole("button", { name: "Next photo" }).click();
      expect(await viewer.locator("img").getAttribute("src")).toBe(publishedPhotos[1].src);
      await viewer.getByRole("button", { name: "Close", exact: true }).click();
      await viewer.waitFor({ state: "hidden" });
      const urls = publishedPhotos.flatMap(p => [p.src, ...(p.before ?? []).map(b => b.src)]);
      const loaded = await page.evaluate(async paths => {
        const checks = await Promise.all(paths.map(async path => {
          const img = new Image();
          img.src = path;
          await img.decode();
          return img.naturalWidth > 0 && img.naturalHeight > 0;
        }));
        return checks.filter(Boolean).length;
      }, urls);
      expect(loaded).toBe(urls.length);
      await page.getByRole("link", { name: "View a sample photo report" }).click();
      await page.getByText("SAMPLE — DEMO ONLY").waitFor();
      await page.getByText(/AI illustration for this demo/).waitFor();
      await page.getByRole("button", { name: "Hide sample report" }).click();
      await hero.getByRole("link", { name: "See a sample photo report" }).waitFor();
    } finally {
      await browser.close();
    }
  }, 40000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("checks owner contact links without sending and carries only the chosen priority through the quote", async () => {
    const { browser, page, origin } = await mobileWorld();
    const requests: Row[] = [];
    try {
      await page.route("**/api/send-contact-email", route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true, created: true, bt: bt(), server_first: "329" } });
      });
      await page.goto(origin + "/");
      for (const width of [320, 390, 430, 820, 1440]) {
        await page.setViewportSize({ width, height: width < 390 ? 640 : 900 });
        const compact = width < 1024;
        expect(await page.locator("#meet-nick").isVisible()).toBe(!compact);
        expect(await page.locator('#areas a[href="/areas"]').isVisible()).toBe(true);
        expect(await page.locator(".hero-section button:visible").count()).toBe(compact ? 1 : 0);
        if (compact) await page.getByRole("button", { name: "Questions? Contact the owner", exact: true }).click();
        const panel = compact ? page.getByRole("dialog") : page.locator('section[aria-labelledby="meet-nick"]');
        expect(await panel.getByRole("link", { name: "Text Nick" }).getAttribute("href")).toBe("sms:+17705258599");
        expect(await panel.getByRole("link", { name: "Email Nick" }).getAttribute("href")).toBe("mailto:hello@gatehousehomecleaning.com");
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        if (compact) {
          await panel.getByRole("button", { name: "Close", exact: true }).click();
          await panel.waitFor({ state: "detached" });
        }
      }
      expect(requests).toHaveLength(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator(".hero-section a[data-main-cta]").click();
      await page.locator("#q-zip").fill("30024");
      await page.getByRole("button", { name: /Add extras/ }).click();
      for (const extra of ["oven", "fridge", "cabinets"]) await page.locator("#q-addon-" + extra).check();
      await page.getByRole("button", { name: "Switch to Deep Clean" }).click();
      await page.getByRole("button", { name: "Choose a date" }).click();
      await page.locator("#b-priority").selectOption("kitchen");
      for (const [id, value] of Object.entries({ date: nyDate(3), name: "Casey Client", email: EMAIL, phone: "7705550100", address: "123 Example St", city: "Suwanee" })) {
        await page.locator("#b-" + id).fill(value);
      }
      await page.locator("#b-photo").check();
      await page.locator("#b-terms").check();
      // Isolated browser: prove a throwing tag cannot strand a saved request.
      await page.evaluate(() => {
        Object.assign(window, {
          Termly: { getConsentState: () => ({ analytics: true }) },
          dataLayer: { push(event: { event: string }) {
            if (event.event === "gh_lead_submit") {
              document.body.dataset.leadTagAttempt = "yes";
              throw new Error("Fixture tag failure");
            }
          } },
        });
      });
      await page.getByRole("button", { name: "Send request" }).click();
      await page.getByRole("button", { name: "Save my card with Stripe" }).waitFor();
      expect(await page.locator("body").getAttribute("data-lead-tag-attempt")).toBe("yes");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ service_key: "deep", frequency: "onetime", reviewed_price_cents: 32900, visit_priority: "kitchen", sms_consent: false });
      expect(piCalls).toHaveLength(0);
      expect(resendSubjects).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("keeps a private priority first in the report and requires a cleaner review on a phone", async () => {
    const ct = confirmedWorld();
    rows[0].checklist = { ...checklist(), visit_priority: "bathrooms" };
    rows[0].no_photo_zones = "Bathrooms";
    photos = photos.filter(p => p.room === "Kitchen");
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.goto(origin + "/cleaner?ct=" + ct);
      await page.getByText(/Client priority: Bathrooms/).waitFor();
      const check = page.getByRole("checkbox", { name: /I reviewed the client/ });
      await check.waitFor();
      expect(await page.getByRole("button", { name: "Check the client’s priority" }).isDisabled()).toBe(true);
      await check.check();
      await page.getByRole("button", { name: "Finish & send report", exact: true }).click();
      await check.waitFor({ state: "detached" });
      expect(rows[0].checklist).toMatchObject({ visit_priority: "bathrooms", priority_reviewed: true });
      for (const path of ["/report", "/visit"]) {
        await page.goto(origin + path + "?bt=" + bt() + "#report");
        await page.getByText("Your priority: Bathrooms", { exact: true }).first().waitFor();
        const bathroom = page.locator('article[aria-label="Bathrooms"]');
        await bathroom.waitFor();
        expect(await bathroom.locator("img").count()).toBe(0);
        expect(await page.locator('article[aria-label="Bathrooms"],article[aria-label="Kitchen"]').first().getAttribute("aria-label")).toBe("Bathrooms");
      }
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("shows free cancellation terms and switches to work in progress only after entry", async () => {
    const ct = confirmedWorld();
    rows[0].checklist = { ...checklist(), free_cancellation: true, visit_priority: "bathrooms" };
    const { browser, context, page, origin } = await mobileWorld();
    try {
      await context.clock.install();
      const client = await context.newPage();
      client.setDefaultTimeout(10000);
      await client.goto(origin + "/visit?bt=" + bt());
      await client.getByRole("heading", { name: "Visit confirmed" }).waitFor();
      await page.goto(origin + "/terms");
      await page.getByText(/cancel for free any time before cleaning starts/).first().waitFor();
      expect(await page.getByText(/\$25\b/).count()).toBe(0);
      await page.goto(origin + "/cleaner?ct=" + ct);
      await page.getByRole("button", { name: "Start cleaning", exact: true }).click();
      await page.getByRole("heading", { name: "2. Clean each room" }).waitFor();
      await page.getByText(/Client priority: Bathrooms/).waitFor();
      await context.clock.fastForward(46_000);
      await client.getByRole("heading", { name: "Cleaning in progress" }).waitFor();
      expect(await client.getByRole("button", { name: /Cancel/i }).count()).toBe(0);
      await page.goto(origin + "/visit?bt=" + bt());
      await page.getByRole("heading", { name: "Cleaning in progress" }).waitFor();
      await page.getByRole("region", { name: "Confirmed visit details" }).getByText("Bathrooms", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: /Cancel/i }).count()).toBe(0);
      await page.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner?visit=" + ROW_ID);
      await page.locator("#block-summary").getByText("Client priority: Bathrooms", { exact: true }).waitFor();
      const schedule = page.locator("#block-schedule");
      if (!await schedule.isVisible()) await page.getByText("Schedule & confirmation", { exact: true }).click();
      await schedule.getByText("Cleaning in progress", { exact: true }).waitFor();
      expect(await schedule.getByRole("button", { name: "Change", exact: true }).count()).toBe(0);
      expect(await page.getByText("Client asked to cancel", { exact: true }).count()).toBe(0);
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("protects private rooms and locks a visit while its report awaits publication", async () => {
    const ct = confirmedWorld();
    const rooms = buildWorkRooms({ bedrooms: "3", fullBaths: "2", halfBaths: "0", deep: false });
    rows[0].checklist = { rooms };
    const { browser, page, origin, openRoom, context } = await mobileWorld();
    try {
      const client = await context.newPage();
      client.setDefaultTimeout(10000);
      await client.goto(origin + "/visit?bt=" + bt());
      await client.getByText("Photo preferences", { exact: true }).click();
      const prefs = client.locator("details").filter({ has: client.locator("#v-zones") }).last();
      await client.locator("#v-zones").fill("Nursery");
      await prefs.getByText(/No photos in: Bedroom 1, Bedroom 2, Bedroom 3/).waitFor();
      await client.locator("#v-zones").fill("Upstairs playroom");
      await prefs.getByText(/skip all photos for privacy/).waitFor();
      await client.locator("#v-zones").fill("");
      await prefs.getByLabel("Bedroom 2", { exact: true }).check();
      await prefs.getByRole("button", { name: "Save", exact: true }).click();
      await prefs.getByText("Saved.", { exact: true }).waitFor();
      for (const width of [320, 390, 430, 820, 1440]) {
        await client.setViewportSize({ width, height: 844 });
        expect(await client.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      }
      await client.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + "/cleaner?ct=" + ct);
      const bedroom = await openRoom("Bedroom 2");
      await bedroom.getByText("No photos in this room.").waitFor();
      expect(await bedroom.getByLabel("Take after photo").count()).toBe(0);
      Object.assign(rows[0], { status: "report_submitted", report_status: "submitted", report_sent_at: null });
      await client.reload();
      await client.getByRole("heading", { name: "Your report is being prepared" }).waitFor();
      await client.getByText(/24-hour review period starts when we send/).waitFor();
      expect(await client.getByRole("button", { name: /Cancel options/ }).count()).toBe(0);
      expect(await client.getByText("Need a different date?").count()).toBe(0);
      const owner = await context.newPage();
      await owner.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await owner.goto(origin + "/owner?visit=" + ROW_ID);
      await owner.getByText("Publish & notify customer", { exact: true }).waitFor({ state: "attached", timeout: 9000 });
      expect(await owner.getByText("Client asked to cancel", { exact: true }).count()).toBe(0);
      expect(await owner.getByText("Gatehouse needs to cancel", { exact: true }).count()).toBe(0);
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 95000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("prevents an all-skipped finish on a cleaner phone", async () => {
    const ct = confirmedWorld();
    const rooms = checklist().rooms.map(r => ({ ...r, result: "skipped", client_requested_skip: true, skip_reason: "Client requested" }));
    Object.assign(rows[0], { checklist: { rooms }, report_status: "draft" });
    photos = [];
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.goto(origin + "/cleaner?ct=" + ct);
      await page.getByText(/No rooms were cleaned/).waitFor();
      expect(await page.getByRole("button", { name: "No cleaning completed" }).isDisabled()).toBe(true);
      expect(await page.getByText(/Ready to send/).count()).toBe(0);
      expect(rows[0].report_sent_at).toBeNull();
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("keeps the quoted amount from home to receipt with isolated booking and card fixtures", async () => {
    const { browser, page, origin } = await mobileWorld();
    const token = bt();
    const requests: Row[] = [];
    const date = nyDate(2);
    try {
      await page.route("**/api/send-contact-email", route => {
        const order = route.request().postDataJSON();
        requests.push(order);
        return route.fulfill({ json: { ok: true, created: true, bt: token, server_first: order.price } });
      });
      await page.route("**/api/card-status?**", route => {
        const saved = new URL(route.request().url()).searchParams.get("session_id") === "cs_test_fixture";
        return route.fulfill({ json: { ok: true, status: saved ? "saved" : "ready", verified: saved,
          booking: { first: "219", service: "Standard", date, has_card: saved ? "1" : "0", card_confirmed: saved ? "1" : "0" } } });
      });
      await page.route("**/api/create-checkout-session", route => route.fulfill({ json: {
        ok: true, url: origin + "/save-card?saved=1&session_id=cs_test_fixture&bt=" + encodeURIComponent(token),
      } }));
      await page.goto(origin + "/");
      await page.getByRole("link", { name: "How free re-cleans work" }).click();
      await page.locator('#reclean[data-state="open"]').getByText(/re-clean that area for free/).waitFor();
      await page.goto(origin + "/");
      await page.locator(".hero-section a[data-main-cta]").click();
      await page.locator("#q-zip").fill("30024");
      await page.locator("#q-halfba").selectOption("1");
      await page.getByRole("button", { name: "Choose a date" }).click();
      await page.locator('aside[aria-labelledby="request-heading"]').getByText(/1 half bathroom/).waitFor();
      for (const [id, value] of Object.entries({ date, name: "Casey Client", email: EMAIL, phone: "7705550100", address: "123 Example St", city: "Suwanee" })) {
        await page.locator("#b-" + id).fill(value);
      }
      await page.locator("#b-photo").check();
      await page.locator("#b-terms").check();
      await page.getByRole("button", { name: "Send request" }).click();
      await page.getByRole("button", { name: "Save my card with Stripe" }).click();
      await page.getByText("Card saved. $0 charged today.").waitFor();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ half_baths: "1", reviewed_price_cents: 21900, terms_version: "2026-12-18", sms_consent: false });
      expect(piCalls).toHaveLength(0);
      const amount = requests[0].reviewed_price_cents;
      rows = [baseRow({ amount_cents: amount, visit_date: date })];
      customers = [baseCustomer({ gh_first_price_cents: String(amount), gh_date: date, gh_service: "Standard" })];
      evts = [{ visit_id: ROW_ID, booking_id: BID, event: "card_confirmed", detail: { payment_method: "pm_scenario_1", brand: "visa", last4: "4242" }, created_at: new Date().toISOString() }];
      expect((await BA({ action: "approve_request", booking_id: BID })).code).toBe(200);
      const assignment = await BA({ action: "assign_confirm", booking_id: BID, cleaner_id: CLEANER_ID, confirmed_date: date, confirmed_window: "midday" });
      expect(assignment.code).toBe(200);
      await page.getByRole("link", { name: "Your visit", exact: true }).click();
      await page.getByRole("button", { name: "Add entry instructions" }).click();
      await page.getByLabel(/I’ll be home to let/).check();
      await page.getByRole("button", { name: "Save entry choice" }).click();
      await page.getByRole("button", { name: "Edit entry instructions" }).waitFor();
      const visitTime = new Date(date + "T19:00:00Z");
      await page.clock.setFixedTime(visitTime);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(visitTime);
      const ct = new URL(String(assignment.body.url)).searchParams.get("ct");
      const submission = { ct, action: "submit", checklist: checklist() };
      expect((await CL(submission)).body.error).toBe("rooms_incomplete");
      expect(reportEmailLink).toBe("");
      expect(piCalls).toHaveLength(0);
      photos = basePhotos().filter(photo => photo.kind === "after");
      expect((await CL(submission)).body).toMatchObject({ published: true, email_sent: true });
      const link = new URL(reportEmailLink);
      await page.goto(origin + link.pathname + link.search + link.hash);
      const pay = page.getByRole("button", { name: /Approve & pay.*219/i });
      await pay.waitFor();
      expect(piCalls).toHaveLength(0);
      await pay.click();
      await page.getByText(/Paid — thank you/).waitFor();
      expect((await RPGET()).body).toMatchObject({ state: "paid", receipt_sent: true });
      expect(piCalls.map(t => t.amount)).toEqual(["21900"]);
    } finally {
      vi.useRealTimers();
      await browser.close();
    }
  }, 60000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("handles a missed arrival without a client fee or stale travel instructions", async () => {
    const ct = confirmedWorld();
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner?visit=" + ROW_ID);
      await page.locator("#block-summary summary").filter({ hasText: "More actions" }).click();
      await page.getByRole("button", { name: "Gatehouse needs to cancel" }).click();
      const dialog = page.getByRole("alertdialog");
      await dialog.getByText(/client will owe nothing/).waitFor();
      await dialog.getByRole("button", { name: "Cancel visit", exact: true }).click();
      await page.getByText(/Visit cancelled. No fee./).waitFor();
      await page.goto(origin + "/visit?bt=" + bt());
      await page.getByText(/Gatehouse cancelled this visit. You owe nothing/).waitFor();
      expect(await page.getByText("Cleaner hasn’t arrived?").count()).toBe(0);
      await page.goto(origin + "/cleaner?ct=" + ct);
      await page.getByText(/Do not travel to the home/).waitFor();
      expect(await page.getByText(/Before you go|Finish & send report|Getting in|awaiting confirmation/).count()).toBe(0);
      expect(await page.getByText(/Call the client 60–90 minutes|Wait 15 minutes/).count()).toBe(0);
      const callAfterCancellation = page.getByRole("link", { name: "Call Gatehouse (770) 525-8599", exact: true });
      await callAfterCancellation.waitFor({ state: "visible" });
      expect(await callAfterCancellation.getAttribute("href")).toBe("tel:+17705258599");
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45_000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("confirms lock-up only after the customer opts in", async () => {
    const ct = confirmedWorld();
    const { browser, page, origin } = await mobileWorld();
    try {
      const fit = async () => {
        for (const width of [320, 390, 430, 820, 1440]) {
          await page.setViewportSize({ width, height: 844 });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        }
        await page.setViewportSize({ width: 390, height: 844 });
      };
      await page.goto(origin + "/visit?bt=" + bt());
      const late = page.getByText("Cleaner hasn’t arrived?", { exact: true });
      await late.click();
      const contact = page.getByRole("link", { name: "Call Gatehouse (770) 525-8599" });
      expect(await contact.getAttribute("href")).toBe("tel:+17705258599");
      expect(await contact.isVisible()).toBe(true);
      await page.getByText(/call us before cancelling/).waitFor();
      await page.getByText(/Your cleaner will call 60–90 minutes before they plan to leave for your home/).waitFor();
      const prep = page.getByText("Before your visit", { exact: true });
      await prep.click();
      await page.getByText(/look for an email reminder about a day before arrival/).waitFor();
      await page.getByText(/within 15 minutes of their first call or text at the door/).waitFor();
      await fit();
      await prep.click();
      await fit();
      await late.click();
      expect(rows[0].status).toBe("confirmed");
      expect(piCalls).toHaveLength(0);
      await page.getByRole("button", { name: "Add entry instructions" }).click();
      const away = page.getByLabel(/No one will be home/);
      await page.getByLabel(/I’ll be home to let/).check();
      expect(await away.count()).toBe(0);
      await page.getByLabel(/I’ll arrange entry before/).check();
      expect(await away.isChecked()).toBe(false);
      await away.check();
      await page.locator("#v-entry-secret").fill("test-only-entry");
      await fit();
      expect(await page.getByRole("button", { name: "Add later" }).count()).toBe(0);
      await page.getByRole("button", { name: "Save entry details" }).click();
      await page.getByText(/include your cleaner’s lock-up confirmation/).waitFor();
      await page.goto(origin + "/cleaner?ct=" + ct);
      const lock = page.getByLabel("I locked up and left the home.");
      await lock.waitFor();
      await page.getByText(/Call the client 60–90 minutes before you plan to leave for the home/).waitFor();
      await page.getByText(/don’t travel or send a report/).waitFor();
      await page.getByText(/Wait 15 minutes from your first call or text at the door/).waitFor();
      await page.getByText(/If the client still hasn’t responded, you may leave/).waitFor();
      await page.getByText(/pause the visit. Don’t submit a report/).waitFor();
      await fit();
      const finish = page.getByRole("button", { name: "Finish & send report" });
      expect(await finish.isDisabled()).toBe(true);
      await lock.check();
      await finish.click();
      await vi.waitFor(() => expect(rows[0].report_status).toBe("sent"), { timeout: 5000 });
      await page.goto(origin + "/visit?bt=" + bt());
      await page.getByText(/confirmed they locked up and left/).waitFor();
      expect(await late.count()).toBe(0);
      await fit();
      expect(resendSubjects.filter(s => s === "Your cleaning report is ready")).toHaveLength(1);
      expect([...acceptedEmails.values()][0].body).not.toContain("test-only-entry");
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 45000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("updates open owner and customer pages and shows one cleaner contact without sending a text", async () => {
    const { browser, context, page: owner, origin } = await mobileWorld();
    try {
      await context.clock.install();
      await owner.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await owner.goto(origin + "/owner");
      await owner.getByText("No action needed in the visits shown.").waitFor();
      const date = nyDate(5);
      rows = [baseRow({ visit_date: date })];
      customers = [baseCustomer()];
      for (const event of ["card_confirmed", "client_contact"]) {
        evts.push({ visit_id: ROW_ID, booking_id: BID, event, created_at: new Date().toISOString(),
          detail: event === "client_contact" ? { phone: "4045550102" } : {} });
      }
      const customer = await context.newPage();
      customer.setDefaultTimeout(8000);
      await customer.goto(origin + "/visit?bt=" + bt());
      await customer.getByRole("heading", { name: "Requested — not confirmed yet" }).waitFor();
      await customer.getByText("Photo preferences", { exact: true }).click();
      await customer.locator("#v-zones").fill("Nursery");
      await context.clock.fastForward(46_000);
      await owner.getByRole("button", { name: "Filters", exact: true }).waitFor();
      expect(await owner.getByLabel("Hide test bookings").isVisible()).toBe(false);
      await owner.getByRole("button", { name: "Review card-ready request: Casey Client" }).click();
      const schedule = owner.locator("#block-schedule");
      await schedule.getByLabel("Cleaner", { exact: true }).selectOption(CLEANER_ID);
      await schedule.getByLabel("Confirmed visit date").fill(date);
      await schedule.getByLabel("Arrival start").fill("11:00");
      await schedule.getByLabel("Arrival end").fill("14:00");
      await owner.getByRole("button", { name: "Assign & confirm visit" }).click();
      await owner.getByText("Next: Send the cleaner link if you haven’t already").waitFor();
      const arrivalHelp = owner.getByText("Entry or arrival problem?", { exact: true });
      await arrivalHelp.click();
      await owner.getByText(/calls the client 60–90 minutes before/).waitFor();
      await owner.getByText(/the cleaner must not travel/).waitFor();
      await owner.getByRole("button", { name: "Cancel for free — entry not confirmed" }).waitFor();
      await owner.getByText(/within 15 minutes of the cleaner’s first attempt/).waitFor();
      await owner.getByText(/Leave the report unsent/).waitFor();
      await owner.getByText(/under More actions for a free cancellation/).waitFor();
      await arrivalHelp.click();
      await owner.getByRole("button", { name: "View link & message" }).click();
      const link = new URL((await owner.getByLabel("Cleaner link (full URL)").innerText()).trim());
      await context.clock.fastForward(46_000);
      await customer.getByRole("region", { name: "Confirmed visit details" }).getByText("Ana Torres", { exact: true }).waitFor();
      expect(await customer.locator("#v-zones").inputValue()).toBe("Nursery");
      expect(await customer.getByText("Cleaner hasn’t arrived?").count()).toBe(0);
      const cleaner = await context.newPage();
      cleaner.setDefaultTimeout(8000);
      await cleaner.goto(origin + link.pathname + link.search);
      await cleaner.getByText(/Entry arrangements are still missing/).waitFor();
      await cleaner.getByRole("link", { name: /Call client/ }).waitFor();
      expect(await cleaner.getByRole("link", { name: /Text client/ }).count()).toBe(1);
      expect(await cleaner.getByRole("button", { name: "Copy number" }).count()).toBe(1);
      await context.clock.fastForward(46_000);
      await owner.getByText("Next: Waiting for the cleaner’s report").waitFor();
      expect(rows).toHaveLength(1);
      expect(evts.filter(e => e.event === "visit_confirmed")).toHaveLength(1);
      expect(piCalls).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 55_000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("shows both email failure actions and clears them after the owner resends", async () => {
    seedOwnerEmailFailures();
    const { browser, context, page, origin } = await mobileWorld();
    try {
      await context.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner");
      const queue = page.getByRole("region", { name: "What needs your attention" });
      const requestAction = queue.getByRole("button", { name: "Check request email: New Request" });
      const confirmationAction = queue.getByRole("button", { name: "Check confirmation email: Casey Client" });
      await requestAction.waitFor();
      await confirmationAction.waitFor();
      await requestAction.click();
      await page.getByText("Owner notification failed — the request email did not go out.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Resend owner notification" }).click();
      await page.getByText("Owner notification sent.", { exact: true }).waitFor();
      await page.getByText("Contact & details", { exact: true }).click();
      await page.getByText("Owner notification: sent.", { exact: true }).waitFor();
      const back = page.getByRole("button", { name: "← Back to visits" });
      await back.click();
      await confirmationAction.waitFor();
      expect(await requestAction.count()).toBe(0);
      await confirmationAction.click();
      await page.getByRole("button", { name: "Resend confirmation email" }).click();
      await page.getByText("Confirmation email sent.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Resend confirmation email" }).waitFor({ state: "hidden" });
      const schedule = page.locator("#block-schedule");
      if (!await schedule.isVisible()) await page.getByText("Schedule & confirmation", { exact: true }).click();
      await page.getByText("Confirmation email: sent.", { exact: true }).waitFor();
      await back.click();
      await queue.waitFor();
      expect(await confirmationAction.count()).toBe(0);
      expect(resendSubjects).toHaveLength(2);
      expect(piCalls).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 45_000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("shows a late bounce on mobile and ignores it after a successful resend", async () => {
    confirmedWorld();
    rows[0].visit_date = nyDate(2);
    rows[0].entry_method = "home";
    const incident = { visit_id: ROW_ID, booking_id: BID, detail: { email_id: "previous-confirmation" } };
    const created_at = new Date(Date.now() - 1000).toISOString();
    evts.push({ ...incident, id: 10, event: "confirmation_email_sent", created_at },
      { ...incident, id: 11, event: "confirmation_email_bounced", created_at });
    const { browser, context, page, origin } = await mobileWorld();
    try {
      await context.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await page.goto(origin + "/owner");
      const queue = page.getByRole("region", { name: "What needs your attention" });
      const warning = queue.getByRole("button", { name: "Check confirmation email: Casey Client" });
      await warning.click();
      await page.getByText("Visit confirmed. Confirmation email failed.", { exact: true }).waitFor();
      await page.locator("#block-summary").getByText("Next: Check the customer’s email and resend the confirmation", { exact: true }).waitFor();
      expect(resendSubjects).toHaveLength(0);
      await page.getByRole("button", { name: "Resend confirmation email" }).click();
      await page.getByText("Confirmation email sent.", { exact: true }).waitFor();
      evts.push({ ...incident, id: 12, event: "confirmation_email_bounced", created_at: new Date().toISOString() });
      await page.goto(origin + "/owner?visit=" + ROW_ID);
      await page.getByRole("heading", { name: "Casey Client" }).waitFor();
      if (!await page.locator("#block-schedule").isVisible()) await page.getByText("Schedule & confirmation", { exact: true }).click();
      await page.getByText("Confirmation email: sent.", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Resend confirmation email" }).count()).toBe(0);
      expect(resendSubjects).toHaveLength(1);
      expect(piCalls).toHaveLength(0);
    } finally {
      await browser.close();
    }
  }, 45_000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("assigns a cleaner, sends a mixed visit and returns a written correction for customer approval", async () => {
    const scope = ["Kitchen", "Bedroom", "Bathroom", "Office"].map((name) => ({
      name, items: [{ label: "Check " + name.toLowerCase() + " surfaces", done: false }],
    }));
    rows = [baseRow({ checklist: { rooms: scope, problem_note: "Private supplies note" },
      no_photo_zones: "Bedroom", entry_method: "lockbox", entry_notes: "Private lockbox 8426",
      cleaner_pay_cents: 11743 })];
    customers = [baseCustomer()];
    const { browser, context, page, origin, openRoom } = await mobileWorld();
    try {
      const owner = await context.newPage();
      owner.setDefaultTimeout(10000);
      await owner.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await owner.goto(origin + "/owner?visit=" + ROW_ID);
      await owner.locator("#block-summary summary").filter({ hasText: "More actions" }).click();
      const accept = owner.getByRole("button", { name: "Accept request for scheduling" });
      await accept.click();
      await accept.waitFor({ state: "hidden" });
      const schedule = owner.locator("#block-schedule");
      await schedule.getByLabel("Cleaner", { exact: true }).selectOption(CLEANER_ID);
      await schedule.getByLabel("Confirmed visit date").fill(VISIT_DATE);
      await schedule.getByLabel("Arrival start").fill("11:00");
      await schedule.getByLabel("Arrival end").fill("14:00");
      await owner.getByRole("button", { name: "Assign & confirm visit" }).click();
      await owner.getByRole("button", { name: "View link & message" }).click();
      const link = owner.getByLabel("Cleaner link (full URL)");
      await link.waitFor();
      const assignedLink = new URL((await link.innerText()).trim());
      const ct = assignedLink.searchParams.get("ct");
      expect(ct).toBeTruthy();
      const jobUrl = origin + assignedLink.pathname + assignedLink.search;
      await page.goto(jobUrl);
      await page.getByRole("heading", { name: "Your cleaning job" }).waitFor();
      await page.locator(".cleaner-progress").getByRole("progressbar", { name: "Rooms ready" }).waitFor();
      const office = await openRoom("Office");
      await office.getByLabel("Skipped", { exact: true }).check();
      await office.getByLabel("What did you skip and why?").fill("Client asked us to leave the office closed.");
      await office.getByLabel("The client asked me to skip this room").check();
      await page.getByRole("button", { name: "Visit guide" }).click();
      for (const name of ["Before the visit", "During the visit", "After the visit"]) {
        await page.getByRole("heading", { name, exact: true }).waitFor();
      }
      const guide = page.getByRole("dialog");
      await guide.getByText(/Gatehouse will send your payment for the original visit within 1–3 business days/).waitFor();
      expect(await guide.innerText()).toContain("one return visit");
      expect(await guide.innerText()).toContain("send you the details in writing");
      expect(await guide.innerText()).not.toContain("Take a before photo");
      expect(await guide.innerText()).toContain("Reply “I’ll take it” to accept");
      await page.getByRole("button", { name: "Close guide" }).click();
      await page.getByRole("heading", { name: "Your pay and return visit" }).waitFor();
      expect(await office.getAttribute("open")).not.toBeNull();
      expect(await office.getByRole("textbox").inputValue()).toContain("office closed");
      const bedroom = await openRoom("Bedroom");
      await bedroom.getByLabel("Complete", { exact: true }).check();
      expect(await bedroom.locator('input[type="file"]').count()).toBe(0);
      expect((await CL({ ct, action: "photo_sign", room: "Bedroom", kind: "after" })).code).toBe(403);
      const image = await page.evaluate(() => {
        const c = document.createElement("canvas"); c.width = 160; c.height = 120;
        c.getContext("2d")!.fillRect(0, 0, 160, 120); return c.toDataURL("image/png").split(",")[1];
      });
      const file = { name: "room.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") };
      const kitchen = await openRoom("Kitchen");
      expect(await kitchen.getByLabel("Gallery (damage)").count()).toBe(0);
      await kitchen.getByLabel("Complete", { exact: true }).check();
      await kitchen.getByLabel("Gallery (after)").setInputFiles(file);
      await kitchen.getByRole("button", { name: "Retry", exact: true }).click();
      await kitchen.getByAltText("Kitchen after").waitFor();
      // A replacement must be uploadable, including the same file after removal.
      await kitchen.getByRole("button", { name: "Remove photo" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove photo" }).click();
      await kitchen.getByAltText("Kitchen after").waitFor({ state: "detached" });
      expect(photos.filter((p) => p.room === "Kitchen")).toHaveLength(0);
      await kitchen.getByLabel("Gallery (after)").setInputFiles(file);
      await kitchen.getByAltText("Kitchen after").waitFor();
      const bath = await openRoom("Bathroom");
      await bath.getByLabel("Partially complete").check();
      await bath.getByLabel("What did you skip and why?").fill("The shower was out of service.");
      await bath.getByLabel("Gallery (after)").setInputFiles(file);
      await bath.getByAltText("Bathroom after").waitFor();
      const finish = page.getByRole("button", { name: "Send to Gatehouse for review" });
      await finish.dblclick();
      await page.getByText(/waiting for the owner to review/).waitFor();
      expect(rows[0]).toMatchObject({ report_status: "submitted", report_sent_at: null });
      expectHeldVisitNotice();
      expect(piCalls).toHaveLength(0);
      await owner.reload();
      await owner.getByText("Review unfinished work before billing").waitFor();
      await owner.getByRole("button", { name: "Publish & notify customer" }).click();
      expect(reportEmailLink).toBe("");
      await owner.getByRole("alertdialog").getByRole("button", { name: "Yes, client agreed" }).click();
      await vi.waitFor(() => expect(rows[0].report_status).toBe("sent"));
      expect(photos.map((p) => p.kind)).toEqual(["after", "after"]);
      expectReleasedReport();
      const sentAt = rows[0].report_sent_at;
      expect((await CL({ ct, action: "submit" })).body.already).toBe(true);
      expect(rows[0].report_sent_at).toBe(sentAt);
      expect(resendSubjects.filter((s) => s === "Your cleaning report is ready")).toHaveLength(1);
      expect(piCalls).toHaveLength(0);
      const client = new URL(reportEmailLink);
      await page.goto(origin + client.pathname + client.search + client.hash);
      await page.getByRole("heading", { name: "Room results" }).waitFor();
      await page.getByText("The shower was out of service.", { exact: true }).waitFor();
      await page.getByText("Client asked us to leave the office closed.", { exact: true }).waitFor();
      const bathroomResult = page.getByRole("article", { name: "Bathroom", exact: true });
      await bathroomResult.getByText("Partially complete", { exact: true }).waitFor();
      await bathroomResult.getByText("The shower was out of service.", { exact: true }).waitFor();
      await bathroomResult.getByRole("button", { name: /Enlarge photo: Bathroom/ }).first().waitFor();
      await page.getByRole("article", { name: "Office", exact: true }).getByText("Skipped", { exact: true }).waitFor();
      const overview = page.getByRole("group", { name: "Room overview" });
      await overview.getByRole("button", { name: "View Bathroom", exact: true }).click();
      expect(await bathroomResult.evaluate(el => el.parentElement === document.activeElement)).toBe(true);
      await page.goto(origin + "/report" + client.search);
      await page.getByRole("button", { name: /Approve & pay.*200/ }).waitFor();
      await overview.getByRole("button", { name: "View Office", exact: true }).waitFor();
      const data = await RPGET();
      expect((data.body.photo_items as Row[]).map((p) => p.room).sort()).toEqual(["Bathroom", "Kitchen"]);
      const privateDetails = /8426|Private supplies note|cleaner_pay|11743|117\.43|pay and return visit|original checklist.*in writing/i;
      const visit = await VSGET();
      for (const payload of [data.body, visit.body, ...acceptedEmails.values()]) {
        expect(JSON.stringify(payload)).not.toMatch(privateDetails);
      }
      expect(await page.locator("body").innerText()).not.toMatch(privateDetails);
      expect(visit.body.entry_choice).toBeNull();
      // Keep a second tab on the original report through the re-clean.
      const originalTab = await context.newPage();
      originalTab.setDefaultTimeout(10000);
      await originalTab.goto(origin + "/report" + client.search);
      const originalOverview = originalTab.getByRole("group", { name: "Room overview" });
      await originalOverview.getByRole("button", { name: "View Bathroom", exact: true }).waitFor();
      await page.getByRole("button", { name: "Report an issue", exact: true }).click();
      await page.getByLabel("Which room?").selectOption("Bathroom");
      await page.getByLabel("What isn't right?").fill("Please check the bathroom counter.");
      await page.getByRole("button", { name: "Send — pause payment" }).click();
      await vi.waitFor(() => expect(rows[0].issue_open).toBe(true));
      expect((await RP({ action: "approve", seen_publication_id: data.body.publication_id })).code).toBe(409);
      expect(piCalls).toHaveLength(0);

      await owner.reload();
      await owner.getByLabel("Your decision for the client").fill("We’ll return to clean the bathroom counter.");
      await owner.getByRole("button", { name: "Arrange re-clean" }).click();
      await owner.getByRole("alertdialog").getByRole("button", { name: "Arrange re-clean" }).click();
      await vi.waitFor(() => expect(evts.some((event) => event.event === "issue_decision")).toBe(true));
      const task = "Remove the sticky spot from the bathroom counter and recheck the surface.";
      await owner.getByLabel("Room for correction").selectOption("Bathroom");
      await owner.getByLabel("Task for the cleaner").fill(task);
      await owner.getByRole("button", { name: "Request changes" }).click();
      await vi.waitFor(() => expect(rows[0].report_status).toBe("returned"));
      await page.goto(jobUrl);
      await page.getByText("Bathroom — " + task, { exact: true }).waitFor();
      await page.getByRole("button", { name: "Open correction — Bathroom" }).click();
      const correction = await openRoom("Bathroom");
      await correction.getByLabel("Complete", { exact: true }).check();
      await correction.getByLabel("Gallery (after)").setInputFiles(file);
      await vi.waitFor(() => expect(photos.filter((p) => p.room === "Bathroom")).toHaveLength(2));
      await page.getByRole("button", { name: "Send to Gatehouse for review" }).click();
      await page.getByText(/waiting for the owner to review/).waitFor();
      expect(rows[0]).toMatchObject({ issue_open: true, report_status: "submitted", amount_cents: 20000 });
      expect((await RPGET()).body.publication_id).toBe(data.body.publication_id);
      expect(resendSubjects.filter((s) => s === "Your cleaning report is ready")).toHaveLength(1);
      expect(piCalls).toHaveLength(0);

      await owner.reload();
      await owner.getByRole("button", { name: "Publish & notify customer" }).click();
      await owner.getByRole("alertdialog").getByRole("button", { name: "Yes, client agreed" }).click();
      await owner.getByRole("alertdialog").getByRole("button", { name: "Publish report" }).click();
      await vi.waitFor(() => expect(resendSubjects.filter((s) => s === "Your cleaning report is ready")).toHaveLength(2));
      expect(rows[0]).toMatchObject({ issue_open: false, issue_ever: true, amount_cents: 20000 });
      expect(piCalls).toHaveLength(0);
      const updated = new URL(reportEmailLink);
      await page.goto(origin + updated.pathname + updated.search + updated.hash);
      await page.getByRole("heading", { name: "Room results" }).waitFor();
      expect(await page.locator("body").innerText()).not.toContain(task);
      const report = await RPGET();
      expect(report.body.publication_id).not.toBe(data.body.publication_id);
      expect(report.body.checklist).toMatchObject({ rooms: expect.arrayContaining([expect.objectContaining({ name: "Bathroom", result: "complete" })]) });
      expect(JSON.stringify(report.body)).not.toMatch(privateDetails);
      // An approval for the old version must show the correction without charging.
      await originalTab.getByRole("button", { name: /Approve & pay.*200/ }).click();
      await originalTab.getByRole("alert").filter({ hasText: /review the latest version/i }).waitFor();
      expect(await originalOverview.getByRole("button").allTextContents()).toEqual(["View Office"]);
      expect(piCalls).toHaveLength(0);
      await page.goto(origin + "/report" + updated.search);
      await page.getByRole("button", { name: /Approve & pay.*200/ }).click();
      await page.getByText(/This visit is paid/).waitFor();
      expect(piCalls.filter((intent) => intent.ok).map((intent) => intent.amount)).toEqual(["20000"]);
    } finally { await browser.close(); }
  }, 110000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("holds damage and an unapproved skip until the owner gives the cleaner instructions", async () => {
    const ct = confirmedWorld();
    const { browser, context, page, origin, openRoom } = await mobileWorld();
    try {
      await context.clock.install();
      await page.goto(origin + "/cleaner?ct=" + ct);
      const kitchen = await openRoom("Kitchen");
      await kitchen.getByLabel("Skipped", { exact: true }).check();
      await kitchen.getByLabel("What did you skip and why?").fill("Kitchen door was locked.");
      await kitchen.getByRole("button", { name: "Contact Gatehouse" }).click();
      await kitchen.getByRole("button", { name: "Send to owner" }).click();
      await kitchen.getByText("Waiting for Gatehouse", { exact: true }).waitFor();
      const bath = await openRoom("Bathrooms");
      expect(await bath.getByLabel("Gallery (damage)").count()).toBe(0);
      await bath.getByRole("button", { name: "Contact Gatehouse" }).click();
      await bath.getByLabel("Message to Gatehouse").fill("I chipped the soap dish.");
      await bath.getByRole("button", { name: "Send to owner" }).click();
      await bath.getByText("Waiting for Gatehouse", { exact: true }).waitFor();
      expect((await CL({ ct, action: "submit" })).body.error).toBe("owner_decision_required");
      expect((await BA({ action: "send_report", booking_id: BID })).code).toBeGreaterThanOrEqual(400);
      expect((await RPGET()).body.checklist).toBeNull();
      expect(rows[0].report_sent_at).toBeNull();
      expect(acceptedEmails.size).toBe(0);
      const owner = await context.newPage();
      await owner.addInitScript(() => sessionStorage.setItem("gh_admin_token", "adm-secret"));
      await owner.goto(origin + "/owner?visit=" + ROW_ID);
      await owner.getByText("Kitchen door was locked.", { exact: true }).waitFor();
      for (const [reason, decision] of [["Kitchen door was locked.", "Leave the kitchen closed."], ["I chipped the soap dish.", "I will contact the client. You may finish."]]) {
        const card = owner.locator("#block-report div.border-amber-500\\/50").filter({ has: owner.getByText(reason, { exact: true }) });
        await card.getByLabel("Instructions for the cleaner").fill(decision);
        await card.getByRole("button", { name: "Send decision to cleaner" }).click();
        await card.getByText("Your response: " + decision, { exact: true }).waitFor();
      }
      expect(acceptedEmails.size).toBe(0);
      await context.clock.fastForward(46_000);
      await page.getByRole("button", { name: "View reply — Bathrooms" }).waitFor();
      await bath.getByText("I will contact the client. You may finish.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await bath.getByText("I will contact the client. You may finish.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Send to Gatehouse for review" }).click();
      await page.getByText(/waiting for the owner to review/).waitFor();
      expect(rows[0].report_sent_at).toBeNull();
      expectHeldVisitNotice();
      await owner.reload();
      await owner.getByRole("button", { name: "Publish & notify customer" }).click();
      await owner.getByRole("alertdialog").getByRole("button", { name: "Yes, client agreed" }).click();
      await vi.waitFor(() => expect(rows[0].report_status).toBe("sent"));
      expectReleasedReport();
      expect(JSON.stringify((await RPGET()).body)).not.toContain("soap dish");
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 75000);

  it.runIf(process.env.GATEHOUSE_MOBILE_URL)("opens an older report with its original task checks and before and after photos", async () => {
    sentWorld();
    rows[0].checklist = { rooms: [{ name: "Kitchen", items: [{ label: "Wipe original counters", done: true }] }] };
    customers[0].metadata.gh_rp_source = "db";
    const { browser, page, origin } = await mobileWorld();
    try {
      await page.goto(origin + "/report?bt=" + bt());
      await page.getByRole("heading", { name: "What was done" }).waitFor();
      await page.getByText(/Wipe original counters/).waitFor();
      await page.getByText("Before", { exact: true }).first().waitFor();
      await page.getByText("After", { exact: true }).first().waitFor();
      const data = await RPGET();
      expect((data.body.photo_items as Row[]).map((p) => p.kind)).toEqual(["before", "after", "before", "after"]);
      expect(JSON.stringify(data.body.checklist)).not.toContain('"result"');
      expect(piCalls).toHaveLength(0);
    } finally { await browser.close(); }
  }, 35000);

  for (const path of ["visit", "report"]) {
    it.runIf(process.env.GATEHOUSE_MOBILE_URL)("saves the selected issue photo on /" + path, async () => {
      sentWorld();
      customers[0].metadata.gh_rp_source = "db";
      const { browser, page, origin } = await mobileWorld();
      try {
        await page.goto(origin + "/" + path + "?bt=" + bt());
        const openIssue = page.getByRole("button", { name: "Report an issue", exact: true });
        await openIssue.click();
        await page.getByLabel("Which room?").selectOption("Kitchen");
        await page.getByLabel("What isn't right?").fill("Please check the counter.");
        expect(await page.getByRole("button", { name: /Approve & pay/i }).count()).toBe(0);
        expect(await page.getByText(/This draft hasn’t been sent/).count()).toBe(1);
        expect((await RPGET()).body.charge_timer_blocked).toBe(false);
        const image = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 160;
          canvas.height = 120;
          canvas.getContext("2d")!.fillRect(0, 0, 160, 120);
          return canvas.toDataURL("image/png").split(",")[1];
        });
        const file = { name: "counter.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") };
        const picker = page.getByLabel(/Add a photo/);
        const attached = page.getByText("Photo attached.", { exact: true });
        await picker.setInputFiles(file);
        await attached.waitFor();
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await openIssue.click();
        expect(await page.getByLabel("What isn't right?").inputValue()).toBe("Please check the counter.");
        expect(await picker.inputValue()).toBe("");
        expect(await attached.count()).toBe(0);
        await picker.setInputFiles(file);
        await attached.waitFor();
        for (const width of [320, 430, 820, 1440, 390]) {
          await page.setViewportSize({ width, height: 844 });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        }
        await page.getByRole("button", { name: /^Send.*pause payment$/ }).click();
        await vi.waitFor(() => expect(evts.some(e => e.event === "client_photo_stored")).toBe(true));
        const clientPhotos = photos.filter(p => p.kind === "client");
        expect(clientPhotos).toHaveLength(1);
        expect(clientPhotos[0]).toMatchObject({ room: "Kitchen", visit_id: ROW_ID });
        const bytes = storedImages.get(String(clientPhotos[0].storage_path));
        expect(bytes?.subarray(0, 3).toString("hex")).toBe("ffd8ff");
        expect((await RPGET()).body).toMatchObject({ state: "issue_open", charge_timer_blocked: true });
        expect(piCalls).toHaveLength(0);
      } finally { await browser.close(); }
    }, 35000);
  }
});
