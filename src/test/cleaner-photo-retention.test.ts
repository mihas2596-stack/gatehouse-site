// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEnv, makePhotos, scopeChecklist, VISIT_ID, type Env } from "./m-cleaner-harness";

const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
let env: Env;
beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service");
  vi.stubEnv("CLEANER_LINK_SECRET", "test-cleaner-secret-123");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  env = createEnv({ row: { checklist: scopeChecklist(true) }, photos: makePhotos() });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const signingCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/object/sign/"));

describe("cleaner photo retention", () => {
  it("hides expired work photos even when a report was recently resent", async () => {
    env.rows[0].report_sent_at = daysAgo(1);
    env.events.push({ visit_id: VISIT_ID, event: "report_sent", created_at: daysAgo(91), detail: { report_sent_at: daysAgo(91) } });
    env.photos.forEach((photo) => { photo.created_at = daysAgo(92); });
    const result = await env.get();
    expect(result.code).toBe(200);
    expect(result.body.photos).toEqual([]);
    expect(signingCalls()).toHaveLength(0);
  });

  it("caps draft photo links to remaining retention time", async () => {
    env.photos.forEach((photo) => { photo.created_at = new Date(Date.now() - 90 * 86400000 + 45000).toISOString(); });
    const result = await env.get();
    expect(result.code).toBe(200);
    expect(result.body.photos).toHaveLength(env.photos.length);
    expect(signingCalls().length).toBeGreaterThan(0);
    for (const [, init] of signingCalls()) {
      const ttl = JSON.parse(String(init?.body)).expiresIn;
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(45);
    }
  });

  it("expired draft photos cannot satisfy Finish or be republished", async () => {
    env.photos.forEach((photo) => { photo.created_at = daysAgo(91); });
    const result = await env.call({ action: "submit", checklist: scopeChecklist(true) });
    expect(result.code).toBe(400);
    expect(result.body.error).toBe("rooms_incomplete");
    expect(env.resendCalls).toEqual([]);
    expect(env.rows[0].report_status).toBe("draft");
  });
});
