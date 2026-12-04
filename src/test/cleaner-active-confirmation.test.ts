// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { installEnv, scopeChecklist, VISIT_ID } from "./m-cleaner-harness";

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
