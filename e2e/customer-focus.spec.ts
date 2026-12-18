import { test, expect } from "@playwright/test";

test.use({ serviceWorkers: "block" });

for (const [width, height] of [[320, 640], [390, 844], [430, 932], [820, 1180], [1440, 900]]) {
  test(`customer actions and disclosures at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === origin && route.request().method() === "GET" && !url.pathname.startsWith("/api/")
        ? route.continue() : route.abort();
    });
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const quick = page.locator('nav[aria-label="Quick action"]');
    await expect(quick).toHaveCount(0);
    const price = page.locator(".hero-section a[data-main-cta]");
    await expect(price).toBeInViewport({ ratio: 1 });
    await expect(page.locator('header a[href="/quote"]:visible')).toHaveCount(0);
    await expect(page.locator("#when-you-pay")).toContainText("24 hours");
    const preview = page.locator("#work-photo");
    const sample = preview.getByRole("link", { name: "See a sample photo report" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("before you pay.");
    await expect(preview.getByRole("listitem")).toHaveText(["Surfaces dusted", "Bed neatly made"]);
    await expect(sample).toHaveAttribute("aria-expanded", "false");
    await expect(sample).toHaveText(/Sample photo report/);
    await preview.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const card = (await preview.boundingBox())!;
    const action = (await price.boundingBox())!;
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.x + card.width).toBeLessThanOrEqual(width);
    if (width < 768) expect(card.y).toBeGreaterThan(action.y + action.height);
    else expect(card.x).toBeGreaterThan(action.x + action.width);
    if (width >= 390) await expect(preview).toBeInViewport({ ratio: 0.99 });
    await sample.click();
    await expect(page.getByText("SAMPLE — DEMO ONLY")).toBeVisible();
    await page.getByRole("button", { name: "Hide sample report" }).click();
    await expect(sample).toBeFocused();
    await expect(sample).toHaveAttribute("aria-expanded", "false");
    await price.click();
    await page.locator("#q-zip").fill("30024");
    const extras = page.getByRole("button", { name: /Add extras/ });
    const next = page.getByRole("button", { name: "Choose a date" });
    await expect(next).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const box = (await next.boundingBox())!;
    const above = (await extras.boundingBox())!;
    expect(above.y + above.height).toBeLessThanOrEqual(box.y);
    console.log(`Quote at ${width}px, date action ends at ${Math.ceil(box.y + box.height)}px`);
    if (width >= 390) await expect(next).toBeInViewport({ ratio: 1 });
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "Your visit" })).toBeFocused();
    await expect(page.getByText(/confirm availability by email/)).toBeInViewport();
    await expect(page.getByRole("button", { name: "Back to price" })).toBeInViewport();
    await expect(page.locator("#b-date")).toBeInViewport();
    await expect(page.getByText(/next scheduled billing time/)).toBeVisible();
    await expect(page.getByText(/48 hours/).first()).toBeVisible();
    await expect(page.locator("#b-terms")).not.toBeChecked();
    await expect(page.locator("#b-photo")).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Send request" })).toHaveCount(1);
    await page.getByRole("button", { name: "Back to price" }).click();
    await expect(page.locator("#q-zip")).toHaveValue("30024");
    await page.goto("/services");
    await expect(page.locator("article a[data-main-cta]")).toHaveCount(4);
    await expect(quick).toHaveCount(0);
    await page.goto("/faq");
    await page.getByRole("button", { name: /not happy with the cleaning/ }).click();
    await expect(page.getByText(/send your message. Wait for confirmation/)).toBeVisible();
    await page.getByRole("button", { name: /get into my home/ }).click();
    await expect(page.getByText(/pause the visit and contact you/)).toBeVisible();
    await page.getByRole("button", { name: /if the cleaner can't make it/ }).click();
    await expect(page.getByText(/offer a new date or cancel at no charge/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
