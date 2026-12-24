// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptEntrySecret } from "../../api/_visit_access";
import { BID, installEnv, scopeChecklist, VISIT_ID } from "./m-cleaner-harness";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("cleaner uses the current confirmation", () => {
  it("locks work when the owner declined a previously confirmed date", async () => {
    const env = installEnv({ events: [
      { visit_id: VISIT_ID, event: "visit_confirmed", detail: { date: "2026-11-10" }, created_at: "2026-11-01T10:00:00Z" },
      { visit_id: VISIT_ID, event: "date_proposed", detail: { alt_dates: "2026-11-12" }, created_at: "2026-11-02T10:00:00Z" },
    ] });
    expect((await env.get()).body.confirmed).toBe(false);
    const saved = await env.call({ action: "checklist", checklist: scopeChecklist() });
    expect(saved.code).toBe(409);
    expect(saved.body.error).toBe("visit_not_confirmed");
  });

  it("keeps a mere client date request from cancelling the confirmed arrangement", async () => {
    const env = installEnv({ events: [
      { visit_id: VISIT_ID, event: "visit_confirmed", detail: { date: "2026-11-10" }, created_at: "2026-11-01T10:00:00Z" },
      { visit_id: VISIT_ID, event: "date_proposed", detail: { date: "2026-11-12" }, created_at: "2026-11-02T10:00:00Z" },
    ] });
    expect((await env.get()).body.confirmed).toBe(true);
    expect((await env.call({ action: "checklist", checklist: scopeChecklist() })).code).toBe(200);
  });

  it("a new client proposal does not revive an earlier declined confirmation", async () => {
    const env = installEnv({ events: [
      { visit_id: VISIT_ID, event: "visit_confirmed", detail: { date: "2026-11-10" }, created_at: "2026-11-01T10:00:00Z" },
      { visit_id: VISIT_ID, event: "date_proposed", detail: { alt_dates: "2026-11-12" }, created_at: "2026-11-02T10:00:00Z" },
      { visit_id: VISIT_ID, event: "date_proposed", detail: { date: "2026-11-13" }, created_at: "2026-11-03T10:00:00Z" },
    ] });
    expect((await env.get()).body.confirmed).toBe(false);
    expect((await env.call({ action: "checklist", checklist: scopeChecklist() })).body.error).toBe("visit_not_confirmed");
  });

  it("reports a database outage instead of telling the cleaner the job is unconfirmed", async () => {
    const env = installEnv();
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).includes("event=eq.visit_confirmed")) return { ok: false, status: 503, json: async () => ({}) };
      return fetch(url, init);
    });
    const result = await env.call({ action: "checklist", checklist: scopeChecklist() });
    expect(result.code).toBe(502);
    expect(result.body.error).toBe("db_unavailable");
    const view = await env.get();
    expect(view.code).toBe(502);
    expect(view.body.error).toBe("db_unavailable");
    expect(view.body.confirmed).toBeUndefined();
  });
});

describe("day-of home entry on an authenticated lead link", () => {
  const secret = "fixture-guest-9012";
  function arrange(overrides = {}) {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-10T15:00:00Z"));
    vi.stubEnv("VISIT_ACCESS_KEY", "fixture-door-key");
    const env = installEnv({ row: {
      cleaner_id: "cleaner-a", entry_method: "arrange_before", entry_detail: "door_code",
      entry_epoch: "a", entry_phone_epoch: "a", job_response: { access: "confirmed", answer: "accepted" },
      report_status: "none", checklist: { ...scopeChecklist(false), free_cancellation: true }, ...overrides,
    } });
    const entry = {
      id: "row-a", visit_id: VISIT_ID, booking_id: BID, entry_method: "arrange",
      assigned_cleaner_id: "cleaner-a", entry_secret: encryptEntrySecret(secret),
      expires_at: "2026-11-11T13:00:00Z", updated_at: "2026-11-10T12:00:00Z",
    };
    const provider = globalThis.fetch;
    let reads = 0;
    const hook = { duringRead: (_n: number) => {} };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/gh_visit_access?")) {
        hook.duringRead(++reads);
        return Response.json([entry]);
      }
      return provider(url, init);
    }));
    return { env, entry, hook };
  }
  it.each(["expired", "unreadable", "other cleaner", "other visit", "stale call"])("rejects %s access for disclosure and Start", async reason => {
    const { env, entry } = arrange();
    if (reason === "expired") entry.expires_at = "2026-11-10T15:00:00Z";
    if (reason === "unreadable") vi.stubEnv("VISIT_ACCESS_KEY", "different-key");
    if (reason === "other cleaner") entry.assigned_cleaner_id = "cleaner-b";
    if (reason === "other visit") entry.visit_id = "another-visit";
    if (reason === "stale call") env.rows[0].entry_phone_epoch = "old";
    const { body } = await env.get();
    expect(body).toMatchObject({ entry_authorized: false, dispatch: { access: null } });
    expect(JSON.stringify(body).includes(secret)).toBe(false);
    expect((await env.call({ action: "start_cleaning" })).code).toBe(409);
    expect(env.events.some(e => e.event === "cleaning_started")).toBe(false);
  });

  it.each(["revoked link", "changed code", "cancelled visit"])("does not release a code when a GET overlaps a %s", async situation => {
    const { env, entry, hook } = arrange();
    hook.duringRead = n => {
      if (n !== 2) return;
      if (situation === "revoked link") env.rows[0].cleaner_token_hash = null;
      if (situation === "changed code") entry.entry_secret = encryptEntrySecret("fixture-replacement");
      if (situation === "cancelled visit") env.rows[0].status = "cancelled";
    };
    const { body } = await env.get();
    expect(body.ok).toBe(false);
    expect(JSON.stringify(body).includes(secret)).toBe(false);
    expect(JSON.stringify(body).includes("fixture-replacement")).toBe(false);
  });

  it("requires a new phone confirmation for a fresh re-clean code and records it only once", async () => {
    const { env } = arrange({
      visit_date: "2026-11-08", reclean_status: "scheduled", reclean_date: "2026-11-10",
      reclean_cleaner_id: "cleaner-a", report_status: "returned", report_sent_at: "2026-11-08T14:00:00Z",
      checklist: { ...scopeChecklist(false), started_at: "2026-11-08T11:00:00Z" },
    });
    const pending = (await env.get()).body;
    expect(JSON.stringify(pending).includes(secret)).toBe(false);
    expect(pending.reclean_entry_revision).toEqual(expect.any(String));
    const action = "confirm_reclean_entry";
    expect((await env.call({ action, version: "old" })).code).toBe(409);
    const confirm = () => env.call({ action, version: pending.reclean_entry_revision });
    expect((await confirm()).body.ok).toBe(true);
    expect((await confirm()).body.ok).toBe(true);
    expect(env.events.filter(e => e.event === "reclean_access_confirmed")).toHaveLength(1);
    const current = (await env.get()).body;
    expect(current.entry_authorized).toBe(true);
    expect(JSON.stringify(current).includes(secret)).toBe(true);
    expect(JSON.stringify(env.events).includes(secret)).toBe(false);
  });
});
