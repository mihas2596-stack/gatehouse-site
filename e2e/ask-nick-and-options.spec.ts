import { test, expect } from "@playwright/test";

for (const width of [320, 390, 430, 820, 1440]) {
  test("direct contact and optional quote choices at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 390 ? 640 : 900 });
    const writes: string[] = [];
    await page.route("**/api/**", route => {
      if (route.request().method() === "POST") writes.push(new URL(route.request().url()).pathname);
      return route.abort();
    });
    const fits = async () => expect(await page.evaluate(() =>
      document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.goto("/");
    const compact = width < 1024;
    const hero = page.locator(".hero-section");
    const firstQuote = hero.locator("a[data-main-cta]");
    const ask = hero.getByRole("button", { name: "Questions? Contact the owner", exact: true });
    const owner = page.locator('section[aria-labelledby="meet-nick"]');
    await expect(firstQuote).toHaveAttribute("href", "/quote");
    await expect(hero.getByRole("link", { name: "See My Price" })).toHaveCount(1);
    await expect(hero.getByText(/Ask Nick/i)).toHaveCount(0);
    await expect(owner).toBeVisible({ visible: !compact });
    await expect(page.locator("#areas").getByText(/Serving Sugar Hill/)).toBeVisible({ visible: width >= 1280 });
    await expect(page.getByRole("link", { name: "Check our service area" })).toHaveAttribute("href", "/areas");
    await expect(page.locator("a[data-main-cta]")).toHaveCount(2);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (compact) {
      await expect(ask.locator("img")).toBeVisible();
      const top = await firstQuote.boundingBox();
      const contact = await ask.boundingBox();
      expect(contact!.y).toBeGreaterThanOrEqual(top!.y + top!.height);
      expect(contact!.height).toBeGreaterThanOrEqual(44);
      if (width < 768) expect(top!.width).toBeGreaterThanOrEqual(width - 44);
      await fits();
      await ask.click();
    } else {
      await expect(hero.getByRole("button")).toHaveCount(0);
      const direct = hero.locator('a[href^="sms:"], a[href^="mailto:"]');
      await expect(direct).toHaveCount(1);
      await expect(direct).toBeHidden();
      const intro = hero.getByText("Who comes to my home?", { exact: true });
      await intro.click();
      await expect(direct).toBeVisible();
      await expect(direct).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
      await intro.click();
      await expect(direct).toBeHidden();
      await expect(owner).toContainText("Owner of Gatehouse");
    }
    const contacts = compact ? page.getByRole("dialog") : owner;
    await expect(contacts.getByRole("heading", { name: /Nick.*owner/i })).toBeVisible();
    const sms = contacts.getByRole("link", { name: /Text Nick/ });
    const email = contacts.getByRole("link", { name: /Email Nick/ });
    await expect(sms).toHaveAttribute("href", "sms:+17705258599");
    await expect(sms).toContainText("(770) 525-8599");
    await expect(email).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
    await expect(email).toContainText("hello@gatehousehomecleaning.com");
    await expect(contacts.locator('a[href^="tel:"], a[href="/contact"]')).toHaveCount(0);
    for (const link of [sms, email]) {
      await expect(link).toBeVisible();
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await link.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await fits();
    if (compact) {
      await page.keyboard.press("Escape");
      await expect(contacts).toHaveCount(0);
      await expect(ask).toBeFocused();
    }
    await firstQuote.click();
    if (width < 1024) await page.getByRole("button", { name: "Help", exact: true }).click();
    await expect(page.getByRole("link", { name: "Text Nick" })).toHaveAttribute("href", "sms:+17705258599");
    if (width < 1024) await page.keyboard.press("Escape");
    await page.locator("#q-zip").fill("30024");
    await page.getByRole("button", { name: /Add extras/ }).click();
    for (const name of ["oven", "fridge", "pets"]) await page.locator("#q-addon-" + name).check();
    await page.locator("#q-windows").fill("2");
    const change = page.getByRole("button", { name: "Switch to Deep Clean" });
    await expect(change).toHaveCount(0);
    await page.locator("#q-addon-cabinets").check();
    await expect(change).toBeVisible();
    await fits();
    await change.click();
    await expect(page.locator("#q-addon-pets")).toBeChecked();
    await expect(page.locator("#q-windows")).toHaveValue("2");
    await expect(change).toHaveCount(0);
    await page.locator("#q-bed").selectOption("4");
    await page.getByRole("button", { name: "Switch to Standard + extras" }).click();
    for (const name of ["oven", "fridge", "pets", "cabinets"]) await expect(page.locator("#q-addon-" + name)).toBeChecked();
    await page.getByRole("button", { name: "Choose a date" }).click();
    const preference = page.locator("#b-priority");
    await expect(preference).toHaveValue("");
    const summary = page.locator('aside[aria-labelledby="request-heading"]');
    const amount = await summary.getByText(/Your price:/).innerText();
    await preference.selectOption("floors");
    await expect(summary).toContainText("Your priority: Floors");
    await expect(summary.getByText(/Your price:/)).toHaveText(amount);
    await fits();
    await page.reload();
    await expect(preference).toHaveValue("floors");
    await expect(page.locator("#b-terms")).not.toBeChecked();
    await page.getByRole("button", { name: "Back to price" }).click();
    await page.locator("#q-bed").selectOption("6");
    await expect(page.getByText(/You could save/)).toHaveCount(0);
    await page.getByRole("button", { name: "Continue to custom quote" }).click();
    await expect(preference).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

test("the owner and service area links stay reachable on larger tablets and at the desktop breakpoint", async ({ page }) => {
  await page.route("**/api/**", route => route.abort());
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const width of [768, 1023, 1024, 1180, 1279, 1280]) {
    await page.setViewportSize({ width, height: 820 });
    const compact = width < 1024;
    const contact = compact
      ? page.getByRole("button", { name: "Questions? Contact the owner", exact: true })
      : page.getByRole("link", { name: /Text Nick/ });
    await expect(contact).toBeVisible();
    await expect(page.locator("#meet-nick")).toBeVisible({ visible: !compact });
    await expect(page.locator(".hero-section button:visible")).toHaveCount(compact ? 1 : 0);
    await expect(page.locator("#areas a")).toBeVisible();
    await expect(page.locator("#areas span")).toBeVisible({ visible: width >= 1280 });
    await expect(page.locator('main a[href^="mailto:"]:visible')).toHaveCount(compact ? 0 : 1);
    await expect(page.locator('main a[href^="sms:"]:visible')).toHaveCount(compact ? 0 : 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(page.locator("main img[alt*='Nick']:visible, .hero-section button img:visible")).toHaveCount(1);
  }
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.getByRole("link", { name: "Check our service area" }).click();
  await expect(page).toHaveURL(/\/areas$/);
  await expect(page.locator("main")).toContainText("Sugar Hill");
});
