import { test, expect } from "@playwright/test";

test.use({ serviceWorkers: "block" });

for (const width of [320, 390, 430, 820, 1440]) {
  test(`show the promo total before requesting a card at ${width}px`, async ({ page, baseURL }) => {
    const local = new URL(baseURL!);
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(local.hostname);
    const code = "GHJKLMNP23456789";
    const calls: string[] = [];
    await page.setViewportSize({ width, height: 844 });
    await page.route(/^https?:\/\//, route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== local.origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return req.method() === "GET" ? route.continue() : route.abort();
      if (url.pathname === "/api/send-contact-email") {
        const body = req.postDataJSON();
        if (body.promo_code !== code) return route.abort();
        if (body.action === "preview_promo" && body.price_cents === 32900) {
          calls.push("preview");
          return route.fulfill({ json: { ok: true, amount_cents: 30000, expires_at: Date.now() + 3600000 } });
        }
        if (body.source === "quote" && body.reviewed_price_cents === 30000 && body.price === "300" && !body.invite) {
          calls.push("request");
          return route.fulfill({ json: { ok: true, created: true, server_first: "300", bt: "v2.fixture" } });
        }
      }
      if (url.pathname === "/api/card-status") {
        return route.fulfill({ json: { ok: true, booking: { first: "300.00" } } });
      }
      if (url.pathname === "/api/create-checkout-session") {
        calls.push("setup");
        // Stop at the boundary, exercise retry UI without leaving localhost.
        return route.fulfill({ status: 503, json: { ok: false } });
      }
      return route.abort();
    });
    await page.goto("/quote?service=deep");
    await page.locator("#q-zip").fill("30518");
    await page.getByRole("button", { name: "Choose a date" }).click();
    for (const [id, value] of Object.entries({ date: "2099-12-01", name: "Example Customer", email: "test@example.com",
      phone: "7705550100", address: "123 Example Street", city: "Sugar Hill", state: "GA" })) {
      await page.locator("#b-" + id).fill(value);
    }
    await page.locator("#b-photo").check();
    await page.locator("#b-terms").check();
    const form = page.locator("#booking-request");
    await form.getByLabel(/Promo code/).fill(code);
    await expect(form.getByRole("button", { name: "Send request", exact: true })).toBeDisabled();
    await form.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(form.getByText("Your total: $300", { exact: true })).toBeVisible();
    await expect(form.locator("#card-terms")).toContainText("$0 charged today");
    expect(calls).toEqual(["preview"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await form.getByRole("button", { name: "Send request & save card" }).click();
    await expect(page.getByText(/Something went wrong opening the secure card page/)).toBeVisible();
    await expect(page.getByText(/\$329 original quote · \$29 off/)).toBeVisible();
    expect(calls).toEqual(["preview", "request", "setup"]);
    expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, history.state, location.href]))).not.toContain(code);
  });
}
