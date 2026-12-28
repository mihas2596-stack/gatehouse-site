import { expect, test, type Page } from "@playwright/test";

// Isolated browser fixtures. Never create a booking or contact a provider.
const room = (name: string) => ({ name, items: [{ label: "Clean surfaces", done: false }] });
const visit = {
  id: "f440f464-c9a2-485a-a485-d0fb843d8ca7", booking_id: "sample", client_name: "Alex Sample",
  visit_date: "2099-12-01", window: "morning", status: "requested", report_status: "none",
  amount_cents: 14900, card_confirmed: true, entry_agreed: true, is_test: true,
};
const photo = { id: "fixture", room: "Kitchen", kind: "after", url: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" };
const booking = { service: "Standard cleaning", confirmed_date: "2026-01-05", window: "morning" };
const fits = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
};

for (const width of [320, 390, 430, 820, 1440]) {
  test(`owner can create a one-use code with just the final price at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const code = "GHJKLMNP23456789";
    const writes: unknown[] = [];
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => {
      sessionStorage.setItem("gh_owner_session", "fixture-only");
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { document.body.dataset.copied = text; },
      } });
    });
    await page.route(/^https?:\/\//, route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (url.pathname !== "/api/owner") return route.abort();
      if (req.method() === "GET") return route.fulfill({ json: { ok: true, visits: [], cleaners: [], next_offset: null } });
      writes.push(req.postDataJSON());
      return route.fulfill({ json: {
        ok: true, promo_code: code, amount_cents: 30000, expires_at: Date.now() + 72 * 3600000,
      } });
    });
    await page.goto("/owner");
    const trigger = page.getByRole("button", { name: "Personal discount" });
    const promo = page.getByRole("dialog", { name: "Personal discount" });
    const price = promo.getByLabel("Final price ($)");
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await expect(promo).toBeHidden();
    await fits(page);
    await trigger.click();
    await expect(price).toBeFocused();
    await expect(promo.getByRole("textbox")).toHaveCount(1);
    await expect(price).toBeInViewport({ ratio: 1 });
    await fits(page);
    await price.fill("300");
    await promo.getByRole("button", { name: "Generate code" }).click();
    await expect(promo.getByText("$300.00")).toBeVisible();
    await expect(promo.getByText(code)).toBeInViewport({ ratio: 1 });
    const copy = promo.getByRole("button", { name: "Copy code" });
    await expect(copy).toBeFocused();
    await expect(copy).toBeInViewport({ ratio: 1 });
    await fits(page);
    await promo.getByRole("button", { name: "Close", exact: true }).click();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(promo.getByText(code)).toBeVisible();
    await copy.click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", code);
    await promo.getByRole("button", { name: "New code" }).click();
    await expect(price).toHaveValue("");
    await expect(price).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(writes).toEqual([{ action: "create_promo", amount_cents: 30000 }]);
  });

  test(`action queue, in-room recovery and customer results at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => sessionStorage.setItem("gh_owner_session", "fixture-only"));
    let saves = 0;
    const writes: string[] = [];
    await page.route(/^https?:\/\//, route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const reply = (data: object) => route.fulfill({ json: { ok: true, ...data } });
      if (route.request().method() !== "GET") {
        const { action } = route.request().postDataJSON();
        // This authenticated POST is a read. Assert its exact shape and keep
        // recording every other action, including any accidental estimate save.
        if (url.pathname === "/api/booking-action" && action === "inquiry_list") {
          expect(route.request().method()).toBe("POST");
          expect(route.request().postDataJSON()).toEqual({ action: "inquiry_list", archived: false, offset: 0 });
          return reply({ items: [{ id: "fixture", name: "Sample inquiry", status: "new",
            created_at: "2026-12-28T12:00:00Z", updated_at: "2026-12-28T12:00:00Z",
            estimate_cents: null, message: "How much for a deep clean?" }], more: false });
        }
        writes.push(action);
        if (url.pathname === "/api/cleaner" && action === "checklist") return reply({ ok: ++saves > 1 });
        return route.abort();
      }
      if (url.pathname === "/api/owner") return reply({ visits: [visit], next_offset: null, cleaners: [] });
      if (url.pathname === "/api/cleaner") return reply({
        confirmed: true, editable: true, report_status: "draft", photos: [photo],
        visit: { date: "2026-01-05", address: "Sample address", client_first_name: "Alex",
          no_photo_zones: "Office", lockup_on: "2026-01-05" },
        checklist: { started_at: "2026-01-05T12:00:00Z",
          rooms: ["Kitchen", "Bedroom", "Bathroom", "Living room", "Laundry", "Entry", "Office"].map(room) },
      });
      if (url.pathname === "/api/visit") return reply({ state: "report_sent", booking });
      if (url.pathname === "/api/report") return reply({
        state: "awaiting", amount: "$149", booking, deadline: "2099-12-02T18:00:00Z",
        photo_items: [photo], checklist: { rooms: [
          { ...room("Kitchen"), result: "partial", skip_reason: "The oven was hot." },
          { ...room("Office"), result: "skipped", skip_reason: "Door locked." },
        ] },
      });
      return route.abort();
    });
    await page.goto("/owner");
    const inquiries = page.getByText("Website inquiries · 1 open", { exact: true });
    await inquiries.click();
    await page.getByText("Sample inquiry", { exact: true }).click();
    await expect(page.getByText("How much for a deep clean?", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Private estimate ($)", { exact: true })).toHaveValue("");
    await fits(page);
    await inquiries.click();
    const queue = page.getByRole("region", { name: "What needs your attention" });
    await expect(queue.getByText(/7–11 AM ET/)).toBeInViewport();
    await expect(queue.getByRole("button", { name: /Review card-ready request/ })).toBeInViewport();
    const filters = page.getByRole("button", { name: "Filters", exact: true });
    await expect(page.getByLabel("Hide test bookings")).toBeHidden();
    await filters.click();
    await page.getByLabel("Hide test bookings").check();
    await expect(queue.getByText("Alex Sample")).toBeHidden();
    await page.getByLabel("Hide test bookings").uncheck();
    await page.getByRole("button", { name: /^All visits/ }).click();
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("Alex Sample", { exact: true })).toBeVisible();
    await fits(page);

    await page.goto("/cleaner?ct=fixture-only");
    const details = page.locator("summary").filter({ hasText: "Visit details" });
    await expect(details).toBeVisible();
    await expect(page.getByText(/Sample address/)).toBeHidden();
    await expect(page.getByText(/Lock up as agreed and check/)).toBeVisible();
    await expect(page.getByText("Do not photograph:", { exact: true })).toBeVisible();
    await details.click();
    await expect(page.getByText(/Sample address/)).toBeVisible();
    await details.click();
    const kitchen = page.locator("details").filter({ has: page.getByText("Kitchen", { exact: true }) });
    await kitchen.getByRole("radio", { name: "Complete", exact: true }).check();
    await expect(kitchen.getByText("After photo uploaded")).toBeVisible();
    const progress = page.locator(".cleaner-progress");
    await expect(progress.getByText("Checklist not saved")).toBeVisible();
    await page.locator("summary").filter({ has: page.getByText("Office", { exact: true }) }).click();
    const retry = progress.getByRole("button", { name: "Retry" });
    await expect(retry).toBeInViewport({ ratio: 1 });
    await expect.poll(() => progress.evaluate(el => {
      const header = document.querySelector("header")!.getBoundingClientRect();
      return Math.abs(el.getBoundingClientRect().top - header.bottom) < 3;
    })).toBe(true);
    await expect(progress.getByRole("progressbar")).toHaveAttribute("value", "0");
    await retry.click();
    await expect(progress.getByText("All changes saved.")).toBeVisible();
    await expect(progress.getByRole("progressbar")).toHaveAttribute("value", "1");
    await fits(page);
    for (const path of ["/visit?bt=fixture-only#report", "/report?bt=fixture-only"]) {
      await page.goto(path);
      const result = page.getByRole("article", { name: "Kitchen" });
      await expect(result.getByText("Partially complete")).toBeVisible();
      await expect(result.getByText("The oven was hot.")).toBeVisible();
      const image = result.getByRole("button", { name: /Enlarge photo/ });
      await expect(image).toBeVisible();
      await expect(page.getByRole("article", { name: "Office" }).getByText("Door locked.")).toBeVisible();
      await expect(page.getByText(/Review by/)).toContainText("Atlanta time");
      await expect(page.getByRole("button", { name: /Approve & pay.*149/ })).toBeVisible();
      await expect(page.getByRole("button", { name: "Report an issue" })).toBeVisible();
      await fits(page);
    }
    expect(writes).toEqual(["checklist", "checklist"]);
  });
}
