import { expect, test } from "@playwright/test";
import { calcPrice } from "../src/config/calculator";

test.use({ serviceWorkers: "block" });

for (const path of ["/visit", "/report"]) {
  test("from " + path + " share only the public site and prepare a separate quote", async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const writes: string[] = [];
    const sample = {
      ok: true, state: "paid", paid: true, is_test: false, amount: "$1.50",
      booking: { service: "Standard cleaning", frequency: "every2weeks", date: "2026-11-05" },
      checklist: { rooms: ["Bedroom 1", "Bedroom 2", "Bathroom", "Half bathroom"].map(name => ({
        name, result: "complete", items: [{ label: "Example", done: true }],
      })) },
    };
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (route.request().method() !== "GET") { writes.push(url.pathname); return route.abort(); }
      if (url.pathname === "/api/report" || url.pathname === "/api/visit") return route.fulfill({ json: sample });
      return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
    });
    await page.addInitScript((native) => {
      sessionStorage.setItem("gh_quote_draft_v1", JSON.stringify({
        savedAt: Date.now(), zip: "30518", bedrooms: 5, step: 2, contact: { name: "Old", address: "Private Street" },
      }));
      Object.defineProperty(navigator, "share", { configurable: true, value: native
        ? async (value: ShareData) => { document.body.dataset.shared = JSON.stringify(value); } : undefined });
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async () => { throw new Error("No clipboard"); },
      } });
    }, path === "/visit");
    await page.goto(path + "?bt=private-link");
    const actions = page.getByRole("region", { name: "After your visit" });
    await expect(actions).toBeVisible();
    for (const width of [320, 390, 430, 820, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await actions.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    const publicUrl = "https://www.gatehousehomecleaning.com/?utm_source=referral&utm_medium=share";
    if (path === "/visit") {
      await actions.getByRole("button", { name: "Share Gatehouse" }).click();
      await expect(page.locator("body")).toHaveAttribute("data-shared", JSON.stringify({ title: "Gatehouse Home Cleaning", url: publicUrl }));
    } else {
      await actions.getByRole("button", { name: "Copy Gatehouse link" }).click();
      await expect(actions.getByLabel("Copy this public link")).toHaveValue(publicUrl);
    }
    await actions.getByRole("button", { name: "Plan another cleaning" }).click();
    await expect(page).toHaveURL(origin + "/quote");
    await expect(page.locator("#q-zip")).toHaveValue("");
    await expect(page.locator("#q-bed")).toHaveValue("2");
    await expect(page.locator("#q-fullba")).toHaveValue("1");
    await expect(page.locator("#q-halfba")).toHaveValue("1");
    await page.locator("#q-zip").fill("30024");
    const current = calcPrice({ bedrooms: 2, fullBaths: 1, service: "standard", frequency: "every2weeks" });
    await expect(page.getByText("First visit: $" + current, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Choose a date" }).click();
    for (const field of ["date", "name", "email", "address"]) await expect(page.locator("#b-" + field)).toHaveValue("");
    for (const field of ["sms", "photo", "terms"]) await expect(page.locator("#b-" + field)).not.toBeChecked();
    expect(writes).toEqual([]);
  });
}
