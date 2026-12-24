import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ context, page, baseURL }) => {
  const local = new URL(baseURL!);
  expect(["localhost", "127.0.0.1", "[::1]"]).toContain(local.hostname);
  // Cover new privacy/terms tabs too. No live API, analytics or provider calls.
  await context.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    if (url.origin !== local.origin || url.pathname.startsWith("/api/") ||
        route.request().method() !== "GET") return route.abort();
    return route.continue();
  });
  await page.clock.setFixedTime(new Date("2027-01-01T15:00:00Z"));
  await page.goto("/quote");
  await page.getByLabel(/ZIP code/).fill("30518");
  await page.getByRole("button", { name: "Choose a date" }).click();
  const sms = page.locator("#b-sms");
  const options = page.getByRole("button", {name:/Text updates.*Off/});
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await expect(sms).not.toBeChecked();
  await expect(sms).toBeHidden();
  await options.click();
  await expect(sms).toBeVisible();
  await expect(sms).not.toBeChecked();
  await expect(sms).toHaveJSProperty("required", false);
});

test("optional service texts and policy links precede the final summary and Send request", async ({ page, context }) => {
  const form = page.locator("#booking-request");
  const sms = form.locator("#b-sms");
  const terms = form.locator("#b-terms");
  const links = ["/privacy", "/terms"].map(path => form.locator(`a[href^="${path}"]`).last());
  await expect(form).toContainText(/STOP/);
  await expect(form).toContainText(/HELP/);
  await expect(form).toContainText("Gatehouse Home Cleaning");
  await expect(sms).toHaveAccessibleName(/text|SMS/i);
  expect(await form.evaluate(el => {
    const elements = ["#b-terms", "#b-sms", "#b-sms-details", "#request-heading", "button[type=submit]"].map(selector => el.querySelector(selector)!);
    return elements.slice(1).every((next, i) => elements[i].compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  for (const width of [320, 390, 430, 820, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const [summary, consent, box, submit, ...legal] = await Promise.all([
      form.getByRole("heading", { name: "Your request", exact: true }).locator("..").locator(".."), terms,
      sms, form.getByRole("button", { name: "Send request", exact: true }), ...links,
    ].map(locator => locator.boundingBox()));
    expect(box!.y, `SMS at ${width}px`).toBeGreaterThan(consent!.y + consent!.height);
    if (width < 1024) {
      expect(summary!.y).toBeGreaterThan(box!.y + box!.height);
      expect(summary!.y + summary!.height).toBeLessThanOrEqual(submit!.y);
    } else {
      expect(summary!.x).toBeGreaterThanOrEqual(submit!.x + submit!.width);
      expect(summary!.y).toBeLessThan(box!.y);
      await expect(form.locator("aside")).toHaveCSS("position", "sticky");
      await sms.scrollIntoViewIfNeeded();
      await expect(form.locator("#request-heading")).toBeInViewport();
    }
    await expect(sms).not.toBeChecked();
    for (const link of legal) {
      expect(link!.y).toBeGreaterThanOrEqual(box!.y);
      expect(link!.y + link!.height).toBeLessThanOrEqual(width < 1024 ? summary!.y : submit!.y);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }

  const phone = page.locator("#b-phone");
  await phone.fill("7705550100");
  for (const [i, link] of links.entries()) {
    await expect(link).toHaveAttribute("target", "_blank");
    const [popup] = await Promise.all([context.waitForEvent("page"), link.click()]);
    await expect(popup.getByRole("heading", { level: 1 })).toHaveText(i === 0 ? "Privacy Policy" : "Terms of Service");
    await popup.close();
    await expect(phone).toHaveValue("7705550100");
    await expect(sms).not.toBeChecked();
  }
  await sms.check();
  const toggle = form.getByRole("button",{name:/Text updates.*On/});
  await toggle.click();
  await expect(sms).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await toggle.click();
  await expect(sms).toBeChecked();
  await expect(terms).not.toBeChecked();
  await phone.fill("7705550101");
  await expect(sms).not.toBeChecked();
  await sms.check();
  await page.reload();
  await expect(phone).toHaveValue("7705550101");
  await expect(sms).not.toBeChecked();
});

for (const optIn of [false, true]) {
  test(`one booking submits the customer's SMS choice (${optIn})`, async ({ page, baseURL }) => {
    const requests: Record<string, unknown>[] = [];
    await page.route(new URL("/api/send-contact-email", baseURL).href, route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, created: true, bt: "fixture-visit", server_first: "219" } });
    });
    await page.route("**/api/card-status?**", route =>
      route.fulfill({ json: { ok: true, booking: { has_card: "0" } } }));
    const fields = {
      "Your name *": "Example Client", "Email *": "client@example.test",
      "Phone *": "7705550100", "Street address *": "123 Example St",
      "City *": "Sugar Hill", "Preferred date *": "2099-12-01",
    };
    for (const [label, value] of Object.entries(fields)) await page.getByLabel(label, { exact: true }).fill(value);
    await page.locator("#b-photo").check();
    await page.locator("#b-terms").check();
    const sms = page.locator("#b-sms");
    await expect(sms).not.toBeChecked();
    if (optIn) await sms.check();
    await page.getByRole("button", { name: "Send request", exact: true }).click();
    await expect(page).toHaveURL(/\/thank-you(?:[?#]|$)/);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      sms_consent: optIn, sms_version: process.env.QUO_SMS_MODE === "live" || (process.env.QUO_SMS_MODE === "pilot" && process.env.VERCEL_ENV !== "production") ? "2026-12-11" : "2026-12-10", terms_consent: true, photo_consent: true,
    });
  });
}

test("custom quotes never offer SMS or retain a hidden opt-in", async ({ page }) => {
  const sms = page.locator("#b-sms");
  const back = page.getByRole("button", { name: "Back to price" });
  await page.locator("#b-phone").fill("7705550100");
  await sms.check();
  await back.click();
  await page.getByLabel("Bedrooms").selectOption("6");
  await page.getByRole("button", { name: "Continue to custom quote" }).click();
  await expect(page.getByRole("button", { name: "Request my custom quote" })).toBeVisible();
  await expect(sms).toHaveCount(0);
  await expect(page.getByLabel("Phone (optional)", { exact: true })).toHaveJSProperty("required", false);
  await expect(page.locator("#b-phone-hint")).toContainText("We’ll email your custom quote.");
  await back.click();
  await page.getByLabel("Bedrooms").selectOption("3");
  await page.getByRole("button", { name: "Choose a date" }).click();
  const options = page.getByRole("button", {name:/Text updates.*Off/});
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await expect(sms).not.toBeChecked();
  await expect(sms).toBeHidden();
  await options.click();
  await expect(sms).toBeVisible();
  await expect(sms).not.toBeChecked();
});
