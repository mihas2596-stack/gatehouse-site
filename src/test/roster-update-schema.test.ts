// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler from "../../api/booking-action";
import { dbUpdate } from "../../api/_db";

const id = "11111111-2222-4333-8444-555555555555";
let roster: Record<string, unknown>;
let writes: Array<{ table: string; body: Record<string, unknown> }>;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "https://roster-fixture.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture");
  vi.stubEnv("ADMIN_TOKEN", "fixture-admin");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  roster = { id, name: "Fixture Cleaner", phone: "7705550101", photo_url: null, active: true, created_at: "2026-12-04T10:00:00Z" };
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin !== "https://roster-fixture.invalid") throw new Error("Unexpected provider call");
    const table = url.pathname.split("/").pop()!;
    if ((init.method ?? "GET") === "GET" && table === "gh_cleaners") return response([roster]);
    if (init.method !== "PATCH") throw new Error("Unexpected provider operation");
    expect(url.searchParams.get("id")).toBe(`eq.${id}`);
    const body = JSON.parse(String(init.body));
    writes.push({ table, body });
    if (table === "gh_cleaners") {
      // Model the real SQL column contract, unlike permissive row-map mocks.
      if (Object.keys(body).some(key => !Object.prototype.hasOwnProperty.call(roster, key))) {
        return response({ code: "PGRST204", message: "Unknown roster column" }, 400);
      }
      Object.assign(roster, body);
    } else expect(table).toBe("gh_visits");
    return new Response(null, { status: 204 });
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function update(patch: Record<string, unknown>) {
  const res = { code: 0, body: {} as Record<string, any>, status(code: number) { this.code = code; return this; }, json(body: Record<string, any>) { this.body = body; }, setHeader() {}, end() {} };
  await handler({ method: "POST", headers: { authorization: "Bearer fixture-admin" }, body: { action: "roster_update", cleaner_id: id, ...patch } }, res);
  return res;
}

describe("roster updates against the SQL column contract", () => {
  it("deactivates a cleaner without requiring name or sending a nonexistent updated_at column", async () => {
    const result = await update({ active: false });
    expect(result.code).toBe(200);
    expect(result.body).toMatchObject({ ok: true, cleaner: { id, active: false } });
    expect(roster.active).toBe(false);
    expect(writes).toEqual([{ table: "gh_cleaners", body: { active: false } }]);
  });
  it("saves roster contact edits with the same schema contract", async () => {
    const result = await update({ cleaner_name: "Updated Cleaner", cleaner_phone: "7705550102" });
    expect(result.code).toBe(200);
    expect(roster).toMatchObject({ name: "Updated Cleaner", phone: "7705550102" });
    expect(writes[0].body).not.toHaveProperty("updated_at");
  });
  it("preserves updated_at for existing visit transitions by default", async () => {
    expect(await dbUpdate("gh_visits", `id=eq.${id}`, { status: "confirmed" })).toBe(true);
    expect(writes[0]).toMatchObject({ table: "gh_visits", body: { status: "confirmed", updated_at: expect.any(String) } });
    expect(Number.isFinite(Date.parse(String(writes[0].body.updated_at)))).toBe(true);
  });
});
