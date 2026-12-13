import { expect, test } from "@playwright/test";

for (const width of [320, 390, 430, 820, 1440]) {
  test(`private SMS opens the correct visit after a connection problem at ${width}px`, async ({ page, context, baseURL }) => {
    page.on("pageerror", error => { throw error; });
    const local = new URL(baseURL!);
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(local.hostname);
    await page.setViewportSize({ width, height: 850 });
    const token = "A".repeat(22), bt = "v2.mock-customer-visit";
    let exchanges = 0;
    await context.route(/^https?:\/\//, async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== local.origin) return route.abort();
      expect(url.href).not.toContain(token);
      expect(url.href).not.toContain(bt);
      if (url.pathname === "/api/visit" && url.searchParams.has("quo_link")) {
        expect(req.method()).toBe("POST"); expect(req.postDataJSON()).toEqual({ token });
        return ++exchanges === 1 ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { bt } });
      }
      if (url.pathname === "/api/visit" && req.headers().authorization === "Bearer " + bt) return route.fulfill({ json: {
        ok: true, state: "confirmed", booking: { service: "Standard", confirmed_date: "2099-12-18", window: "morning" },
        cleaner: { name: "Maria" }, entry: { available: false, method: null, note: "", has_secret: false },
      } });
      // Vite dev serves these shared pure presentation modules from their source paths.
      if (req.method() === "GET" && ["/api/_room_report.ts", "/api/_photo_policy.ts"].includes(url.pathname)) return route.continue();
      if (url.pathname.startsWith("/api/") || req.method() !== "GET") return route.abort();
      return route.continue();
    });
    await page.goto(`/v#${token}`);
    const retry = page.getByRole("button", { name: "Try again" });
    await expect(retry).toBeVisible(); expect((await retry.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await retry.click(); await expect(page).toHaveURL(local.origin + "/visit");
    await expect(page.getByRole("region", { name: "Confirmed visit details" })).toContainText("Maria");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.reload();
    await expect(page.getByRole("region", { name: "Confirmed visit details" })).toContainText("Maria");
    expect(exchanges).toBe(2);
  });
}
