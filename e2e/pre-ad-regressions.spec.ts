import { test, expect } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
test.beforeEach(async ({ context, baseURL }) => {
  const local = new URL(baseURL!);
  expect(["localhost", "127.0.0.1"]).toContain(local.hostname);
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.origin === local.origin && !url.pathname.startsWith("/api/")
      ? route.continue() : route.abort();
  });
});

test("city landings start fresh and browser Back/Forward preserve the current quote", async ({ page }) => {
  await page.goto("/areas/roswell");
  await page.locator('a[data-main-cta][href*="city=Roswell"]').click();
  await page.getByLabel(/ZIP code/).fill("30075");
  const next = page.getByRole("button", { name: "Choose a date" });
  await next.click();
  const city = page.locator("#b-city");
  await expect(city).toHaveValue("");
  await city.fill("Roswell");
  await page.goBack();
  await expect(page.getByLabel(/ZIP code/)).toHaveValue("30075");
  await page.goForward();
  await expect(city).toHaveValue("Roswell");
  await page.getByRole("button", { name: "Back to price" }).click();
  await page.getByLabel(/ZIP code/).fill("30024");
  await next.click();
  await expect(city).toHaveValue("");
  await page.goto("/areas/alpharetta");
  await page.locator('a[data-main-cta][href*="city=Alpharetta"]').click();
  await expect(page.getByLabel(/ZIP code/)).toHaveValue("");
});

test("a newly tagged landing replaces the prior creative and survives an untagged return", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { Termly: { getConsentState: () => ({ analytics: true }) } }));
  await page.goto("/quote?utm_source=google&utm_content=oldcreative");
  const campaign = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("gh_campaign") || "{}"));
  await expect.poll(campaign).toEqual({ utm_source: "google", utm_content: "oldcreative" });
  await page.goto("/quote?utm_source=facebook");
  await expect.poll(campaign).toEqual({ utm_source: "facebook" });
  await page.goto("/quote");
  await expect.poll(campaign).toEqual({ utm_source: "facebook" });
});

test("contact preserves the question, explains length and recovers from a lost response", async ({ page, context }) => {
  await page.addInitScript(() => Object.assign(window, { Termly: { getConsentState: () => ({ analytics: true }) } }));
  await page.goto("/contact");
  await page.locator("#name").fill("Example");
  await page.locator("#email").fill("client@example.test");
  const message = page.locator("#message");
  await message.fill("Can I request a Saturday?");
  const [policy] = await Promise.all([context.waitForEvent("page"), page.locator('#contact-form a[href="/privacy"]').click()]);
  await expect(policy).toHaveURL(/\/privacy$/);
  await policy.close();
  await expect(message).toHaveValue("Can I request a Saturday?");
  const send = page.getByRole("button", { name: "Send My Question" });
  await message.fill("A".repeat(5001));
  await send.click();
  await expect(message).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText(/shorten your message/i)).toBeVisible();
  const attempts: string[] = [];
  await message.fill("A".repeat(5000));
  await page.clock.install();
  await page.route("**/api/send-contact-email", async route => {
    attempts.push(route.request().postDataJSON().request_id);
    if (attempts.length === 2) await route.fulfill({ json: { ok: true } });
  });
  await send.click();
  await expect.poll(() => attempts.length).toBe(1);
  await page.clock.fastForward(46000);
  await expect(send).toBeEnabled();
  await expect(message).toHaveValue("A".repeat(5000));
  await send.click();
  await expect(page).toHaveURL(/\/thank-you$/);
  expect(attempts[1]).toBe(attempts[0]);
  const events = await page.evaluate(() => ((window as Window & { dataLayer?: { event: string }[] }).dataLayer ?? [])
    .map(item => item.event).filter(name => name.endsWith("_submit") || name === "gh_card_saved"));
  expect(events).toEqual(["gh_contact_submit"]);
});
