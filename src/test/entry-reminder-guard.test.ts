// @vitest-environment node
// All confirmed visits get a reminder. Only unsettled entry needs a prompt.
import { reminderDue } from "../../api/_visit_notices";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import autoChargeHandler from "../../api/auto-charge";

type Row = Record<string, unknown>;
type Ev = { event: string; detail: Record<string, unknown> | null; created_at: string };
type Acc = Record<string, unknown>;

let visitRows: Row[];
let events: Ev[];
let accessRows: Acc[];
let resendCalls: { to: string[]; subject: string; text: string }[];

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

const ev = (event: string, created_at: string, detail: Record<string, unknown> = {}): Ev => ({ event, detail, created_at });
const confirmed = () => ev("visit_confirmed", "2026-10-27T10:00:00.000Z");

function makeVisit(over: Row = {}): Row {
  return {
    id: "visit-1", booking_id: "bid-rem", client_email: "client@example.com",
    cleaner_name: "Taylor Allen", visit_date: "2026-10-29", window: "midday",
    status: "confirmed", report_sent_at: null, entry_reminder_sent: null,
    updated_at: "2026-10-27T10:00:00.000Z", entry_method: null, entry_detail: null, entry_notes: null,
    ...over,
  };
}

beforeEach(() => {
  // The fixture clock: 2026-10-28 15:00 UTC = 11:00 Atlanta, so the
  // fixture visit (2026-10-29) is "tomorrow". Re-installed here
  // because afterEach restores all mocks.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-10-28T15:00:00Z"));
  vi.stubEnv("CRON_SECRET", "cron-secret");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  visitRows = [makeVisit()];
  events = [confirmed()];
  accessRows = [];
  resendCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const okRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (u.hostname === "api.resend.com") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string[]; subject?: string; text: string };
      resendCalls.push({ to: body.to ?? [], subject: body.subject ?? "", text: body.text ?? "" });
      return okRes({ id: "email-1" });
    }
    if (u.hostname === "api.stripe.com") {
      if (u.pathname.endsWith("/customers/search")) return okRes({ data: [] });
      if (u.pathname.endsWith("/customers")) return okRes({ data: [] });
      return okRes({ data: [] });
    }
    if (u.hostname === "test.supabase.co") {
      if (u.pathname.includes("/rest/v1/gh_visits")) {
        if (method === "PATCH") {
          // A CAS claim: PostgREST semantics — `neq.true` never
          // matches NULL, while the `or=(is.null,eq.false)` claim
          // matches null or false. Any other PATCH applies its body
          // (claim release on a failed send, flag reset on a date
          // move).
          const qId = u.searchParams.get("id");
          const row = visitRows.find((r) => qId === `eq.${r["id"]}`);
          const body = JSON.parse(String(init?.body ?? "{}")) as Row;
          const orClause = u.searchParams.get("or");
          const neqTrue = u.searchParams.get("entry_reminder_sent") === "neq.true";
          if (orClause || neqTrue) {
            const claimable = orClause
              ? row && (row["entry_reminder_sent"] === null || row["entry_reminder_sent"] === false)
              : row && row["entry_reminder_sent"] === false;
            if (claimable) {
              row["entry_reminder_sent"] = true;
              return okRes([row]);
            }
            return okRes([]);
          }
          if (row) Object.assign(row, body);
          return okRes(row ? [row] : []);
        }
        // The reminder pass queries by visit_date; every other
        // gh_visits read in this handler returns nothing here.
        if (u.searchParams.get("visit_date")) return okRes([...visitRows]);
        return okRes([]);
      }
      if (u.pathname.includes("/rest/v1/gh_visit_access")) {
        if (method === "DELETE") return okRes([]);
        const qVid = u.searchParams.get("visit_id");
        let out = [...accessRows];
        if (qVid && qVid.startsWith("eq.")) out = out.filter((r) => r["visit_id"] === decodeURIComponent(qVid.slice(3)));
        return okRes(out);
      }
      if (u.pathname.includes("/rest/v1/gh_events")) {
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { event?: string; detail?: Record<string, unknown> | null };
          events.push({ event: body.event ?? "", detail: body.detail ?? {}, created_at: new Date().toISOString() });
          return okRes([{ id: events.length }]);
        }
        const qVid = u.searchParams.get("visit_id");
        const qEv = u.searchParams.get("event");
        let out = [...events];
        if (qVid && qVid.startsWith("eq.")) out = out.filter(() => true); // single-visit fixture
        if (qEv && qEv.startsWith("eq.")) out = out.filter((e) => e.event === decodeURIComponent(qEv.slice(3)));
        if (qEv && qEv.startsWith("in.(")) {
          const names = qEv.slice(4, -1).split(",");
          out = out.filter((e) => names.includes(e.event));
        }
        return okRes(out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1)));
      }
      return okRes([]);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const call = async () => {
  const r = res();
  await (autoChargeHandler as unknown as (req: unknown, res: unknown) => Promise<void>)(
    { method: "GET", headers: { authorization: "Bearer cron-secret" } }, r as never,
  );
  return r;
};

describe("entry reminder guard", () => {
  it("reminds once when entry is unsettled", async () => {
    const r = await call();
    expect(r.code).toBe(200);
    expect(r.body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
    expect(resendCalls[0].subject).toContain("Entry details for your cleaning");
  });

  it("reminds meeting choices without asking for entry details", async () => {
    for (const m of ["home", "other_person"]) {
      visitRows = [makeVisit({ entry_method: m })];
      events = [confirmed()];
      resendCalls = [];
      const r = await call();
      expect(r.body["entry_reminded"]).toBe(1);
      expect(resendCalls).toHaveLength(1);
      expect(resendCalls[0].text).not.toContain("Arrange entry");
    }
  });

  it("skips arrange_before with saved details, reminds without them", async () => {
    visitRows = [makeVisit({ entry_method: "arrange_before" })];
    accessRows = [{ visit_id: "visit-1", entry_method: "arrange", entry_secret: "enc-blob" }];
    expect((await call()).body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
    expect(resendCalls[0].subject).toContain("Your upcoming cleaning");
    expect(resendCalls[0].text).not.toMatch(/Side gate|1234|enc-blob|Arrange entry/);
    events = [confirmed()];

    visitRows[0].entry_reminder_sent = false;
    accessRows = [];
    resendCalls = [];
    expect((await call()).body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
  });

  it("reminds for decide_later", async () => {
    visitRows = [makeVisit({ entry_method: "decide_later" })];
    const r = await call();
    expect(r.body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
  });

  it("never duplicates: flag + journal event both stop a second run", async () => {
    visitRows = [makeVisit({ entry_reminder_sent: true })];
    events = [confirmed(), ev("entry_reminder_sent", "2026-10-28T09:00:00.000Z")];
    const r = await call();
    expect(r.body["entry_reminded"]).toBe(0);
    expect(resendCalls).toHaveLength(0);
  });

  // Item 9: "arrange" alone is NOT settled — a code must be saved.
  it("reminds when the client chose arrange but saved no code", async () => {
    visitRows = [makeVisit({ entry_method: "arrange_before", entry_detail: "door_code" })];
    accessRows = [{ visit_id: "visit-1", entry_method: "arrange" }];
    const r = await call();
    expect(r.body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
  });

  it("settles 'other' with an instruction, reminds without one", async () => {
    visitRows = [makeVisit({ entry_method: "arrange_before", entry_detail: "other", entry_notes: "Side gate, code 1234" })];
    expect((await call()).body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
    expect(resendCalls[0].subject).toContain("Your upcoming cleaning");
    expect(resendCalls[0].text).not.toMatch(/Side gate|1234|enc-blob|Arrange entry/);
    events = [confirmed()];

    visitRows = [makeVisit({ entry_method: "arrange_before", entry_detail: "other" })];
    visitRows[0].entry_reminder_sent = false;
    accessRows = [];
    resendCalls = [];
    expect((await call()).body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
  });

  // Item 9: the reminder is bound to the visit AND its date.
  it("reminds again after the visit moves to a new date", async () => {
    vi.setSystemTime(new Date("2026-10-29T15:00:00Z"));
    visitRows = [makeVisit({ visit_date: "2026-10-30", entry_reminder_sent: true })];
    events = [confirmed(), ev("entry_reminder_sent", "2026-10-28T09:00:00.000Z", { visit_date: "2026-10-29" })];
    const r = await call();
    expect(r.body["entry_reminded"]).toBe(1);
    expect(resendCalls).toHaveLength(1);
  });

  // Item 9: the day-of run is the safety net — a visit confirmed
  // after the last day-before run still gets its one reminder on
  // the morning of the visit; the dedup (not a date check) is what
  // stops a second one.
  it("reminds a same-day visit when no reminder went out yet", async () => {
    vi.setSystemTime(new Date("2026-10-28T10:00:00Z"));
    visitRows = [makeVisit({ visit_date: "2026-10-28" })];
    events = [confirmed()];
    expect((await call()).body["entry_reminded"]).toBe(1);

    visitRows = [makeVisit({ visit_date: "2026-10-28", entry_reminder_sent: true })];
    events = [confirmed(), ev("entry_reminder_sent", "2026-10-27T14:00:00.000Z", { visit_date: "2026-10-28" })];
    resendCalls = [];
    expect((await call()).body["entry_reminded"]).toBe(0);
    expect(resendCalls).toHaveLength(0);
  });
});

it("matches the actual Atlanta start (including both DST transitions) and never reminds after arrival", () => {
  for (const [day, start] of [["2027-03-14", "11:00"], ["2027-11-07", "12:00"]]) {
    const at = Date.parse(day + "T" + start + ":00Z");
    expect(reminderDue(day, "morning", at - 86400001)).toBe(false);
    expect(reminderDue(day, "morning", at - 86400000)).toBe(true);
    expect(reminderDue(day, "morning", at)).toBe(false);
    expect(reminderDue(day, "flexible", at - 100)).toBe(false);
  }
});

it("uses email alone, waits after a short-notice confirmation, then sends once across competing runs", async () => {
  visitRows = [makeVisit({ visit_date: "2026-10-28", window: "afternoon", email_only: true, entry_method: "home" })];
  events = [ev("visit_confirmed", "2026-10-28T14:58:00Z")];
  await call();
  expect(resendCalls).toHaveLength(0);
  vi.setSystemTime(new Date("2026-10-28T16:00:00Z"));
  await Promise.all([call(), call()]);
  expect(resendCalls).toHaveLength(1);
  expect(resendCalls[0].text).toContain("by replying to Gatehouse");
  expect(resendCalls[0].text).not.toMatch(/calls|tomorrow|24 hours/i);
});

it.each([{ status: "cancelled" }, { started_at: "2026-10-28" }, { report_sent_at: "2026-10-28" },
  { visit_date: "2026-10-28", window: "morning" }])("does not send stale reminders for %j", async change => {
  visitRows = [makeVisit(change)];
  await call();
  expect(resendCalls).toHaveLength(0);
});
