// @vitest-environment node
// Visit confirmation flow: the owner confirms, the client sees Confirmed,
// the cleaner only works on confirmed visits, and a report submitted
// without confirmation is a "Needs review" record — never a client-facing
// "cleaning complete" next to "awaiting confirmation".
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { hashToken } from "../../api/_db";
import bookingAction from "../../api/booking-action";
import cleanerHandler from "../../api/cleaner";
import visitHandler from "../../api/visit";
import { signBooking } from "../../api/create-checkout-session";
import { formatArrivalWindow } from "../lib/utils";

const BID = "bid-confirm-flow";
const VISIT_ID = "22222222-3333-4444-5555-666666666666";
// Today in America/New_York: the fixed 2026-11-10 aged past and the
// past-date guard (G3) now rejects it. Today satisfies BOTH gates —
// confirm accepts today, and the cleaner submit gate allows submitting
// on the visit date — so a fixed future date would break the submit
// tests below.
const nyDate = (days: number) => {
  const d = new Date(Date.now() + days * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
};
const TODAY_NY = nyDate(0);

type Row = Record<string, unknown>;
type Ev = { visit_id: string | null; event: string; detail?: Row | null; created_at?: string };

function res() {
  return {
    code: 0,
    body: {} as Record<string, unknown>,
    headers: {} as Record<string, string>,
    status(code: number) { this.code = code; return this; },
    json(body: Record<string, unknown>) { this.body = body; },
    setHeader(name: string, value: string) { this.headers[name] = value; },
    end: vi.fn(),
  };
}

const CUSTOMER = {
  id: "cus_test_confirm",
  email: "client@example.com",
  name: "Casey Client",
  metadata: { gh_booking_id: BID, gh_state: "card_ready", gh_first_price_cents: "14900" },
};

function makeRow(overrides: Row = {}): Row {
  return {
    id: VISIT_ID,
    booking_id: BID,
    visit_no: 1,
    status: "requested",
    report_status: "none",
    visit_date: TODAY_NY,
    window: "midday",
    service: "Standard cleaning",
    client_name: "Casey Client",
    client_email: "client@example.com",
    amount_cents: 14900,
    cleaner_name: null,
    cleaner_token_hash: null,
    cleaner_token_expires: null,
    cleaner_link_version: null,
    cleaner_link_issuance: null,
    cleaner_profile: null,
    checklist: { rooms: [] },
    ...overrides,
  };
}

describe("visit confirmation flow", () => {
  let rows: Row[];
  let events: Ev[];
  let photos: Row[];
  let resendOk: boolean;
  let emails: Row[];
  let cards: Row[];

  const supRes = (data: unknown, ok = true, status = 200) => ({
    ok, status,
    json: async () => data,
    text: async () => (typeof data === "string" ? data : JSON.stringify(data)),
  });

  const installFetch = () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("api.stripe.com")) {
        if (u.includes("/customers/search")) return supRes({ data: [{ ...CUSTOMER, metadata: { ...CUSTOMER.metadata } }] });
        if (u.includes("/payment_methods")) return supRes({ data: cards });
        if (u.includes(`/customers/${CUSTOMER.id}`)) return supRes({ ...CUSTOMER, metadata: { ...CUSTOMER.metadata } });
        return supRes({ id: CUSTOMER.id });
      }
      if (u.includes("api.resend.com")) {
        emails.push(JSON.parse(String(init?.body ?? "{}")) as Row);
        return supRes({ id: "email-1" }, resendOk, resendOk ? 200 : 500);
      }
      if (u.includes("/rest/v1/gh_visit_access")) return supRes([]);
      if (u.includes("/rest/v1/gh_visits")) {
        if (method === "PATCH") {
          const patch = JSON.parse(String(init?.body ?? "{}")) as Row;
          const m = /id=eq\.([^&]+)/.exec(u) ?? /booking_id=eq\.([^&]+)/.exec(u);
          const key = m ? decodeURIComponent(m[1]) : "";
          // PostgREST in.(...) filter, used by compare-and-swap updates:
          // only rows in an expected pre-state are actually updated.
          const inM = /report_status=in\.\(([^)]+)\)/.exec(u);
          const allowed = inM ? new Set(decodeURIComponent(inM[1]).split(",")) : null;
          const matched = rows.filter((r) => (r["id"] === key || r["booking_id"] === key) && (!allowed || allowed.has(String(r["report_status"] ?? ""))));
          for (const r of matched) Object.assign(r, patch);
          const prefer = init?.headers?.["Prefer"] ?? init?.headers?.["prefer"] ?? "";
          return supRes(prefer.includes("return=representation") ? matched : null);
        }
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Row;
          const created = { ...makeRow(), ...body, id: body["id"] ?? VISIT_ID };
          rows.push(created);
          return supRes([created]);
        }
        let out = [...rows];
        const qs = new URLSearchParams(u.split("?")[1] ?? "");
        const eq = (k: string) => {
          const v = qs.get(k);
          return v && v.startsWith("eq.") ? decodeURIComponent(v.slice(3)) : null;
        };
        const bid = eq("booking_id");
        const id = eq("id");
        const hash = eq("cleaner_token_hash");
        if (bid) out = out.filter((r) => r["booking_id"] === bid);
        if (id) out = out.filter((r) => r["id"] === id);
        if (hash) out = out.filter((r) => r["cleaner_token_hash"] === hash);
        return supRes(out.slice(0, 1));
      }
      if (u.includes("/rest/v1/gh_events")) {
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Partial<Ev>;
          events.push({ ...body, visit_id: body.visit_id ?? null, event: body.event ?? "", created_at: new Date().toISOString() });
          return supRes([{ id: events.length }]);
        }
        let out = [...events];
        const qs = new URLSearchParams(u.split("?")[1] ?? "");
        const eq = (k: string) => {
          const v = qs.get(k);
          return v && v.startsWith("eq.") ? decodeURIComponent(v.slice(3)) : null;
        };
        const vid = eq("visit_id");
        const ev = eq("event");
        if (vid) out = out.filter((e) => e.visit_id === vid);
        if (ev) out = out.filter((e) => e.event === ev);
        return supRes(out);
      }
      if (u.includes("/rest/v1/gh_photos")) {
        let out = [...photos];
        const qs = new URLSearchParams(u.split("?")[1] ?? "");
        const vid = qs.get("visit_id");
        if (vid && vid.startsWith("eq.")) out = out.filter((p) => p["visit_id"] === decodeURIComponent(vid.slice(3)));
        return supRes(out);
      }
      return supRes({}, false, 404);
    }));
  };

  const call = async (body: Record<string, unknown>, auth = "Bearer adm-secret") => {
    const r = res();
    await bookingAction(
      { method: "POST", headers: { authorization: auth }, body } as never,
      r as never,
    );
    return r;
  };

  const clean = async (method: "GET" | "POST", body: Record<string, unknown> | null, query: Record<string, string> = {}) => {
    const r = res();
    await cleanerHandler(
      { method, headers: {}, query, body } as never,
      r as never,
    );
    return r;
  };

  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    vi.stubEnv("BOOKING_LINK_SECRET", "visit-link-fixture");
    vi.stubEnv("ADMIN_TOKEN", "adm-secret");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("CLEANER_LINK_SECRET", "test-cleaner-secret-123");
    vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    rows = [makeRow()];
    events = [];
    photos = [];
    resendOk = true;
    emails = [];
    cards = [];
    installFetch();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const confirmVisit = () => call({
    action: "confirm", booking_id: BID,
    confirmed_date: TODAY_NY, confirmed_window: "midday",
  });

  const assignCleaner = async () => {
    rows[0]["cleaner_name"] = "Test Cleaner";
    rows[0]["cleaner_token_hash"] = hashToken("legacy-cleaner-token-1234567890");
    // +5 days: production links cover the visit date + 2 days, and
    // confirm rotates a link that would expire before the confirmed
    // date + 2 days (H2). A +24h expiry would rotate on confirm and
    // invalidate the legacy token the submit below uses.
    rows[0]["cleaner_token_expires"] = new Date(Date.now() + 5 * 86400000).toISOString();
  };

  it("confirm is owner-only", async () => {
    await assignCleaner();
    const r = await call({
      action: "confirm", booking_id: BID,
      confirmed_date: TODAY_NY, confirmed_window: "midday",
    }, "Bearer wrong");
    expect(r.code).toBe(401);
    expect(rows[0]["status"]).toBe("requested");
  });

  it("confirm requires an assigned cleaner", async () => {
    const r = await confirmVisit();
    expect(r.code).toBe(400);
    expect(r.body["error"]).toBe("cleaner_required");
    expect(rows[0]["status"]).toBe("requested");
  });

  it("confirm saves date, window, and cleaner, and logs the event", async () => {
    await assignCleaner();
    const r = await confirmVisit();
    expect(r.body["ok"]).toBe(true);
    expect(r.body["email_sent"]).toBe(true);
    expect(rows[0]["status"]).toBe("confirmed");
    expect(rows[0]["visit_date"]).toBe(TODAY_NY);
    expect(rows[0]["window"]).toBe("midday");
    expect(events.some((e) => e.event === "visit_confirmed")).toBe(true);
    expect(events.some((e) => e.event === "confirmation_email_sent")).toBe(true);
    expect(events.find(e => e.event === "confirmation_email_sent")?.detail).toEqual({ email_id: "email-1" });
    expect(emails[0].tags).toContainEqual({ name: "gh_confirmation", value: "1" });
  });

  it.each([
    ["morning", "7–11 AM ET", "7–11 AM ET"],
    ["midday", "11 AM–2 PM ET", "11 AM–2 PM ET"],
    ["afternoon", "2–5 PM ET", "2–5 PM ET"],
    ["10:30 AM–12:30 PM", "10:30 AM–12:30 PM", "10:30 AM–12:30 PM (Atlanta time)"],
  ])("keeps the original private link current and its confirmation email consistent (%s)", async (window, printedWindow, emailWindow) => {
    cards = [{ id: "pm_confirm_fixture", card: { brand: "visa", last4: "4242" } }];
    const notes = "Private preparation note: pets stay in the office; clean that room last";
    const code = "Private access code: guest-654321";
    rows[0]["entry_notes"] = notes;
    rows[0]["access_notes"] = code;
    events.push({ visit_id: VISIT_ID, event: "client_note", detail: { text: notes } });
    const { token } = signBooking("visit-link-fixture", {
      bid: BID, email: CUSTOMER.email, name: CUSTOMER.name,
      service: "Standard cleaning", first: "149", date: TODAY_NY,
    });
    const readOriginalLink = async () => {
      const result = res();
      await visitHandler({ method: "GET", headers: {}, query: { bt: token } } as never, result as never);
      expect(result.code).toBe(200);
      return result.body;
    };
    const requested = await readOriginalLink();
    expect(requested).toMatchObject({
      ok: true, state: "awaiting_confirmation", cleaner: null,
      booking: { requested_date: TODAY_NY, confirmed_date: "" },
    });

    await assignCleaner();
    rows[0]["cleaner_name"] = "Taylor Morgan";
    const confirmedDate = nyDate(1);
    const saved = await call({ action: "confirm", booking_id: BID, confirmed_date: confirmedDate, confirmed_window: window });
    expect(saved.body).toMatchObject({ ok: true, email_sent: true });
    const confirmed = await readOriginalLink();
    expect(confirmed).toMatchObject({
      ok: true, state: "confirmed", cleaner: { name: "Taylor Morgan" },
      booking: { requested_date: TODAY_NY, confirmed_date: confirmedDate, window },
    });
    expect(formatArrivalWindow((confirmed.booking as Row).window as string)).toBe(printedWindow);
    expect(emails).toHaveLength(1);
    const email = emails[0];
    const printedDate = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric",
    }).format(new Date(`${confirmedDate}T12:00:00Z`));
    for (const body of [String(email.text), String(email.html)]) {
      expect(body).toContain(`Date: ${printedDate}`);
      expect(body).toContain(`Arrival window: ${emailWindow}`);
      expect(body).toContain("Cleaner: Taylor Morgan");
      expect(body).not.toContain(notes);
      expect(body).not.toContain(code);
    }
    const html = String(email.html);
    expect(html.match(/<table role="presentation"/g)).toHaveLength(1);
    const action = html.match(/<a href="([^"]+)"[^>]*>View your visit<\/a>/);
    expect(action).not.toBeNull();
    const link = new URL(action![1]);
    expect(link.pathname).toBe("/visit");
    const newToken = link.searchParams.get("bt");
    expect(newToken).toBeTruthy();
    expect(String(email.text)).toContain(action![1]);
    const fromEmail = res();
    await visitHandler({ method: "GET", headers: {}, query: { bt: newToken } } as never, fromEmail as never);
    expect(fromEmail.body).toMatchObject({ state: "confirmed", cleaner: { name: "Taylor Morgan" }, booking: { confirmed_date: confirmedDate, window } });
  });

  it("re-confirming the same visit sends no duplicate email", async () => {
    await assignCleaner();
    const first = await confirmVisit();
    expect(first.body["email_sent"]).toBe(true);
    const second = await confirmVisit();
    expect(second.body["already_confirmed"]).toBe(true);
    expect(second.body["email_sent"]).toBe(false);
    expect(events.filter((e) => e.event === "visit_confirmed").length).toBe(1);
  });

  it("confirm refuses cancelled visits", async () => {
    await assignCleaner();
    rows[0]["status"] = "cancelled";
    const r = await confirmVisit();
    expect(r.code).toBe(409);
    expect(r.body["error"]).toBe("invalid_transition");
  });

  it("a report submitted without confirmation needs review, repair confirms it", async () => {
    await assignCleaner();
    rows[0]["report_status"] = "submitted";
    rows[0]["status"] = "report_submitted";
    const blocked = await confirmVisit();
    expect(blocked.code).toBe(409);
    expect(blocked.body["error"]).toBe("needs_review");
    expect(rows[0]["status"]).toBe("report_submitted");
    const repaired = await call({
      action: "confirm", booking_id: BID,
      confirmed_date: TODAY_NY, confirmed_window: "midday", repair: true,
    });
    expect(repaired.body["ok"]).toBe(true);
    expect(rows[0]["status"]).toBe("confirmed");
    // The submitted report is kept in review, not dropped.
    expect(rows[0]["report_status"]).toBe("submitted");
    expect(events.some((e) => e.event === "visit_confirmed")).toBe(true);
  });

  it("email failure keeps the confirmation and resend delivers it", async () => {
    await assignCleaner();
    resendOk = false;
    const r = await confirmVisit();
    expect(r.body["ok"]).toBe(true);
    expect(r.body["email_sent"]).toBe(false);
    expect(rows[0]["status"]).toBe("confirmed");
    expect(events.some((e) => e.event === "confirmation_email_failed")).toBe(true);
    resendOk = true;
    const retry = await call({ action: "resend_confirmation", booking_id: BID });
    expect(retry.body["ok"]).toBe(true);
    expect(retry.body["email_sent"]).toBe(true);
    expect(events.find(e => e.event === "confirmation_email_sent")?.detail).toEqual({ email_id: "email-1" });
    // Resend never re-creates the confirmation.
    expect(events.filter((e) => e.event === "visit_confirmed").length).toBe(1);
  });

  it("resend refuses an unconfirmed visit", async () => {
    const r = await call({ action: "resend_confirmation", booking_id: BID });
    expect(r.code).toBe(409);
    expect(r.body["error"]).toBe("not_confirmed");
  });

  it("cleaner submit is blocked on unconfirmed visits", async () => {
    await assignCleaner();
    const r = await clean("POST",
      { ct: "legacy-cleaner-token-1234567890", action: "submit", checklist: { rooms: [] } },
    );
    expect(r.code).toBe(409);
    expect(r.body["error"]).toBe("visit_not_confirmed");
    expect(rows[0]["report_status"]).toBe("none");
  });

  it("cleaner checklist edits are blocked on unconfirmed visits", async () => {
    await assignCleaner();
    const r = await clean("POST",
      { ct: "legacy-cleaner-token-1234567890", action: "checklist", checklist: { rooms: [] } },
    );
    expect(r.code).toBe(409);
    expect(r.body["error"]).toBe("visit_not_confirmed");
  });

  it("cleaner submit works after confirmation and reports the visit as confirmed", async () => {
    await assignCleaner();
    await confirmVisit();
    // MA-03: the stored checklist is empty, so the submit seeds the
    // standard scope (Kitchen, Bathrooms, Bedrooms, Living room) and
    // every seeded room needs an explicit result and one after photo.
    for (const room of ["Kitchen", "Bathrooms", "Bedrooms", "Living room"]) {
      for (const kind of ["after"]) {
        photos.push({
          id: `${room}-${kind}`, visit_id: VISIT_ID, room, kind,
          storage_path: `visits/${VISIT_ID}/${room}/${kind}.jpg`,
          created_at: "2026-11-14T10:00:00.000Z",
        });
      }
    }
    const r = await clean("POST",
      { ct: "legacy-cleaner-token-1234567890", action: "submit", checklist: { rooms: ["Kitchen", "Bathrooms", "Bedrooms", "Living room"].map((name) => ({ name, result: "complete", items: [] })) } },
    );
    expect(r.body["ok"]).toBe(true);
    // The finish now publishes straight to the client (no owner review).
    expect(r.body["published"]).toBe(true);
    expect(rows[0]["report_status"]).toBe("sent");
    expect(rows[0]["status"]).toBe("report_sent");
    const view = await clean("GET", null, { ct: "legacy-cleaner-token-1234567890", pv: "1" });
    expect(view.body["confirmed"]).toBe(true);
    expect(view.body["report_status"]).toBe("sent");
  });

  it("cleaner view reports unconfirmed visits as unconfirmed", async () => {
    await assignCleaner();
    const view = await clean("GET", null, { ct: "legacy-cleaner-token-1234567890", pv: "1" });
    expect(view.body["confirmed"]).toBe(false);
  });

  it("first publish requires confirmation; empty photos still fail after it", async () => {
    await assignCleaner();
    rows[0]["report_status"] = "submitted";
    rows[0]["status"] = "report_submitted";
    const blocked = await call({ action: "send_report", booking_id: BID });
    expect(blocked.code).toBe(409);
    expect(blocked.body["error"]).toBe("needs_confirmation");
    await call({
      action: "confirm", booking_id: BID,
      confirmed_date: TODAY_NY, confirmed_window: "midday", repair: true,
    });
    const noPhotos = await call({ action: "send_report", booking_id: BID });
    expect(noPhotos.code).toBe(409);
    expect(noPhotos.body["error"]).toBe("report_has_no_photos");
  });
});
