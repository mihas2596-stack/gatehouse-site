import { expect, test } from "@playwright/test";
import { publishedPhotos } from "../src/config/workPhotos";

test("room photos fit small screens and the viewer restores focus", async ({ page }) => {
  for (const width of [320, 390, 430, 820, 1440]) {
    const height = width === 320 ? 568 : 900;
    await page.setViewportSize({ width, height });
    await page.goto("/gallery");
    const grid = page.getByRole("list", { name: "Cleaning photos" });
    const first = grid.getByRole("button").first();
    await expect(grid.getByRole("img")).toHaveCount(6);
    await first.click();
    const viewer = page.getByRole("dialog");
    await expect(viewer).toBeVisible();
    const compare = viewer.getByRole("button", { name: "Before", exact: true });
    await compare.click();
    await expect(viewer.locator("img")).toHaveAttribute("src", publishedPhotos[0].before![0].src);
    await viewer.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    await expect(viewer.getByRole("button", { name: "Next photo" })).toBeInViewport();
    expect(await viewer.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("ArrowRight");
    await expect(viewer.locator("img")).toHaveAttribute("src", publishedPhotos[1].src);
    await page.keyboard.press("Escape");
    await expect(first).toBeFocused();
    await page.getByRole("combobox", { name: "Filter by room" }).selectOption("Laundry");
    await expect(grid.getByRole("img")).toHaveCount(publishedPhotos.filter(p => p.room === "Laundry").length);
    await page.getByRole("combobox", { name: "Filter by room" }).selectOption("");
    await page.getByRole("button", { name: /Show all .* results/ }).click();
    await expect(grid.getByRole("img")).toHaveCount(publishedPhotos.length);
    await expect(grid.getByRole("button").nth(6)).toBeFocused();
    const extra = publishedPhotos.findIndex(p => p.before?.length === 2);
    await grid.getByRole("button").nth(extra).click();
    await viewer.getByRole("button", { name: "Before 2" }).click();
    await expect(viewer.locator("img")).toHaveAttribute("src", publishedPhotos[extra].before![1].src);
    expect(await viewer.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(viewer).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
});
