import { test, expect } from "@playwright/test";

// The map controls are per-city links. Verify the rendered pixels as well as
// the destination without navigating to a third party.
async function imageStats(
  page: import("@playwright/test").Page,
  pngBuffer: Buffer,
): Promise<{ mean: number; stddev: number }> {
  const b64 = pngBuffer.toString("base64");
  return await page.evaluate(async (dataUrl) => {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, c.width, c.height);
    const pixels = data.length / 4;
    let sum = 0;
    const lums: number[] = new Array(pixels);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const l = (data[i] + data[i + 1] + data[i + 2]) / 3;
      lums[p] = l;
      sum += l;
    }
    const mean = sum / pixels;
    let varSum = 0;
    for (let p = 0; p < pixels; p++) varSum += (lums[p] - mean) ** 2;
    return { mean, stddev: Math.sqrt(varSum / pixels) };
  }, `data:image/png;base64,${b64}`);
}

test("each service city has a visible, usable link to its own Google map", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/areas", { waitUntil: "domcontentloaded" });
  const cities = ["Sugar Hill", "Suwanee", "Buford", "Duluth", "Johns Creek", "Alpharetta", "Roswell"];
  await expect(page.getByRole("link", { name: /on Google Maps$/ })).toHaveCount(cities.length);
  for (const city of cities) {
    const row = page.getByRole("listitem").filter({ hasText: city + ", GA" });
    const link = row.getByRole("link", { name: `Open ${city} on Google Maps`, exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveText("See on map");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("href",
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(city + ", GA")}`);
    await link.click({ trial: true });
    const box = await link.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    const { mean, stddev } = await imageStats(page, await link.screenshot());
    expect(stddev, city + " map link should have visible contrast").toBeGreaterThan(15);
    expect(mean, city + " map link should not be blank").toBeLessThan(250);
  }
});
