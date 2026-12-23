import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const [width, height] of [[320, 640], [390, 844], [430, 932], [820, 1180], [1440, 900]]) {
  test(`customer schedule, room review and read-only preview at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const booking = { first: "$149.00", confirmed_date: today, date: today, window: "morning", service: "Standard cleaning" };
    const base = { ok: true, booking, has_card: true, card_confirmed: true };
    let visit: Record<string, unknown> = {
      ...base, state: "confirmed", proposed_date: "2099-06-10", proposed_pending: true,
      entry_available: true, entry: { method: "home", has_secret: false, note: "" },
      cleaner: { name: "Alex" },
    };
    let report: Record<string, unknown> = {
      ok: true, state: "awaiting", booking, amount: "$149.00", photo_items: [],
      report_window_ends: "2099-06-10T16:00:00Z", deadline: "2099-06-10T16:00:00Z",
      charge_timer_blocked: true, charge_timer_block_reason: "issue_ever",
      checklist: { rooms: [
        { name: "Kitchen", items: [], result: "complete" },
        { name: "Bathroom", items: [], result: "partial", skip_reason: "Shower unavailable." },
      ] },
    };
    let offline = false;
    const writes: string[] = [];
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.method() !== "GET") {
        if (["/api/visit", "/api/report"].includes(url.pathname)) writes.push(url.pathname);
        return route.abort();
      }
      if (url.pathname === "/api/visit" || url.pathname === "/api/report") {
        if (offline) return route.fulfill({ status: 503, json: { ok: false } });
        return route.fulfill({ json: url.pathname === "/api/visit" ? visit : report });
      }
      return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
    });
    await page.setViewportSize({ width, height });
    await page.goto("/visit?bt=fixture-visit");
    const confirmed = page.getByRole("region", { name: "Confirmed visit details" });
    await expect(confirmed).toContainText("No payment due now.");
    const change = page.getByText(/Requested change:/);
    await expect(change).toBeVisible();
    expect((await change.boundingBox())!.y).toBeLessThan((await confirmed.boundingBox())!.y);
    await expect(page.getByText(/This stays scheduled/)).toBeVisible();
    await expect(page.getByText(/You’ll be home to let your cleaner in/)).toBeVisible();
    await fits(page);
    await page.getByText("Visit progress", { exact: true }).click();
    const current = page.locator('ol[aria-label="Your booking journey"] [aria-current="step"]');
    await expect(current).toContainText("Confirmed visit");
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    offline = true;
    await refresh.click();
    await expect(page.getByText(/Couldn't refresh your visit/)).toBeVisible();
    await expect(confirmed).toBeVisible();
    offline = false;
    visit = { ...base, state: "confirmed", cleaning_started: true, schedule_locked: true };
    await refresh.click();
    await expect(page.getByRole("heading", { name: "Cleaning in progress" })).toBeVisible();
    await expect(current).toContainText("Cleaning");
    await expect(change).toHaveCount(0);
    await expect(page.getByText(/Couldn't refresh your visit/)).toHaveCount(0);
    await fits(page);

    visit = { ...base, booking: { ...booking, confirmed_date: "2025-01-05" }, state: "date_passed",
      proposed_date: "2099-06-10", proposed_pending: true };
    await refresh.click();
    await expect(page.getByRole("heading", { name: "New date requested" })).toBeVisible();
    await expect(page.getByText(/The new date isn’t booked yet/)).toBeVisible();
    await expect(page.getByText(/This stays scheduled/)).toHaveCount(0);
    await expect(page.getByText(/This visit date has passed/)).toBeVisible();

    visit = { ...base, state: "report_sent" };
    for (const path of ["/visit?bt=fixture-report#report", "/report?bt=fixture-report"]) {
      await page.goto(path);
      const overview = page.getByRole("group", { name: "Room overview" });
      await expect(overview).toContainText("1 of 2 rooms marked complete");
      await expect(page.getByText(/Automatic payment is disabled for this visit/)).toBeVisible();
      await expect(page.getByText(/next scheduled billing time/)).toHaveCount(0);
      await overview.getByRole("button", { name: "View Bathroom" }).click();
      await expect(page.getByRole("article", { name: "Bathroom" }).locator("..")).toBeFocused();
      await expect(page.getByText("Shower unavailable.", { exact: true })).toBeInViewport();
      await expect(page.getByRole("button", { name: /Approve & pay.*149/i })).toBeVisible();
      await expect(page.getByRole("button", { name: "Report an issue" })).toBeVisible();
      await fits(page);
    }
    offline = true;
    await refresh.click();
    await expect(page.getByText(/Couldn't refresh your report/)).toBeVisible();
    offline = false;
    report = { ...report, charge_timer_blocked: false, charge_timer_block_reason: null };
    await refresh.click();
    await expect(page.getByText(/next scheduled billing time/)).toBeVisible();
    await expect(page.getByText(/Couldn't refresh your report/)).toHaveCount(0);

    visit = { ...base, preview: true, state: "issue_open" };
    report = { ...report, preview: true, state: "issue_open",
      issue_decision: { decision: "payment_requested", resolution: "We reviewed your message." } };
    for (const path of ["/visit?bt=fixture-preview#report", "/report?bt=fixture-preview"]) {
      await page.goto(path);
      await expect(page.getByText(/We reviewed your message/)).toBeVisible();
      await expect(page.getByText(/Preview — actions are disabled/)).toHaveCount(1);
      await expect(page.getByRole("button", { name: /approve|resolve issue|report an issue/i })).toHaveCount(0);
      await fits(page);
    }
    expect(writes).toEqual([]);
  });
}

for (const path of ["/visit?bt=fixture-delay#report", "/report?bt=fixture-delay"]) {
  test(`a late refresh cannot undo an acknowledged issue on ${path.split("?")[0]}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const origin = new URL(baseURL!).origin;
    const booking = { confirmed_date: "2025-01-05", date: "2025-01-05", first: "$149" };
    const report = { ok: true, booking, amount: "$149", state: "awaiting",
      checklist: { rooms: [{ name: "Kitchen", result: "complete", items: [] }] }, photo_items: [] };
    let posted = 0;
    let mode = "online";
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let held = false;
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/report") {
        if (route.request().method() === "POST") {
          expect(route.request().postDataJSON().action).toBe("issue");
          posted++;
          return route.fulfill({ json: { ...report, state: "issue_open", charge_timer_blocked: true } });
        }
        if (mode === "offline") return route.fulfill({ status: 503, json: { ok: false } });
        if (mode === "wait") {
          held = true;
          await hold;
        }
        return route.fulfill({ json: report });
      }
      if (route.request().method() !== "GET") return route.abort();
      if (url.pathname === "/api/visit") return route.fulfill({ json: {
        ok: true, booking, state: posted ? "issue_open" : "report_sent",
      } });
      return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
    });
    await page.goto(path);
    const open = page.getByRole("button", { name: "Report an issue" });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await expect(open).toBeVisible();
    mode = "offline";
    await refresh.click();
    const stale = page.getByText(/Couldn't refresh your report/);
    await expect(stale).toBeVisible();
    mode = "wait";
    await refresh.click();
    await expect.poll(() => held).toBe(true);
    await open.click();
    await page.getByLabel("Which room?").selectOption("Kitchen");
    await page.getByLabel("What isn't right?").fill("Please review the counter.");
    await page.getByRole("button", { name: /Send.*pause payment/ }).click();
    const received = page.getByText(/Automatic payment is paused for this visit|Your payment is paused/);
    await expect(received).toBeVisible();
    await expect(stale).toHaveCount(0);
    const done = page.waitForResponse(response => new URL(response.url()).pathname === "/api/report" && response.request().method() === "GET");
    release();
    await (await done).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(received).toBeVisible();
    await expect(open).toHaveCount(0);
    expect(posted).toBe(1);
  });
}
