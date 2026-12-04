// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import report from "../../api/report";
import ownerAction from "../../api/booking-action";
import owner from "../../api/owner";
import { signBooking } from "../../api/create-checkout-session";
import { attentionItems, nextActionFor } from "../lib/ownerActions";

const secret = "sk_test_private_fixture";
const db = "https://local-only.example.test";
const visitId = "3935856d-2058-480c-91af-603d8a8ba14e";
const publication = "2026-11-19T15:00:00+00:00";
const email = "reader@example.test";
const booking = "synthetic-visit";
const token = (preview = false) => signBooking(secret, { bid: booking, email, name: "Test", preview }).token;
const post = (action: string, overrides: Record<string, unknown> = {}) => ({
  method: "POST", headers: {}, body: { action, bt: token(), visit_id: visitId, seen_publication_id: publication, ...overrides },
});
const response = () => ({
  code: 0, body: {} as Record<string, unknown>,
  status(code: number) { this.code = code; return this; },
  json(body: Record<string, unknown>) { this.body = body; }, setHeader() {}, end() {},
});
const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

describe("repeat visit permissions and the owner queue", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", secret); vi.stubEnv("ADMIN_TOKEN", "fixture-owner");
    vi.stubEnv("SUPABASE_URL", db); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-db");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("uses the signed booking and email and returns only the request state", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(db + "/rest/v1/rpc/gh_same_cleaner_request");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        p_action: "request_same_cleaner", p_visit_id: visitId, p_booking_id: booking, p_email: email, p_publication: publication,
      });
      return reply("requested");
    });
    vi.stubGlobal("fetch", fetch);
    const out = response();
    await report(post("request_same_cleaner", { booking_id: "other", email: "unrelated@example.test", cleaner_id: "ignored" }), out);
    expect(out.code).toBe(200);
    expect(out.body).toEqual({ ok: true, same_cleaner: "requested" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses preview, bad links, bad references and clients trying to close a request before making a network call", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    for (const params of [{ bt: token(true) }, { bt: "invalid" }, { visit_id: "bad" }, { seen_publication_id: "" }]) {
      const out = response(); await report(post("view_report", params), out);
      expect(out.body.ok).toBe(false);
    }
    const out = response();
    await ownerAction({ method: "POST", headers: { authorization: "Bearer " + token() }, body: { action: "mark_same_cleaner_reviewed", booking_id: booking, visit_id: visitId } }, out);
    expect(out.code).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([["unavailable", 409], ["report_changed", 409], ["report_not_viewed", 409], ["visit_not_found", 404], [null, 503]])(
    "cannot record a request when the database reports %s", async (result, code) => {
      vi.stubGlobal("fetch", vi.fn(async () => reply(result)));
      const out = response();
      await report(post("request_same_cleaner"), out);
      expect(out.code).toBe(code); expect(out.body.ok).toBe(false);
    },
  );

  it("scopes review to this pending request, treats a repeat as already reviewed, and never contacts a payment or email provider", async () => {
    let reviewed = false, writes = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe(db + "/rest/v1/gh_visits");
      expect(u.searchParams.get("id")).toBe("eq." + visitId);
      expect(u.searchParams.get("booking_id")).toBe("eq." + booking);
      expect(u.searchParams.get("same_cleaner_requested_at")).toBe("not.is.null");
      if (init?.method === "PATCH") {
        expect(u.searchParams.get("same_cleaner_reviewed_at")).toBe("is.null");
        const payload = JSON.parse(String(init.body));
        expect(Object.keys(payload).sort()).toEqual(["same_cleaner_reviewed_at", "updated_at"]);
        if (!reviewed) { reviewed = true; writes++; return reply([{ id: visitId }]); }
        return reply([]);
      }
      return reply([{ same_cleaner_reviewed_at: publication }]);
    });
    vi.stubGlobal("fetch", fetch);
    for (let i = 0; i < 2; i++) {
      const out = response();
      await ownerAction({ method: "POST", headers: { authorization: "Bearer fixture-owner" }, body: { action: "mark_same_cleaner_reviewed", booking_id: booking, visit_id: visitId } }, out);
      expect(out.code).toBe(200); expect(out.body.same_cleaner_reviewed).toBe(true);
    }
    expect(writes).toBe(1);
  });

  it("makes a pending request on page two visible on page one without duplicating it or exposing private access fields", async () => {
    const base = Array.from({ length: 101 }, (_, i) => ({
      id: String(i), booking_id: "booking-" + i, status: "paid", same_cleaner_requested_at: i === 5 || i === 100 ? publication : null,
      same_cleaner_reviewed_at: null, cleaner_token_hash: "secret", access_notes: "secret",
    }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const u = new URL(url); expect(u.origin).toBe(db);
      if (init.method === "HEAD") return new Response(null, { headers: { "Content-Range": "0-99/101" } });
      if (u.pathname.endsWith("/gh_visits")) return reply(u.searchParams.has("same_cleaner_requested_at") ? [base[5], base[100]] : base);
      return reply([]);
    }));
    const out = response();
    await owner({ method: "GET", headers: { authorization: "Bearer fixture-owner" }, query: { view: "list" } }, out);
    expect(out.code).toBe(200); expect(out.body.next_offset).toBe(100);
    const rows = out.body.visits as typeof base;
    expect(rows.filter(v => v.id === "5")).toHaveLength(1);
    const old = rows.filter(v => v.id === "100"); expect(old).toHaveLength(1);
    expect(old[0]).not.toHaveProperty("access_notes"); expect(old[0]).not.toHaveProperty("cleaner_token_hash");
    expect(nextActionFor(old[0], false)).toContain("Check cleaner availability");
    expect(attentionItems({ ...old[0], issue_open: true })[0].label).toContain("resolve the issue");
    expect(attentionItems({ ...old[0], same_cleaner_reviewed_at: publication })).toEqual([]);
  });
});
