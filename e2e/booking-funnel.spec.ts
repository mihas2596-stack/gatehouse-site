import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`homepage to a saved card without confirming the visit at ${viewport.width}px`, async ({ page, baseURL }) => {
    const { hostname, origin } = new URL(baseURL!);
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(hostname);
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2027-01-01T15:00:00Z"));

    const bt = "fixture-funnel";
    const session = "cs_test_funnel";
    const orders: Record<string, unknown>[] = [];
    const checkouts: string[] = [];
    // Only local static files and these three fixtures are allowed. No live Stripe or messaging.
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/send-contact-email") {
        const order = request.postDataJSON();
        orders.push(order);
        return route.fulfill({ json: { ok: true, created: true, bt, server_first: order.price } });
      }
      if (url.pathname === "/api/card-status" && url.searchParams.get("bt") === bt) {
        const saved = url.searchParams.get("session_id") === session;
        return route.fulfill({ json: {
          ok: true, status: saved ? "saved" : "ready", verified: saved,
          booking: {
            request_received: "1", first: "219", service: "Standard", date: "2099-12-01",
            has_card: saved ? "1" : "0", card_confirmed: saved ? "1" : "0", booking_confirmed: "0",
          },
        } });
      }
      if (url.pathname === "/api/create-checkout-session") {
        checkouts.push(request.postDataJSON().bt);
        return route.fulfill({ json: { ok: true, url: `${origin}/save-card?saved=1&session_id=${session}&bt=${bt}` } });
      }
      if (url.pathname.startsWith("/api/") || request.method() !== "GET") return route.abort();
      return route.continue();
    });

    // This fixture has no GTM loader. Exercise local dataLayer behavior only.
    await page.addInitScript(() => Object.assign(window, { Termly: { getConsentState: () => ({ analytics: true }) } }));
    const steps = () => page.evaluate(() =>
      ((window as Window & { dataLayer?: { event: string }[] }).dataLayer ?? [])
        .map(item => item.event).filter(name => name !== "gh_page_view"));
    await page.goto("/");
    await expect.poll(steps).toEqual(["gh_home_view"]);
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toBeVisible();
    await page.locator("[data-main-cta]").first().click();
    await expect(heading).toHaveText("See your cleaning price");
    await expect(heading).toBeVisible();
    await page.getByLabel(/ZIP code/).fill("30518");
    const price = page.getByRole("region", { name: "Your price" });
    await expect(price.getByText("$219", { exact: true })).toBeVisible();
    await expect(price.getByText("Due today: $0")).toBeVisible();
    await price.scrollIntoViewIfNeeded();
    await expect.poll(steps).toEqual(["gh_home_view", "gh_quote_start", "gh_price_view"]);
    await page.getByRole("button", { name: "Choose a date" }).click();
    await expect.poll(steps).toEqual(["gh_home_view", "gh_quote_start", "gh_price_view", "gh_quote_review"]);

    const fields = {
      "Preferred date *": "2099-12-01", "Your name *": "Example Client",
      "Email *": "client@example.test", "Phone *": "7705550100",
      "Street address *": "123 Example St", "City *": "Sugar Hill",
    };
    for (const [label, value] of Object.entries(fields)) await page.getByLabel(label, { exact: true }).fill(value);
    const started = ["gh_home_view", "gh_quote_start", "gh_price_view", "gh_quote_review", "gh_booking_start"];
    expect(await steps()).toEqual(started);
    await page.getByLabel(/I agree to photos/).check();
    await page.getByLabel(/I agree to the Terms/).check();
    await expect(page.locator("form")).toContainText("$219");
    await page.getByRole("button", { name: "Send request", exact: true }).click();

    await expect(heading).toHaveText("Request received");
    const terms = page.getByRole("region", { name: "How payment works" });
    const save = page.getByRole("button", { name: "Save my card with Stripe" });
    await expect(terms).toBeVisible();
    await expect(terms).toContainText("$0 charged today. Saving a card doesn’t confirm your visit.");
    await expect(terms).toContainText(/After cleaning.*photo report.*24 hours.*approve and pay.*report an issue to stop automatic payment/);
    await expect(terms).toContainText("next scheduled billing time after those 24 hours");
    await expect(save).toHaveAccessibleDescription(/\$0 charged today.*24 hours/);
    expect(await save.evaluate(button => button.previousElementSibling?.id)).toBe("card-terms");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
    await expect(page.getByText("$219", { exact: true })).toBeVisible();
    expect(await steps()).toEqual([...started, "gh_lead_submit"]);
    const queued = await page.evaluate(() => JSON.stringify((window as Window & { dataLayer?: unknown }).dataLayer));
    expect(queued).not.toMatch(/example|30518|7705550100|fixture-funnel|219/i);
    expect(checkouts).toHaveLength(0);
    await save.click();

    await expect(page.getByText("Card saved. $0 charged today.")).toBeVisible();
    await expect(page.getByText(/Your visit isn’t confirmed yet/)).toBeVisible();
    expect(checkouts).toEqual([bt]);
    expect(await steps()).not.toContain("gh_card_saved"); // cs_test_ is never a real conversion
    expect(orders).toEqual([expect.objectContaining({ price: "219", reviewed_price_cents: 21900, date: fields["Preferred date *"] })]);
  });
}
