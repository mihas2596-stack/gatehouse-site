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
    const ask = page.getByRole("button", { name: "Ask Nick", exact: true });
    await ask.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("link", { name: "Text Nick" })).toHaveAttribute("href", "sms:+17705258599");
    await expect(dialog.getByRole("link", { name: "Call Nick" })).toHaveAttribute("href", "tel:+17705258599");
    await expect(dialog.getByRole("link", { name: "Send a message" })).toHaveAttribute("href", "/contact");
    await fits();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(ask).toBeFocused();
    await page.locator(".hero-section a[data-main-cta]").click();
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
