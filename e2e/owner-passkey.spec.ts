import { test, expect } from "@playwright/test";
import ownerAuth from "../api/owner-auth";
import { mintOwnerSessionToken, isOwnerAuth } from "../api/_owner_auth";

const origin = "https://gatehouse-site-owner-fixture.vercel.app";
const secret = "local-owner-fixture";
type EventRow = {
  booking_id: string;
  event: string;
  actor: string;
  visit_id: null;
  created_at: string;
  detail: Record<string, unknown>;
};

// Use the real route, real browser ceremonies and real signature verification.
// Only PostgREST and the business data are replaced. No provider is contacted.
test("verified owner sets up laptop sign-in, signs out and returns with a passkey", async ({
  page,
  context,
  baseURL,
}) => {
  const rows: EventRow[] = [];
  const env = {
    VERCEL_ENV: "preview",
    VERCEL_URL: new URL(origin).host,
    ADMIN_TOKEN: secret,
    SUPABASE_URL: "https://database.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "offline",
  };
  const previous = Object.keys(env).map((key) => process.env[key]);
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, env);
  const session = mintOwnerSessionToken(secret, Math.floor(Date.now() / 1000));
  const actions: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== env.SUPABASE_URL || url.pathname !== "/rest/v1/gh_events")
        throw Error("Unexpected fixture URL");
      if (init?.method === "POST") {
        const row = {
          ...JSON.parse(String(init.body)),
          visit_id: null,
          created_at: new Date().toISOString(),
        };
        rows.push(row);
        return Response.json([row]);
      }
      const matches = rows.filter((row) =>
        [...url.searchParams].every(([k, expression]) => {
          if (k === "select" || k === "limit") return true;
          const i = expression.indexOf(".");
          const op = expression.slice(0, i),
            value = expression.slice(i + 1);
          const actual = String(
            k.startsWith("detail->>") ? row.detail[k.slice(9)] : row[k as keyof EventRow],
          );
          if (op === "lt") return actual < value;
          if (op === "gte") return actual >= value;
          return (op === "eq" || op === "is") && actual === value;
        }),
      );
      if (init?.method === "DELETE") matches.forEach((row) => rows.splice(rows.indexOf(row), 1));
      if (init?.method === "PATCH")
        matches.forEach((row) => Object.assign(row, JSON.parse(String(init.body))));
      return Response.json(matches);
    };
    await context.addInitScript(() => {
      Object.assign(window, { Termly: { getConsentState: () => ({ analytics: false }) } });
    });
    await context.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) {
        const response = await route.fetch({ url: new URL(url.pathname + url.search, baseURL).href });
        return route.fulfill({ response });
      }
      const headers = await req.allHeaders();
      if (url.pathname === "/api/owner-auth") {
        const body = req.postDataJSON();
        actions.push(body.action);
        let status = 0,
          json: unknown;
        const output: Record<string, string> = {};
        const res = {
          status(code: number) {
            status = code;
            return this;
          },
          json(body: unknown) {
            json = body;
          },
          setHeader(name: string, value: string) {
            output[name] = value;
          },
          end() {},
        };
        await ownerAuth({ method: req.method(), headers, body }, res);
        return route.fulfill({ status, headers: output, json });
      }
      if (
        url.pathname !== "/api/owner" ||
        !isOwnerAuth(headers.authorization ?? "", secret, Math.floor(Date.now() / 1000))
      )
        return route.fulfill({ status: 401, json: { ok: false } });
      return route.fulfill({ json: { ok: true, visits: [], cleaners: [] } });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      },
    });
    await page.goto(origin + "/owner");
    await expect(page.getByRole("button", { name: "Send login link to my email" })).toBeVisible();
    expect(
      await page.evaluate(
        async () =>
          (
            await fetch("/api/owner-auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "register_begin" }),
            })
          ).status,
      ),
    ).toBe(401);
    expect(rows).toHaveLength(0);
    await page.evaluate((session) => localStorage.setItem("gh_owner_session", session), session);
    await page.reload();
    await page.getByRole("button", { name: "Owner tools" }).click();
    await page.getByRole("button", { name: "Set up a passkey on this device" }).click();
    await expect(page.getByText("Passkey ready for this browser.")).toBeVisible();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.reload();
    await page.getByRole("button", { name: "Sign in with your passkey" }).click();
    await expect(page.getByRole("heading", { name: "Visits", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Visits", exact: true })).toBeVisible();
    expect(actions).toEqual([
      "register_begin",
      "register_begin",
      "register_finish",
      "signin_begin",
      "signin_finish",
    ]);
    expect(rows.map((row) => row.event)).toEqual(["owner_passkey"]);
    expect(Number(rows[0].detail.counter)).toBeGreaterThan(0);
  } finally {
    globalThis.fetch = originalFetch;
    Object.keys(env).forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});
