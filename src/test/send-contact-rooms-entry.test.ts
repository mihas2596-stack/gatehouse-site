// @vitest-environment node
// send-contact: rooms are generated from THIS booking (bedrooms,
// bathrooms, half baths, extra zones) and the quote-time entry choice is
// stored on the visit row — never as a secret.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import handler from "../../api/send-contact-email";
import { bookedWork } from "../../api/card-status";
import { QUOTE_SMS_TEXT, QUO_QUOTE_SMS, QUO_QUOTE_SMS_TEXT } from "../lib/smsDisclosure";

vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-30T00:00:00Z"));

type Row = Record<string, unknown>;
let inserts: Row[];
let resendCalls: unknown[];
let contactEvents: Row[];

function res() {
  return {
    code: 0,
    body: {} as Record<string, unknown>,
    status(code: number) { this.code = code; return this; },
    json(body: Record<string, unknown>) { this.body = body; },
    setHeader: vi.fn(),
    end: vi.fn(),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  request_id: "123e4567-e89b-42d3-a456-426614174000",
  name: "Test Person",
  email: "test@example.com",
  phone: "7705550100",
  service: "Standard cleaning",
  date: "2027-01-15",
  time: "midday",
  message: "3 bed · 2 full bath · 1 half bath",
  extra_zones: "Home office",
  bedrooms: "3",
  bathrooms: "2.5",
  full_baths: "2",
  half_baths: "1",
  zip: "30024",
  address: "123 Test St, Sugar Hill, GA 30024",
  price: "189",
  frequency: "every2weeks",
  service_key: "standard",
  cleaned_recently: true,
  addons: { insideOven: false, insideFridge: false, insideCabinets: false, interiorWindows: 0, pets: false },
  source: "quote",
  terms_consent: true,
  photo_consent: true,
  sms_consent: false,
  entry_method: "arrange_before",
  entry_detail: "lockbox",
  entry_notes: "Park in driveway",
  ...over,
});

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  inserts = [];
  contactEvents = [];
  resendCalls = [];
  let contactClaim: Row | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const okRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (u.hostname === "api.resend.com") {
      resendCalls.push(JSON.parse(String(init?.body ?? "{}")));
      return okRes({ id: "email-1" });
    }
    if (u.hostname === "test.supabase.co") {
      if (u.pathname.includes("/rest/v1/gh_visits")) {
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Row;
          inserts.push(body);
          return okRes([{ id: "visit-1" }]);
        }
        return okRes([]);
      }
      if (u.pathname.endsWith("/gh_webhook_events") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as Row;
        if (body.source !== "quote_contact" || body.event_id !== "visit-1" || contactClaim) {
          return { ...okRes([]), ok: false, status: 409 };
        }
        contactClaim = body;
        return okRes([body]);
      }
      if (u.pathname.endsWith("/gh_events") && method === "GET"
          && u.searchParams.get("event") === "eq.client_contact") return okRes([...contactEvents]);
      if (u.pathname.includes("/rest/v1/gh_events") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Row;
        if (body.event === "client_contact") contactEvents.push(body);
        return okRes([{ id: 1 }]);
      }
      return okRes([]);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const call = async (body: Record<string, unknown>, ip = "192.0.2.1") => {
  const r = res();
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(
    { method: "POST", headers: { origin: "https://www.gatehousehomecleaning.com", "x-forwarded-for": ip }, body }, r as never,
  );
  return r;
};

const roomNames = () =>
  ((inserts[0]?.["checklist"] as { rooms?: { name: string }[] } | undefined)?.rooms ?? []).map((rm) => rm.name);

describe("booking lead time", () => {
  beforeEach(() => {
    // Friday, 11:59 p.m. in Atlanta. UTC has already reached Saturday.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T04:59:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("stores a Saturday request submitted on Friday night as pending", async () => {
    const r = await call(base({ date: "2026-12-05" }));
    expect(r.code).toBe(200);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ visit_date: "2026-12-05", status: "requested" });
  });

  it.each(["2026-12-04", "2026-12-03"])("rejects today or earlier (%s) before storage or delivery", async (date) => {
    const r = await call(base({ date }));
    expect(r.code).toBe(400);
    expect(r.body.errors).toHaveProperty("date");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("send-contact rooms and entry", () => {
  it("summarizes the booked rooms and extras for the card step without private free text", () => {
    const summary = bookedWork({ rooms: [
      { name: "Kitchen", items: [{ label: "Inside oven cleaned" }, { label: "Private instructions" }] },
      { name: "Living room" }, { name: "Bedroom 1" }, { name: "Bedroom 2" },
      { name: "Bathroom" }, { name: "Half bathroom" }, { name: "Finished basement" },
      { name: "Private custom room" }, { name: "Additional agreed work", items: [
        { label: "Interior windows cleaned — 3 windows" }, { label: "Blinds and window sills cleaned" },
      ] },
    ] });
    expect(summary).toBe("2 bedrooms · 1 full bathroom · 1 half bathroom · Kitchen · Living room · Finished basement · Inside oven · 3 interior windows · Blinds and sills");
  });

  it("customer email shows readable request details and the complete payment rule", async () => {
    const r = await call(base());
    expect(r.code).toBe(200);
    const email = (resendCalls as Row[]).find((m) => JSON.stringify(m.to).includes("test@example.com"))!;
    expect(email).toBeDefined();
    expect(email.from).toBe("Gatehouse Home Cleaning <info@gatehousehomecleaning.com>");
    expect(email.reply_to).toBe("hello@gatehousehomecleaning.com");
    expect(String(email.html).match(/<a /g)).toHaveLength(1);
    expect(String(email.html)).toContain(">Save a card</a>");
    expect(String(email.html).indexOf(">Save a card</a>")).toBeLessThan(String(email.html).indexOf("Requested date"));
    expect(String(email.text)).toContain("Your visit is not confirmed yet. $0 due today.");
    expect(email.text).toContain("Friday, January 15, 2027");
    expect(email.text).toContain("11 AM–2 PM ET");
    expect(email.text).toContain("Frequency: Every other week");
    expect(email.html).toContain("<br>Arrival preference:");
    expect(email.html).toContain("next scheduled billing time");
    expect(email.html).toContain("closing the issue does not restart it");
    for (const body of [email.text, email.html]) {
      expect(body).toContain("24 hours after we send your photo report");
      expect(body).toContain("send your message. Wait for confirmation");
    }
    expect(email.html).toContain("Your visit");
    expect(String(email.html).match(/<table /g)).toHaveLength(1);
  });

  it("generates one room per bedroom/bathroom plus extra zones, and stores the entry choice", async () => {
    const r = await call(base());
    expect(r.code).toBe(200);
    expect(r.body["ok"]).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(roomNames()).toEqual([
      "Kitchen",
      "Bathroom 1", "Bathroom 2",
      "Bedroom 1", "Bedroom 2", "Bedroom 3",
      "Half bathroom",
      "Living room",
      "Home office",
    ]);
    expect(inserts[0]["entry_method"]).toBe("arrange_before");
    expect(inserts[0]["entry_detail"]).toBe("lockbox");
    expect(inserts[0]["entry_notes"]).toBe("Park in driveway");
    // Extension bug #4: the owner IS notified at creation now — a
    // standard quote no longer waits for the card. Owner notice +
    // customer confirmation.
    expect(resendCalls).toHaveLength(2);
    const ownerEmail = (resendCalls as Row[]).find((m) => JSON.stringify(m.to).includes("nikolajmihasenok@gmail.com"))!;
    expect(ownerEmail).toBeDefined();
    expect(String(ownerEmail.html)).not.toContain("Park in driveway");
    expect(String(ownerEmail.html)).toContain("Open request");
    const customerEmail = (resendCalls as Row[]).find((m) => JSON.stringify(m.to).includes("test@example.com"))!;
    expect(String(customerEmail.text ?? "")).not.toContain("Park in driveway");
  });

  it("splits extra zones instead of minting one-letter rooms, and falls back without counts", async () => {
    const r = await call(base({
      bedrooms: "", bathrooms: "", full_baths: "", half_baths: "",
      extra_zones: "Home office, Garage",
      entry_method: "home", entry_detail: undefined, entry_notes: "",
    }));
    expect(r.code).toBe(200);
    expect(roomNames()).toEqual(["Kitchen", "Bathrooms", "Bedrooms", "Living room", "Home office", "Garage"]);
    expect(bookedWork(inserts[0].checklist as Parameters<typeof bookedWork>[0])).toContain("Bedrooms · Bathrooms · Kitchen · Living room · Garage");
    expect(roomNames().every((n) => n.length > 1)).toBe(true);
    expect(inserts[0]["entry_method"]).toBe("home");
    // A detail without arrange_before is dropped, not stored stale.
    expect(inserts[0]["entry_detail"]).toBe(null);
  });

  it("a single bedroom/bathroom stays singular", async () => {
    const r = await call(base({
      bedrooms: "1", bathrooms: "1", full_baths: "1", half_baths: "0",
      extra_zones: "", entry_method: "decide_later",
    }));
    expect(r.code).toBe(200);
    expect(roomNames()).toEqual(["Kitchen", "Bathroom", "Bedroom", "Living room"]);
    expect(inserts[0]["entry_method"]).toBe("decide_later");
  });
});

describe("LB-04 — bad room counts are refused, big homes are a custom quote", () => {
  it("bedrooms 'abc' is a 400, not a booking with the browser price", async () => {
    const r = await call(base({ bedrooms: "abc" }));
    expect(r.code).toBe(400);
    expect(r.body["errors"]).toBeDefined();
    expect(inserts).toHaveLength(0);
  });

  it("a negative bathroom count is a 400", async () => {
    const r = await call(base({ bathrooms: "-1" }));
    expect(r.code).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  it("still requires a phone number for a priced visit", async () => {
    const r = await call(base({ phone: "" }));
    expect(r.code).toBe(400);
    expect(r.body.errors).toHaveProperty("phone");
    expect(inserts).toHaveLength(0);
  });

  it("7 bedrooms accepts a custom quote without a phone or a price", async () => {
    const r = await call(base({ bedrooms: "7", bathrooms: "4", full_baths: "4", half_baths: "0", phone: "" }));
    expect(r.code).toBe(200);
    expect(r.body["needs_custom_quote"]).toBe(true);
    expect(r.body["server_first"]).toBeUndefined();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]["amount_cents"]).toBeNull();
    const notice = (resendCalls as Row[]).find((mail) => JSON.stringify(mail.to).includes("test@example.com"));
    expect(notice?.subject).toContain("custom cleaning quote");
    expect(notice?.text).toContain("before you choose a card");
    expect(notice?.text).not.toContain("/save-card");
    expect(notice?.html).not.toContain("Save my card");
    for (const body of [notice?.html, notice?.text]) {
      expect(body).toContain("No action needed now");
      expect(body).not.toMatch(/24 hours|Report an issue|billing time|<a |Quoted price|\/visit\?/i);
    }

  });
});

describe("LB-42 — empty full_baths falls back as full + half/2, not as the decimal", () => {
  it("bathrooms '3' with 2 half baths is 2 full baths, not 3", async () => {
    const r = await call(base({
      bedrooms: "3", bathrooms: "3", full_baths: "", half_baths: "2",
    }));
    expect(r.code).toBe(200);
    expect(roomNames()).toEqual([
      "Kitchen",
      "Bathroom 1", "Bathroom 2",
      "Bedroom 1", "Bedroom 2", "Bedroom 3",
      "Half bathroom 1", "Half bathroom 2",
      "Living room",
      "Home office",
    ]);
  });
});

describe("booking contact persistence", () => {
  it("keeps the submitted phone on the same visit without putting it in the client token", async () => {
    const r = await call(base({ phone: "(770) 555-0100" }));
    expect(r.code).toBe(200);
    expect(contactEvents).toEqual([expect.objectContaining({
      visit_id: "visit-1", event: "client_contact", detail: { phone: "7705550100" },
    })]);
  });
});


describe("short request confirmation and exact displayed price", () => {
  afterEach(() => vi.useRealTimers());
  it.each([
    ["Friday for Saturday", "2026-12-04T20:00:00Z", "2026-12-05", "morning"],
    ["weekday morning", "2026-12-07T20:00:00Z", "2026-12-08", "morning"],
    ["ordinary later date", "2026-12-07T20:00:00Z", "2026-12-14", ""],
  ])("%s stays pending and uses one private destination", async (_label, submitted, date, time) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(submitted));
    const r = await call(base({ date, time, entry_method: undefined, entry_detail: undefined, entry_notes: undefined, reviewed_price_cents: 18900 }));
    expect(r.code).toBe(200);
    expect(r.body).toMatchObject({ created: true, server_first: "189" });
    expect(inserts[0]).toMatchObject({ status: "requested", entry_method: null, entry_detail: null, entry_notes: null });
    const email = (resendCalls as Row[]).find((m) => JSON.stringify(m.to).includes("test@example.com"));
    for (const body of [email?.text, email?.html]) {
      expect(body).toContain("We’ll email you if we can confirm your requested date.");
      expect(body).not.toMatch(/6:00 PM ET|within one business day|an update by/);
      expect(body).toMatch(/\/visit\?bt=/);
    }
  });

  it("rejects a new stale-price request before creating a visit or sending mail", async () => {
    const r = await call(base({ reviewed_price_cents: 14900 }));
    expect(r.code).toBe(409);
    expect(r.body.errors).toHaveProperty("price");
    expect(inserts).toHaveLength(0);
    expect(resendCalls).toHaveLength(0);
  });
});


describe("preparation notes stay out of outgoing mail", () => {
  it.each(["quote", "contact"])("omits freeform notes from every %s email", async (source) => {
    const r = await call(base({ source, entry_notes: "PRIVATE_ENTRY_NOTE_123", notes: "PRIVATE_PREPARATION_NOTE_456", entry_instructions: "PRIVATE_CODE_789", message: "Please tell me about your cleaning service." }));
    expect(r.code).toBe(200);
    expect(resendCalls.length).toBeGreaterThan(0);
    for (const mail of resendCalls) {
      const content = JSON.stringify(mail);
      expect(content).not.toMatch(/PRIVATE_ENTRY_NOTE_123|PRIVATE_PREPARATION_NOTE_456|PRIVATE_CODE_789/);
    }
  });
});

describe("optional service texts at booking", () => {
  const withChoice = (over: Row = {}) => base({
    date: "2099-12-01", sms_consent: true, sms_version: "2026-12-10", ...over,
  });
  const submit = (over: Row = {}) => call(withChoice(over), "192.0.2.2");

  it.each([["off", true], ["pilot", true], ["live", true], ["live", false]] as const)(
    "records the decision without enrollment or delivery (%s, %s)", async (mode, granted) => {
      vi.stubEnv("SMS_MODE", mode);
      const result = await submit({ sms_consent: granted });
      expect(result.code).toBe(200);
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).not.toHaveProperty("sms_opt_in_phone");
      expect(contactEvents).toEqual([{
        actor: "client", event: "client_contact", visit_id: "visit-1", booking_id: result.body.booking_id,
        detail: { phone: "7705550100", sms_consent: {
          source: "/quote", mode: "collect_only", granted, version: "2026-12-10", text: QUOTE_SMS_TEXT,
        } },
      }]);
      expect(JSON.stringify([result.body, resendCalls])).not.toContain("sms_consent");
      const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
      expect(urls.join(" ")).not.toMatch(/twilio|api\.quo\.com|gh_sms_/i);
    },
  );

  it.each([true, false])("pins the new disclosure and decision on a live form (%s)", async granted => {
    vi.stubEnv("QUO_SMS_MODE", "live");
    const result = await submit({ sms_version: QUO_QUOTE_SMS.version, sms_consent: granted });
    expect(result.code).toBe(200);
    expect(contactEvents[0].detail).toMatchObject({
      sms_consent: { source: "/quote", mode: "quo", granted, version: QUO_QUOTE_SMS.version, text: QUO_QUOTE_SMS_TEXT },
    });
    expect(inserts[0]).not.toHaveProperty("sms_opt_in_phone");
  });

  it.each([["preview", "sk_test_x", true], ["preview", "sk_live_fixture", false],
    ["production", "sk_test_x", false]] as const)("isolates pilot bookings (%s, %s)", async (env, key, expected) => {
    vi.stubEnv("VERCEL_ENV", env);
    vi.stubEnv("VERCEL_URL", "gatehouse-site-fixture.vercel.app");
    vi.stubEnv("QUO_SMS_MODE", "pilot");
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect((await submit()).code).toBe(200);
    expect(inserts[0].is_test).toBe(expected);
  });

  it("preserves a cached collect-only form even after rollout", async () => {
    vi.stubEnv("QUO_SMS_MODE", "live");
    expect((await submit()).code).toBe(200);
    expect(contactEvents[0].detail).toMatchObject({ sms_consent: { mode: "collect_only", text: QUOTE_SMS_TEXT } });
  });

  it("rejects the live form on a public production pilot", async () => {
    vi.stubEnv("QUO_SMS_MODE", "pilot");
    vi.stubEnv("VERCEL_ENV", "production");
    expect((await submit({ sms_version: QUO_QUOTE_SMS.version })).code).toBe(400);
    expect(contactEvents).toHaveLength(0);
  });

  it.each([
    { sms_version: undefined }, { sms_version: "2026-11-23" }, { phone: "1005550100" },
    { source: "contact" }, { bedrooms: "7" },
  ])("rejects an unsupported opt-in before saving or sending anything (%j)", async (patch) => {
    const result = await submit(patch);
    expect(result.code).toBe(400);
    expect(result.body.errors).toHaveProperty("sms_consent");
    expect([...inserts, ...contactEvents, ...resendCalls]).toHaveLength(0);
  });

  it("does not acknowledge an opt-in without a database", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect((await submit()).code).toBe(503);
    expect(resendCalls).toHaveLength(0);
  });

  it("recovers the visit’s original choice after a failed contact write", async () => {
    const normal = globalThis.fetch;
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/gh_visits") && !init?.method && inserts.length &&
          url.searchParams.has("booking_id")) return Response.json([{ ...inserts[0], id: "visit-1" }]);
      if (url.pathname.endsWith("/gh_events") && url.searchParams.get("event") === "eq.client_contact" && fail) {
        fail = false;
        return new Response(null, { status: 503 });
      }
      return normal(input, init);
    }));
    expect((await submit()).code).toBe(503);
    expect((await submit({ phone: "7705550101" })).code).toBe(409);
    expect((await submit({ sms_consent: false })).code).toBe(200);
    expect(contactEvents).toHaveLength(1);
    expect(contactEvents[0].detail).toMatchObject({ phone: "7705550100", sms_consent: { granted: true } });
  });

  it("keeps only one decision when two copies of a request race", async () => {
    const results = await Promise.all([submit(), submit({ sms_consent: false })]);
    expect(results.some(result => result.code === 200)).toBe(true);
    expect(results.every(result => [200, 503].includes(result.code))).toBe(true);
    expect(contactEvents).toHaveLength(1);
    const original = structuredClone(contactEvents[0]);
    expect((await submit({ sms_consent: false })).code).toBe(200);
    expect(contactEvents).toEqual([original]);
  });
});
