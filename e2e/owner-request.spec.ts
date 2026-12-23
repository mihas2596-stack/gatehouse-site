import { test, expect, type BrowserContext } from "@playwright/test";
import ownerAuth from "../api/owner-auth";
import { ownerPanelUrl } from "../api/_owner_email";
import { isOwnerAuth, mintOwnerSessionToken } from "../api/_owner_auth";

const secret = "fixture-owner-secret";
const now = () => Math.floor(Date.now() / 1000);
const first = {
  id: "8d443b5a-d715-48f6-9ecc-38866c73efed", booking_id: "fixture-booking-1",
  client_name: "Taylor Sample", client_email: "taylor@example.test", client_phone: "4045550100",
  visit_date: "2099-12-01", service: "Standard cleaning", window: "morning",
  address: "123 Sample Road", amount_cents: 149, status: "requested", report_status: "none",
  visit_confirmed: false, issue_open: false, issue_ever: false, report_bounced: false,
  is_test: true, cleaner_name: null, checklist: { rooms: [] },
};
const other = {
  ...first, id: "1580347c-4b6c-48d5-a6a2-a41ce2b4be53", booking_id: "fixture-booking-2",
  client_name: "Morgan Example", is_test: false, status: "paid", report_status: "sent",
};
const issue = {
  ...first, id: "0dbd5f13-8979-43b8-8a20-8d98461c8abe", booking_id: "fixture-booking-3",
  client_name: "Jamie Issue", is_test: false, status: "confirmed", issue_open: true,
};
const records = [first, other, issue];

function requestPath(id: string) {
  const url = new URL(ownerPanelUrl(id));
  return url.pathname + url.search;
}

// Run the real email-link handler in the test process; only delivery and persistence are fixtures.
// The URL is taken from the actual login email body and opened in a separate browser context.
async function login(body: Record<string, unknown>, mailStatus: number) {
  const originalFetch = globalThis.fetch;
  const owned = ["ADMIN_TOKEN", "RESEND_API_KEY", "SUPABASE_URL"] as const;
  const previous = owned.map(key => process.env[key]);
  let sentLink = "";
  let payload: unknown;
  let code = 0;
  try {
    process.env.ADMIN_TOKEN = secret;
    process.env.RESEND_API_KEY = "offline-email-fixture";
    delete process.env.SUPABASE_URL;
    globalThis.fetch = async (url, init) => {
      if (url !== "https://api.resend.com/emails") throw new Error("Unexpected mail fixture request");
      if (mailStatus !== 200) return Response.json({}, { status: mailStatus });
      sentLink = JSON.parse(String(init?.body)).text.match(/https:\/\/[^\s]+/)[0];
      return Response.json({ id: "fixture-email" });
    };
    const res = {
      status(n: number) { code = n; return this; },
      json(value: unknown) { payload = value; },
      setHeader() {}, end() {},
    };
    await ownerAuth({ method: "POST", headers: {}, body }, res);
    return { payload, code, sentLink };
  } finally {
    globalThis.fetch = originalFetch;
    owned.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
}

async function attachFixtures(context: BrowserContext, list = records, mailStatus: number | (() => number) = 200) {
  const seen = { loginUrl: "", detailReads: 0 };
  const appOrigin = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:8080").origin;
  // Match the isolated booking tests: third-party consent/analytics must
  // not cover controls or contact providers during a fixture-only run.
  await context.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    if (url.origin !== appOrigin || url.pathname.startsWith("/api/")) return route.abort();
    return route.fallback();
  });
  await context.addInitScript(() => {
    Object.assign(window, { Termly: { getConsentState: () => ({ analytics: false }) } });
  });
  await context.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/owner-auth") {
      const result = await login(request.postDataJSON(), typeof mailStatus === "function" ? mailStatus() : mailStatus);
      if (result.sentLink) seen.loginUrl = result.sentLink;
      return route.fulfill({ status: result.code, json: result.payload });
    }
    if (!isOwnerAuth(request.headers().authorization ?? "", secret, now())) {
      return route.fulfill({ status: 401, json: { ok: false, error: "unauthorized" } });
    }
    if (url.pathname === "/api/booking-action" && request.postDataJSON()?.action === "status") {
      return route.fulfill({ json: { ok: true, state: "requested", payment_method: "none" } });
    }
    if (url.pathname !== "/api/owner") return route.fulfill({ status: 404, json: { ok: false } });
    const view = url.searchParams.get("view");
    if (view === "list") return route.fulfill({ json: { ok: true, visits: list, next_offset: null } });
    if (view === "roster") return route.fulfill({ json: { ok: true, cleaners: [] } });
    seen.detailReads++;
    const visit = records.find(v => v.id === url.searchParams.get("visit_id"));
    return route.fulfill(visit
      ? { json: { ok: true, visit, photos: [], events: [] } }
      : { status: 404, json: { ok: false, error: "visit_not_found" } });
  });
  return seen;
}

test("mobile owner opens the linked record after email sign-in in a fresh browser context", async ({ browser, baseURL }) => {
  const initial = await browser.newContext({ baseURL, viewport: { width: 320, height: 740 } });
  const signedIn = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const initialSeen = await attachFixtures(initial);
    // The linked row is both marked test and outside the loaded list page.
    await attachFixtures(signedIn, [other]);
    await signedIn.addInitScript(() => localStorage.setItem("gh_hide_test", "1"));
    const tab = await initial.newPage();
    await tab.goto(requestPath(first.id));
    await tab.getByRole("button", { name: "Send login link to my email" }).click();
    await expect.poll(() => initialSeen.loginUrl).not.toBe("");
    expect(initialSeen.detailReads).toBe(0);
    const url = new URL(initialSeen.loginUrl);
    const mailTab = await signedIn.newPage();
    await mailTab.goto(url.pathname + url.search + url.hash);
    await expect(mailTab.getByRole("heading", { name: first.client_name })).toBeVisible();
    expect(new URL(mailTab.url()).hash).toBe("");
    expect(new URL(mailTab.url()).searchParams.get("visit")).toBe(first.id);
    await mailTab.reload();
    await expect(mailTab.getByRole("heading", { name: first.client_name })).toBeVisible();
    await mailTab.getByRole("button", { name: "← Back to visits" }).click();
    await expect(mailTab.getByRole("heading", { name: "What needs your attention" })).toBeVisible();
    await mailTab.getByRole("button", { name: "All visits (1)", exact: true }).click();
    await expect(mailTab.getByRole("button", { name: /Morgan Example/ })).toBeVisible();
    expect(new URL(mailTab.url()).searchParams.has("visit")).toBe(false);
  } finally {
    await initial.close();
    await signedIn.close();
  }
});

test("mobile owner can retry email sign-in after a temporary failure", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    let mailStatus = 401;
    const seen = await attachFixtures(context, [other], () => mailStatus);
    const tab = await context.newPage();
    await tab.goto(requestPath(first.id));
    await tab.getByRole("button", { name: "Send login link to my email" }).click();
    await expect(tab.getByRole("alert")).toContainText("We couldn’t send the sign-in link");
    expect(seen.detailReads).toBe(0);
    await expect(tab.getByLabel("Admin token")).toHaveCount(0);
    mailStatus = 200;
    await tab.getByRole("button", { name: "Send login link to my email" }).click();
    await expect.poll(() => seen.loginUrl).not.toBe("");
    const link = new URL(seen.loginUrl);
    await tab.goto(link.pathname + link.search + link.hash);
    await expect(tab.getByRole("heading", { name: first.client_name })).toBeVisible();
    expect(new URL(tab.url()).searchParams.get("visit")).toBe(first.id);
    expect(seen.detailReads).toBe(1);
  } finally {
    await context.close();
  }
});

test("fresh owner list opens on prioritized actions and keeps history accessible", async ({ context, page }) => {
  await attachFixtures(context, [{ ...first, card_confirmed: true, request_approved: true }, other, issue]);
  await context.addInitScript(session => localStorage.setItem("gh_owner_session", session), mintOwnerSessionToken(secret, now()));
  await page.goto("/owner");
  const queue = page.getByRole("region", { name: "What needs your attention" });
  await expect(queue.getByRole("button").first()).toHaveAccessibleName("Review customer issue: Jamie Issue");
  await expect(queue.getByRole("button", { name: "Open cleaner assignment: Taylor Sample" })).toBeVisible();
  await expect(queue.getByText("Morgan Example")).toHaveCount(0);
  await queue.getByRole("button", { name: "Review customer issue: Jamie Issue" }).click();
  await expect(page.getByRole("heading", { name: "Jamie Issue" })).toBeVisible();
  await expect(page.locator("#block-summary")).toBeFocused();
  await page.getByRole("button", { name: "← Back to visits" }).click();
  await page.getByRole("button", { name: "All visits (3)" }).click();
  await expect(page.getByRole("button", { name: /Morgan Example/ })).toBeVisible();
  await expect(page.getByLabel("Hide test bookings")).toBeHidden();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByLabel("Hide test bookings").check();
  await page.getByRole("button", { name: /Cancelled \(0\)/ }).click();
  await expect(page.getByText("No cancelled visits.")).toBeVisible();
  await page.getByRole("button", { name: "Show all visits (3)" }).click();
  await expect(page.getByRole("button", { name: /Taylor Sample/ })).toBeVisible();
  await expect(page.getByLabel("Hide test bookings")).not.toBeChecked();
});

test("a stale email link explains a missing visit and offers the actual list", async ({ context, page }) => {
  await attachFixtures(context);
  await context.addInitScript(session => localStorage.setItem("gh_owner_session", session), mintOwnerSessionToken(secret, now()));
  await page.goto(requestPath("ea215a2b-11fb-4bd6-b552-83766c03b90f"));
  await expect(page.getByRole("alert")).toContainText("This request could not be found");
  await page.getByRole("button", { name: "Back to all visits" }).click();
  await expect(page.getByRole("button", { name: /Morgan Example/ })).toBeVisible();
});

for (const width of [320, 390, 430, 820, 1440]) {
  test(`owner can review an uncertain customer text at ${width}px without resending it`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 880 });
    await attachFixtures(context);
    await context.addInitScript(session => localStorage.setItem("gh_owner_session", session), mintOwnerSessionToken(secret, now()));
    let reviewed = false;
    const actions: string[] = [];
    await context.route("**/api/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/api/booking-action" && request.postDataJSON()?.action === "review_sms_notice") {
        actions.push(request.postDataJSON().sms_notice_key);
        reviewed = true;
        return route.fulfill({ json: { ok: true } });
      }
      const notice = { key: "j:abc:unknown", kind: "report", state: "unknown", at: "2026-12-11T14:00:00Z" };
      const visit = { ...first, is_test: false, sms_notices: reviewed ? [] : [notice] };
      if (url.pathname === "/api/owner" && url.searchParams.get("view") === "list")
        return route.fulfill({ json: { ok: true, visits: [visit], next_offset: null } });
      if (url.pathname === "/api/owner" && url.searchParams.get("view") === "detail")
        return route.fulfill({ json: { ok: true, visit, events: [], photos: [] } });
      return route.fallback();
    });
    await page.goto("/owner");
    await page.getByRole("button", { name: "Review customer texts: Taylor Sample" }).click();
    await expect(page.getByText("Quo may have received this text.", { exact: false })).toBeVisible();
    const review = page.getByRole("button", { name: "Mark reviewed" });
    expect((await review.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await review.click();
    await expect(review).toHaveCount(0);
    expect(actions).toEqual(["j:abc:unknown"]);
  });
}
