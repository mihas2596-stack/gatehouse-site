// @vitest-environment node
// M7: a report photo whose signed URL cannot be minted must NOT be
// silently dropped — it stays in photo_items as unavailable (url null)
// with photos_partial=true, so the client sees 7/8 WITH the
// explanation instead of 7/8 with no word at all.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import reportHandler from "../../api/report";
import ownerHandler from "../../api/owner";
import { signBooking } from "../../api/create-checkout-session";

const BID = "bid-m7-1";
const EMAIL = "client@example.com";
const ROW_ID = "11111111-1111-4111-8111-111111111111";

type Row = Record<string, unknown>;

let photos: Row[];
let failSignFor: string | null;
let reportSentAt: string;
let publicationTimes: string[];
let signing: Array<{ path: string; ttl: number }>;
let failHistory: boolean;
let deletedWorkPhoto: boolean;

function res() {
  return {
    code: 0, body: {} as Record<string, unknown>,
    status(code: number) { this.code = code; return this; },
    json(body: Record<string, unknown>) { this.body = body; },
    setHeader: vi.fn(), end: vi.fn(),
  };
}

const customer = {
  id: "cus_m7_1", email: EMAIL, name: "Casey Client",
  metadata: {
    gh_booking_id: BID, gh_state: "card_ready", gh_payment_method: "pm_m7_1",
    gh_first_price_cents: "18900",
  },
};

const visitRow = (): Row => ({
  id: ROW_ID, booking_id: BID, status: "report_sent", amount_cents: 18900,
  report_sent_at: reportSentAt,
  report_status: "sent", report_bounced: false, issue_open: false, issue_ever: false,
  visit_date: "2026-11-10", window: "midday", cleaner_name: "Ana Torres",
  client_email: EMAIL, client_name: "Casey Client",
});

const photoRows = (): Row[] => [
  { id: "ph0", visit_id: ROW_ID, room: "Kitchen", kind: "before", storage_path: "r/kitchen-before.jpg", note: null },
  { id: "ph1", visit_id: ROW_ID, room: "Kitchen", kind: "after", storage_path: "r/kitchen-after.jpg", note: null },
  { id: "ph2", visit_id: ROW_ID, room: "Bathrooms", kind: "after", storage_path: "r/bath-after.jpg", note: null },
];

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("ADMIN_TOKEN", "adm-secret");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("BOOKING_LINK_SECRET", "link-secret");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sb_test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  reportSentAt = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
  publicationTimes = [];
  signing = [];
  failHistory = false;
  deletedWorkPhoto = false;
  photos = photoRows();
  failSignFor = "r/bath-after.jpg";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    const u = new URL(String(url));
    const okRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (u.hostname === "api.stripe.com") {
      if (u.pathname.endsWith("/customers/search")) return okRes({ data: [customer] });
      const custM = u.pathname.match(/^\/v1\/customers\/(cus_[A-Za-z0-9_]+)$/);
      if (custM) return okRes({ ...customer });
      return okRes({ data: [] });
    }
    if (u.hostname.includes("supabase")) {
      // Storage signing: one object fails (expired / deleted / 500).
      if (u.pathname.includes("/object/sign/")) {
        signing.push({ path: u.pathname, ttl: JSON.parse(String(init?.body ?? "{}")).expiresIn });
        if (failSignFor && u.pathname.includes(failSignFor)) {
          return { ok: false, status: 500, json: async () => ({}), text: async () => "{}" };
        }
        return okRes({ signedURL: `/signed${u.pathname.split("/object/sign/")[1]}` });
      }
      const table = u.pathname.split("/").pop() ?? "";
      if ((init?.method ?? "GET").toUpperCase() === "GET") {
        if (table === "gh_visits") return okRes([visitRow()]);
        if (table === "gh_events") {
          if (u.searchParams.get("event") === "eq.photos_retention_deleted") return okRes(deletedWorkPhoto ? [{ id: "deleted", event: "photos_retention_deleted", detail: { kind: "after" } }] : []);
          if (failHistory && u.searchParams.get("event") === "in.(report_sent,reminders_rearmed)") return { ok: false, status: 500, json: async () => ({}) };
          return okRes(publicationTimes.map((at) => ({ visit_id: ROW_ID, event: "report_sent", created_at: at, detail: { report_sent_at: at } })));
        }
        if (table === "gh_photos") return okRes(photos);
        return okRes([]);
      }
      return okRes([]);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }));
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const getReport = async () => {
  const bt = signBooking("link-secret", { bid: BID, email: EMAIL, name: "Casey Client" }).token;
  const r = res();
  await (reportHandler as unknown as (req: unknown, res: unknown) => Promise<void>)(
    { method: "GET", headers: {}, query: { bt } }, r as never,
  );
  return r;
};

describe("M7 report photo signing failure", () => {
  it("keeps the failed photo as unavailable instead of dropping it, and flags partial load", async () => {
    const r = await getReport();
    expect(r.code).toBe(200);
    expect(r.body["state"]).toBe("awaiting");
    const items = r.body["photo_items"] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(3);
    // The two signed photos are intact.
    expect(items[0]["url"]).toContain("kitchen-before");
    expect(items[1]["url"]).toContain("kitchen-after");
    // The failed one is present, marked, with no URL — not dropped.
    expect(items[2]["room"]).toBe("Bathrooms");
    expect(items[2]["kind"]).toBe("after");
    expect(items[2]["url"]).toBeNull();
    expect(items[2]["unavailable"]).toBe(true);
    // The legacy photos[] list only carries viewable URLs.
    expect(r.body["photos"]).toHaveLength(2);
    // Partial-load flag + count for the honest client note.
    expect(r.body["photos_partial"]).toBe(true);
    expect(r.body["photos_unavailable"]).toBe(1);
  });

  it("healthy signing: no partial flag, all photos viewable", async () => {
    failSignFor = null;
    const r = await getReport();
    expect(r.code).toBe(200);
    const items = r.body["photo_items"] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(3);
    expect(items.every((p) => typeof p["url"] === "string" && !p["unavailable"])).toBe(true);
    expect(r.body["photos"]).toHaveLength(3);
    expect(r.body["photos_partial"]).toBe(false);
    expect(r.body["photos_unavailable"]).toBe(0);
  });
});


describe("photo retention at the read boundary", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

  it("does not revive old report photos when the report is resent", async () => {
    publicationTimes = [daysAgo(91), reportSentAt];
    photos = [{ ...photoRows()[1], created_at: daysAgo(92) }];
    const r = await getReport();
    expect(r.body.state).toBe("awaiting");
    expect(r.body.photos_expired).toBe(true);
    expect(r.body.photo_items).toEqual([]);
    expect(signing).toEqual([]);
    expect(r.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  });

  it("keeps a recent re-clean photo while omitting the expired original", async () => {
    publicationTimes = [daysAgo(91), reportSentAt];
    photos = [
      { ...photoRows()[0], created_at: daysAgo(92) },
      { ...photoRows()[1], created_at: daysAgo(1) },
    ];
    const r = await getReport();
    expect(r.body.photos_expired).toBe(true);
    expect(r.body.photo_items).toHaveLength(1);
    expect(signing.every((call) => call.path.includes("kitchen-after"))).toBe(true);
  });

  it("caps full and thumbnail URLs to the remaining seconds", async () => {
    reportSentAt = new Date(Date.now() - 90 * 86400000 + 45000).toISOString();
    photos = [{ ...photoRows()[1], created_at: daysAgo(91) }];
    const r = await getReport();
    expect(r.body.photo_items).toHaveLength(1);
    expect(signing).toHaveLength(2);
    expect(signing.every((call) => call.ttl > 0 && call.ttl <= 45)).toBe(true);
  });

  it("still explains expiry after the scheduled cleanup removed the rows", async () => {
    publicationTimes = [daysAgo(91)];
    deletedWorkPhoto = true;
    photos = [];
    const r = await getReport();
    expect(r.body.photos_expired).toBe(true);
    expect(r.body.state).toBe("awaiting");
  });

  it("does not claim expiry for an old report that never included photos", async () => {
    publicationTimes = [daysAgo(91)];
    photos = [];
    const r = await getReport();
    expect(r.body.photos_expired).toBe(false);
  });

  it("a failed publication history hides photos and reports a retryable load failure", async () => {
    failHistory = true;
    const r = await getReport();
    expect(r.body.photos_degraded).toBe(true);
    expect(r.body.photos_expired).toBe(false);
    expect(r.body.photos).toEqual([]);
    expect(signing).toEqual([]);
  });

  it("owner can open a late complaint photo for 90 days from its own upload", async () => {
    reportSentAt = daysAgo(100);
    publicationTimes = [reportSentAt];
    photos = [
      { ...photoRows()[1], created_at: daysAgo(101) },
      { ...photoRows()[2], kind: "client", storage_path: "r/late-complaint.jpg", created_at: daysAgo(1) },
    ];
    const r = res();
    await ownerHandler({ method: "GET", headers: { authorization: "Bearer adm-secret" }, query: { view: "detail", visit_id: ROW_ID } } as never, r as never);
    expect(r.code).toBe(200);
    expect(r.body.photos).toHaveLength(1);
    expect((r.body.photos as Row[])[0].url).toContain("late-complaint");
    expect(signing.every((call) => call.path.includes("late-complaint") && call.ttl <= 3600)).toBe(true);
  });
});
