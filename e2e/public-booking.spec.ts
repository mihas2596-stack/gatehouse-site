import { expect, test, type Page } from "@playwright/test";

for (const width of [320, 390, 768, 1440]) {
  test(`public routes fit a ${width}px viewport`, async ({ browser }) => {
    for (const path of ["/", "/services", "/whats-included", "/faq", "/areas", "/quote", "/terms", "/privacy", "/thank-you", "/save-card", "/about", "/gallery", "/contact", "/missing-page"]) {
      // Fresh context per route: reusing one renderer across all full
      // navigations OOM-crashes Chromium in memory-constrained sandboxes.
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(width + 1);
      await context.close();
    }
  });
}

test("owner sign-in clears the header and legal links stay readable on narrow screens", async ({ page }) => {
  for (const width of [320, 390, 430, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/owner");
    const heading = page.getByRole("heading", { name: "Owner view" });
    await expect(heading).toBeVisible();
    const header = await page.locator("header").boundingBox();
    const title = await heading.boundingBox();
    expect(title!.y, `Owner heading at ${width}px`).toBeGreaterThanOrEqual(header!.y + header!.height);
    for (const path of ["/terms", "/privacy"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const clipped = await page.locator("main a").evaluateAll(links => links.flatMap(link => {
        const rects = Array.from(link.getClientRects());
        return rects.some(rect => rect.right > document.documentElement.clientWidth + 1 || rect.left < -1)
          ? [link.textContent?.trim()] : [];
      }));
      expect(clipped, `${path} at ${width}px`).toEqual([]);
    }
  }
});

const adPath = "/quote?service=standard&frequency=onetime";
const visitToken = "fixture-visit";

async function isolateBooking(page: Page, baseURL: string) {
  // Permit the local app and route fixtures only. No analytics, email or payment provider is contacted.
  await page.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL).origin || url.pathname.startsWith("/api/")) return route.abort();
    return route.fallback();
  });
  await page.addInitScript(() => {
    Object.assign(window, { Termly: { getConsentState: () => ({ analytics: true }) } });
  });
  await page.clock.setFixedTime(new Date("2027-01-01T15:00:00Z"));
}

async function fillVisit(page: Page) {
  const fields = {
    "Your name *": "Example Client", "Email *": "client@example.test",
    "Phone *": "7705550100", "Street address *": "123 Example St",
    "City *": "Sugar Hill", "Preferred date *": "2099-12-01",
  };
  for (const [label, value] of Object.entries(fields)) {
    await page.getByLabel(label, { exact: true }).fill(value);
  }
  await page.getByLabel(/I agree to photos/).check();
  await page.getByLabel(/I agree to the Terms/).check();
}

async function countLeads(page: Page) {
  return page.evaluate(() => {
    const { dataLayer } = window as Window & { dataLayer?: { event?: string }[] };
    return dataLayer?.filter(item => item.event === "gh_lead_submit").length ?? 0;
  });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 820, height: 1180 }, { width: 1440, height: 900 }]) {
  test.describe(`booking at ${viewport.width}px`, () => {
    test.use({ viewport });

    for (const [frequency, initialLabel, chosenLabel, chosenPrice] of [
      ["onetime", "One-time", "Every other week", "First visit: $189"],
      ["every2weeks", "Every other week", "One-time", "$219"],
    ] as const) {
      test(`Standard ${frequency} ad preserves a manual choice through refresh and browser Back`, async ({ page, baseURL }) => {
        await isolateBooking(page, baseURL!);
        const path = `/quote?service=standard&frequency=${frequency}`;
        await page.goto(path);
        await page.getByLabel(/ZIP code/).fill("30518");
        await expect(page.getByText(`Standard · ${initialLabel} · Per visit`, { exact: true })).toBeVisible();
        await expect(page.getByRole("group", { name: "How often" })).toBeVisible();
        await page.getByRole("radio", { name: chosenLabel, exact: true }).click();
        await page.getByRole("button", { name: "Choose a date" }).click();
        await page.getByLabel("Your name *", { exact: true }).fill("Example Client");
        await page.reload();
        await expect(page.getByLabel("Your name *", { exact: true })).toHaveValue("Example Client");
        await page.getByRole("button", { name: "Back to price" }).click();
        await expect(page.getByText(chosenPrice, { exact: true })).toBeVisible();

        // A fresh ad click gets the advertised plan without overwriting
        // the earlier entry's manual choice or details.
        await page.goto("/about");
        await page.goto(path);
        await expect(page.getByLabel(/ZIP code/)).toHaveValue("");
        await page.getByLabel(/ZIP code/).fill("30024");
        await expect(page.getByText(`Standard · ${initialLabel} · Per visit`, { exact: true })).toBeVisible();
        await page.goBack();
        await page.goBack();
        await page.reload();
        await expect(page.getByLabel(/ZIP code/)).toHaveValue("30518");
        await expect(page.getByText(`Standard · ${chosenLabel} · Per visit`, { exact: true })).toBeVisible();
        await expect(page.getByText(chosenPrice, { exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
        await page.getByRole("button", { name: "Choose a date" }).click();
        await expect(page.getByLabel("Your name *", { exact: true })).toHaveValue("Example Client");
      });
    }

    test("ordinary homepage entry starts one-time and keeps a keyboard frequency change", async ({ page, baseURL }) => {
      await isolateBooking(page, baseURL!);
      await page.goto("/");
      const start = page.locator("[data-main-cta]").first();
      await expect(start).toHaveAttribute("href", "/quote");
      await start.click();
      const choice = page.getByRole("group", { name: "How often" });
      await expect(choice).toBeVisible();
      const oneTime = page.getByRole("radio", { name: "One-time", exact: true });
      await expect(oneTime).toBeChecked();
      await page.getByLabel(/ZIP code/).fill("30518");
      const price = page.getByText("$219", { exact: true });
      await expect(price).toBeVisible();
      expect((await choice.boundingBox())!.y).toBeLessThan((await price.boundingBox())!.y);
      await oneTime.focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("radio", { name: "Every other week", exact: true })).toBeChecked();
      await expect(page.getByText("First visit: $189", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Choose a date" }).click();
      await page.getByLabel("Your name *", { exact: true }).fill("Example Client");
      await page.reload();
      await expect(page.getByLabel("Your name *", { exact: true })).toHaveValue("Example Client");
      await page.getByRole("button", { name: "Back to price" }).click();
      await expect(page.getByRole("radio", { name: "Every other week", exact: true })).toBeChecked();
      await page.goto("/about");
      await page.goBack();
      await expect(page.getByText("First visit: $189", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
    });

    test("ad quote, editable service, included extras, one request and verified fixture card return", async ({ page, baseURL }) => {
      await isolateBooking(page, baseURL!);
      const requests: Record<string, unknown>[] = [];
      const checkoutTokens: string[] = [];
      let acceptRequest!: () => void;
      const waitForAcceptance = new Promise<void>(resolve => { acceptRequest = resolve; });
      let finishCardLookup!: () => void;
      const waitForCardLookup = new Promise<void>(resolve => { finishCardLookup = resolve; });
      await page.route("**/api/send-contact-email", async route => {
        const order = route.request().postDataJSON();
        requests.push(order);
        await waitForAcceptance;
        await route.fulfill({ json: { ok: true, created: true, bt: visitToken, server_first: order.price } });
      });
      await page.route("**/api/card-status?**", async route => {
        const query = new URL(route.request().url()).searchParams;
        expect(query.get("bt")).toBe(visitToken);
        await waitForCardLookup;
        const saved = query.get("session_id") === "cs_test_fixture";
        await route.fulfill({ json: { ok: true, status: saved ? "saved" : "ready", verified: saved,
          booking: { first: "254", service: "Standard", date: "2099-12-01",
            has_card: saved ? "1" : "0", card_confirmed: saved ? "1" : "0" } } });
      });
      await page.route("**/api/create-checkout-session", async route => {
        const payload = route.request().postDataJSON();
        expect(payload.request_id).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
        checkoutTokens.push(payload.bt);
        const status = checkoutTokens.length === 1 ? "canceled=1" : "saved=1&session_id=cs_test_fixture";
        await route.fulfill({ json: { ok: true, url: `${baseURL}/save-card?${status}&bt=${visitToken}` } });
      });

      await page.goto(adPath);
      await expect(page.getByLabel(/Email|card number/i)).toHaveCount(0);
      await expect(page.getByLabel("Half bathrooms")).toBeVisible();
      const zip = page.getByLabel(/ZIP code/);
      await zip.fill("90210");
      await expect(page.locator("#zip-msg")).toContainText(/don't serve this ZIP/);
      await expect(page.getByRole("button", { name: "Choose a date" })).toHaveCount(0);
      await zip.fill("30518");
      await expect(page.getByText("$219", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Bedrooms")).toHaveValue("3");
      await expect(page.getByLabel("Full bathrooms")).toHaveValue("2");
      const servicePicker = page.getByText(/Change cleaning type/i);
      const priceBox = page.getByRole("region", { name: "Your price" });
      await expect(servicePicker).toBeVisible();
      expect((await servicePicker.boundingBox())!.y).toBeLessThan((await priceBox.boundingBox())!.y);
      await servicePicker.click();
      await expect(page.getByRole("radio", { name: /^Standard Regular upkeep/i })).toBeChecked();
      await expect(page.getByRole("radio", { name: "One-time", exact: true })).toBeChecked();
      await expect(page.getByRole("link", { name: /full room-by-room/i })).toHaveAttribute("href", "/whats-included");
      await expect(page.getByRole("button", { name: /Add extras/i })).toHaveAttribute("aria-expanded", "false");
      await page.getByLabel("Half bathrooms").selectOption("1");
      await expect(page.getByText("$219", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: /Add extras/i }).click();
      await expect(page.getByLabel("Half bathrooms")).toHaveValue("1");
      const oven = page.getByRole("checkbox", { name: /Inside oven/i });
      await expect(oven).not.toBeChecked();
      await oven.check();
      await expect(page.getByText("$254", { exact: true })).toBeVisible();
      await page.getByRole("radio", { name: "Every other week", exact: true }).click();
      await expect(oven).not.toBeChecked();
      await expect(page.getByText("First visit: $189", { exact: true })).toBeVisible();
      await expect(page.getByText(/Then \$189 per visit/)).toBeVisible();
      await expect(page.getByText(/Previous selection: Inside oven/)).toBeVisible();
      await page.getByRole("radio", { name: "One-time", exact: true }).click();
      await expect(oven).not.toBeChecked();
      await page.getByRole("button", { name: "Restore one-time extras" }).click();
      await expect(oven).toBeChecked();
      await expect(page.getByText("$254", { exact: true })).toBeVisible();
      await page.getByRole("radio", { name: "Every other week", exact: true }).click();
      await expect(oven).not.toBeChecked();
      for (const [name, price] of [[/^Deep For a lived-in home/i, "$329"], [/^Move-in.*For an empty home/i, "$369"]] as const) {
        await page.getByRole("radio", { name }).click();
        await expect(page.getByRole("group", { name: "How often" })).toHaveCount(0);
        await expect(page.getByText(`${price}`, { exact: true })).toBeVisible();
        await expect(page.getByText(/Included in your price: inside the oven, fridge, and cabinets/i)).toBeVisible();
        for (const included of [/Inside oven/i, /Inside fridge/i, /Inside cabinets/i]) {
          await expect(page.getByRole("checkbox", { name: included })).toHaveCount(0);
        }
        await expect(page.getByRole("checkbox", { name: /Pets/i })).not.toBeChecked();
        await expect(page.getByLabel(/Interior windows/i)).toHaveValue("0");
      }
      await page.getByRole("radio", { name: /^Standard Regular upkeep/i }).click();
      await page.getByRole("radio", { name: "One-time", exact: true }).click();
      await oven.check();
      const next = page.getByRole("button", { name: "Choose a date" });
      await next.click();
      const send = page.getByRole("button", { name: "Send request", exact: true });
      await expect(send).toHaveAccessibleDescription(/Next: save your card with Stripe\. \$0 charged today\. We’ll email you if we can confirm your requested date\./);
      await expect(page.getByText(/How will your cleaner get in|Add parking or building notes/)).toHaveCount(0);
      await fillVisit(page);
      await page.reload();
      await expect(page.getByLabel("Your name *")).toHaveValue("Example Client");
      await page.getByRole("button", { name: "Back to price" }).click();
      await expect(zip).toHaveValue("30518");
      await expect(page.getByText("$254", { exact: true })).toBeVisible();
      await next.click();
      await expect(page.getByLabel("Street address *")).toHaveValue("123 Example St");
      await expect(page.getByLabel("Preferred date *")).toHaveValue("2099-12-01");
      await expect(page.locator("form")).toContainText("December 1, 2099");
      await expect(page.locator("form")).toContainText("$254");
      await expect(page.locator("form")).toContainText("$0 charged today");
      await page.getByLabel("Preferred date *").scrollIntoViewIfNeeded();
      const renderedDate = await page.getByLabel("Preferred date *").boundingBox();
      expect(renderedDate!.x + renderedDate!.width).toBeLessThanOrEqual(viewport.width + 1);

      await page.getByLabel(/I agree to photos/).check();
      await page.getByLabel(/I agree to the Terms/).check();
      expect(await countLeads(page)).toBe(0);
      await send.click();
      await expect(page.getByRole("button", { name: "Sending..." })).toBeDisabled();
      expect(await countLeads(page)).toBe(0);
      acceptRequest();
      try {
        await expect(page.getByRole("heading", { name: "Request received", exact: true })).toBeVisible();
        await expect(page.getByRole("main")).toContainText(/not confirmed|isn.t confirmed|awaiting confirmation/i);
        await expect(page.getByRole("main")).toContainText("$0");
        await expect(page.getByRole("heading", { name: /checking your card/i })).toHaveCount(0);
        expect(checkoutTokens).toHaveLength(0);
      } finally {
        finishCardLookup();
      }
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ zip: "30518", half_baths: "1", service_key: "standard",
        frequency: "onetime", price: "254", reviewed_price_cents: 25400, date: "2099-12-01", photo_consent: true, terms_consent: true, terms_version: "2026-12-18" });
      expect(requests[0]).not.toHaveProperty("entry_method");
      expect(await countLeads(page)).toBe(1);
      expect(checkoutTokens).toHaveLength(0);
      await page.goBack();
      await expect(page.getByRole("heading", { name: "Your submitted request" })).toBeVisible();
      await expect(page.getByRole("definition").filter({ hasText: "123 Example St" })).toBeVisible();
      await expect(send).toHaveCount(0);
      await page.getByRole("link", { name: "Return to your request" }).click();
      await expect(page.getByRole("heading", { name: "Request received", exact: true })).toBeVisible();
      expect(await countLeads(page)).toBe(1);

      await page.getByRole("button", { name: "Save my card with Stripe" }).click();
      await expect(page.getByRole("status")).toContainText(/Card entry was cancelled/);
      await page.getByRole("button", { name: "Add card", exact: true }).click();
      await expect(page.getByText("Card saved. $0 charged today.")).toBeVisible();
      await expect(page.getByRole("link", { name: "Your visit", exact: true })).toHaveAttribute("href", /visit\?bt=fixture-visit/);
      expect(checkoutTokens).toEqual([visitToken, visitToken]);
      expect(requests).toHaveLength(1);
      expect(await countLeads(page)).toBe(0);
    });
  });
}

test("retry after a lost booking response reuses its request ID and emits no new conversion", async ({ page, baseURL }) => {
  await isolateBooking(page, baseURL!);
  const ids: string[] = [];
  await page.route("**/api/send-contact-email", async route => {
    ids.push(route.request().postDataJSON().request_id);
    if (ids.length === 1) return route.abort("connectionreset");
    return route.fulfill({ json: { ok: true, created: false, bt: visitToken, server_first: "219" } });
  });
  await page.route("**/api/card-status?**", route => route.fulfill({ json: { ok: true, booking: { has_card: "0" } } }));
  await page.goto(adPath);
  await page.getByLabel(/ZIP code/).fill("30518");
  await page.getByRole("button", { name: "Choose a date" }).click();
  await fillVisit(page);
  const send = page.getByRole("button", { name: "Send request", exact: true });
  await send.click();
  await expect(page.locator("form [role=alert]").last()).not.toBeEmpty();
  expect(await countLeads(page)).toBe(0);
  await send.click();
  await expect(page.getByRole("heading", { name: "Request received", exact: true })).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(await countLeads(page)).toBe(0);
});
