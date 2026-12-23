import { expect, test, type Page } from "@playwright/test";

const visit = {
  id: "8d443b5a-d715-48f6-9ecc-38866c73efed", booking_id: "fixture-booking",
  client_name: "Taylor Sample", client_email: "taylor@example.test", client_phone: "4045550100",
  visit_date: "2099-12-01", service: "Standard cleaning", window: "09:00–11:00",
  address: "123 Sample Road, Suwanee, GA 30024", amount_cents: 14900,
  status: "requested", report_status: "none", owner_notification: "sent", card_confirmed: true,
  entry_agreed: true, is_test: true, checklist: { rooms: [] },
};
const cleanerUrl = "https://example.test/cleaner?ct=fixture-only";
const fits = async (page: Page) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
};

for (const width of [320, 390, 430, 820, 1440]) {
  test(`one-step owner assignment, private link and client instructions at ${width}px`, async ({ page, baseURL, context }) => {
    const origin = new URL(baseURL!).origin;
    let confirmed = false;
    const actions: string[] = [];
    await page.setViewportSize({ width, height: 844 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await page.addInitScript(() => {
      sessionStorage.setItem("gh_owner_session", "fixture-owner");
      Object.assign(window, { Termly: { getConsentState: () => ({ analytics: false }) } });
    });
    await page.route(/^https?:\/\//, route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const reply = (data: object) => route.fulfill({ json: { ok: true, ...data } });
      if (url.pathname === "/api/booking-action") {
        const { action } = route.request().postDataJSON();
        if (action === "status") return reply({ state: "requested", payment_method: "saved" });
        actions.push(action);
        if (action === "assign_confirm") {
          confirmed = true;
          return reply({ url: cleanerUrl, email_sent: true });
        }
        if (action === "get_cleaner_link") return reply({ url: cleanerUrl });
      }
      if (url.pathname === "/api/owner") {
        const row = confirmed ? {
          ...visit, status: "confirmed", visit_confirmed: true, cleaner_name: "Sam", cleaner_id: "sam",
          cleaner_link_issued: true, cleaner_link_active: true, cleaner_link_reusable: true,
          confirmation_email: "sent", cleaner_link_expires: "2099-12-02T12:00:00Z",
        } : visit;
        switch (url.searchParams.get("view")) {
          case "list": return reply({ visits: [row], next_offset: null });
          case "detail": return reply({ visit: row, photos: [], events: [] });
          case "roster": return reply({ cleaners: [{ id: "sam", name: "Sam", active: true }] });
        }
      }
      if (url.pathname === "/api/visit") return reply({
        state: confirmed ? "confirmed" : "awaiting_confirmation", entry_available: confirmed,
        booking: { service: visit.service, first: "$149", window: visit.window,
          ...(confirmed ? { confirmed_date: visit.visit_date } : { requested_date: visit.visit_date }) },
        cleaner: confirmed ? { name: "Sam" } : null, rooms: ["Kitchen", "Living room", "Bedroom"],
        card_confirmed: true, has_card: true, card_brand: "Visa", card_last4: "4242",
      });
      return route.abort();
    });
    await page.goto("/visit?bt=fixture-customer");
    await expect(page.getByText("Next step is ours.")).toBeVisible();
    await fits(page);
    await page.goto("/owner?visit=" + visit.id);
    await expect(page.getByText("Service address", { exact: true })).toBeVisible();
    await expect(page.locator("#block-summary").getByText(visit.address)).toBeInViewport();
    await expect(page.locator("#owner-action-queue")).toBeHidden();
    await expect(page.getByText("Accept request for scheduling", { exact: true })).toBeHidden();
    await expect(page.locator("#block-payment")).toBeHidden();
    await expect(page.getByText("See My Price", { exact: true })).toBeHidden();
    await page.getByLabel("Cleaner", { exact: true }).selectOption("sam");
    await page.getByLabel("Arrival start").fill("09:00");
    await page.getByLabel("Arrival end").fill("11:00");
    await fits(page);
    await page.getByRole("button", { name: "Assign & confirm visit" }).click();
    const copy = page.getByRole("button", { name: /Copy cleaner link/ });
    await expect(copy).toBeVisible();
    await expect(page.getByText("Next: Send the cleaner link if you haven’t already")).toBeVisible();
    await expect(page.getByText("Copy the link and send it privately to Sam. Gatehouse doesn’t send it automatically.")).toBeVisible();
    await expect(page.getByLabel("Cleaner link (full URL)")).toBeHidden();
    await copy.click();
    await expect(page.getByText("Cleaner link copied.")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(cleanerUrl);
    await expect(page.getByText(/Not opened yet/)).toBeVisible();
    expect(actions).toEqual(["assign_confirm", "get_cleaner_link"]);
    await fits(page);
    await page.goto("/visit?bt=fixture-customer");
    const details = page.getByRole("region", { name: "Confirmed visit details" });
    await expect(details.getByText("Sam")).toBeVisible();
    await expect(details.getByText("$149")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add entry instructions" })).toBeInViewport();
    await expect(page.locator("#v-entry-note")).toBeHidden();
    await fits(page);
    await page.getByText("Add a note for your cleaner").click();
    await expect(page.locator("#v-entry-note")).toBeVisible();
    await page.getByText("Photo preferences").click();
    await expect(page.locator("#v-zones")).toBeVisible();
    await page.getByText("Need a different date?").click();
    await expect(page.getByLabel("Propose a new date")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel options…" })).toBeVisible();
    await fits(page);
  });
}
