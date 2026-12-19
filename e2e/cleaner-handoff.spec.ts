import { expect, test, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const visit = {
  service: "Standard cleaning", date: today, window: "midday", address: "123 Sample Street, Sugar Hill",
  client_name: "Sam", client_phone: "7705550100", entry: { method: "home", note: "Ring the bell." },
  no_photo_zones: "Office",
};
const rooms = [
  { name: "Kitchen", items: [{ label: "Wipe counters", done: true }], result: "complete", no_photos: true },
  { name: "Office", items: [{ label: "Dust the desk", done: true }], result: "complete" },
];
const base = {
  ok: true, confirmed: true, editable: true, report_status: "draft", photos: [],
  visit, checklist: { rooms, free_cancellation: true },
};

async function fits(page: Page) {
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= innerWidth)).toBe(true);
}

for (const [width, height] of [[320, 640], [390, 844], [430, 932], [820, 1180], [1440, 900]]) {
  test(`cleaner sees customer changes, owner replies and return tasks at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.clock.install();
    await page.setViewportSize({ width, height });
    let job: Record<string, unknown> = base;
    const writes: string[] = [];
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/cleaner") {
        if (route.request().method() === "GET") return route.fulfill({ json: job });
        const { action, room, concern_id, kind, note } = route.request().postDataJSON();
        writes.push(action);
        if (action !== "contact_gatehouse") return route.abort();
        job = { ...base, checklist: { ...working, concerns: [{ id: concern_id, room, kind, note }] } };
        return route.fulfill({ json: { ok: true, owner_emailed: false } });
      }
      return url.pathname.startsWith("/api/") || route.request().method() !== "GET" ? route.abort() : route.continue();
    });
    const working = { ...base.checklist, started_at: new Date().toISOString() };
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await page.goto("/cleaner?ct=fixture-job");
    const call = page.getByRole("link", { name: "Call client Sam", exact: true });
    await expect(call).toHaveAttribute("href", "tel:+17705550100");
    await expect(call).toBeInViewport();
    await expect(page.getByText(/Call the client 60–90 minutes/)).toBeVisible();
    await expect(page.getByText(/Client will be home/)).toBeVisible();
    await fits(page);
    job = { ...base, visit: { ...visit, entry: { method: "someone", note: "Meet at the front door." } } };
    await page.clock.fastForward(46_000);
    await expect(page.getByText("Someone else will meet you.")).toBeVisible();
    await expect(page.getByText(/Client will be home/)).toHaveCount(0);

    job = { ...base, checklist: working };
    await refresh.click();
    const kitchen = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: "Kitchen" }) }).last();
    await kitchen.getByRole("button", { name: "Contact Gatehouse" }).click();
    await kitchen.getByLabel("Message to Gatehouse").fill("Please check the cabinet.");
    await kitchen.getByRole("button", { name: "Send to owner" }).click();
    await expect(page.getByText(/email to Gatehouse didn’t go through/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Waiting for Gatehouse", exact: true })).toBeDisabled();
    await expect(kitchen.getByRole("button", { name: "Contact Gatehouse" })).toBeEnabled();
    await fits(page);
    const saved = job.checklist as { concerns: Array<Record<string, unknown>> };
    job = { ...base, checklist: { ...working, concerns: [{ ...saved.concerns[0], decision: "Leave the cabinet closed." }] } };
    await page.clock.fastForward(46_000);
    await page.getByRole("button", { name: "View reply — Kitchen" }).click();
    await expect(kitchen.getByText("Leave the cabinet closed.")).toBeVisible();
    await expect(page.getByText(/email to Gatehouse didn’t go through/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Finish & send report" })).toBeEnabled();

    job = { ...base, report_status: "returned", checklist: { ...working, correction: { room: "Office", task: "Wipe the desk." } } };
    await page.goto("/cleaner?ct=fixture-return");
    await page.getByRole("button", { name: "Open correction — Office" }).click();
    await expect(page.getByText("No photos in this room.", { exact: true })).toBeVisible();
    await fits(page);
    await page.goto("/cleaner?ct=fixture-return&pv=1");
    await expect(page.getByText(/Preview only/)).toBeVisible();
    await expect(page.getByRole("radio", { name: "Complete", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Finish & send report" })).toBeDisabled();
    expect(writes).toEqual(["contact_gatehouse"]);
  });
}

test("a failed photo stays retryable without hiding the owner's reply", async ({ page, baseURL }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 844 });
  const origin = new URL(baseURL!).origin;
  const writes: string[] = [];
  let decision = "";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/cleaner") {
      if (route.request().method() === "POST") {
        writes.push(route.request().postDataJSON().action);
        return route.fulfill({ status: 503, json: { ok: false } });
      }
      return route.fulfill({ json: { ...base, checklist: {
        // The exclusion must match a listed room; unknown zones deliberately block every photo.
        rooms: [{ ...rooms[0], no_photos: false }, rooms[1]], started_at: new Date().toISOString(),
        concerns: [{ id: "test-decision", room: "Kitchen", note: "Check cabinet.", kind: "damage", decision }],
      } } });
    }
    return url.pathname.startsWith("/api/") || route.request().method() !== "GET" ? route.abort() : route.continue();
  });
  await page.goto("/cleaner?ct=fixture-photo");
  await expect(page.getByRole("button", { name: "Awaiting reply — Kitchen" })).toBeVisible();
  await expect(page.locator("details.scroll-mt-24").filter({ hasText: "Office" }).locator('input[type="file"]')).toHaveCount(0);
  await expect(page.getByLabel("Gallery (after)")).toHaveCount(1);
  const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  await page.getByLabel("Gallery (after)").setInputFiles({ name: "room.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeEnabled();
  decision = "Leave the cabinet closed.";
  await page.clock.fastForward(46_000);
  await expect(page.getByText(decision, { exact: true })).toBeVisible();
  await expect(retry).toBeEnabled();
  await expect(page.getByRole("button", { name: "Review failed photos" })).toBeDisabled();
  expect(writes).toEqual(["photo_sign"]);
});

test("a slow service-day refresh completes before the next background request", async ({ page, baseURL }) => {
  await page.clock.install();
  const origin = new URL(baseURL!).origin;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== "GET") return route.abort();
    if (url.pathname === "/api/visit") {
      const started = ++reads > 1;
      if (started) await gate;
      return route.fulfill({ json: { ok: true, state: "confirmed", booking: { confirmed_date: today, window: "morning" },
        cleaning_started: started, schedule_locked: started } });
    }
    return url.pathname.startsWith("/api/") ? route.abort() : route.continue();
  });
  await page.goto("/visit?bt=fixture-slow");
  await expect(page.getByRole("heading", { name: "Visit confirmed" })).toBeVisible();
  const initial = reads;
  await page.clock.fastForward(46_000);
  await expect.poll(() => reads).toBe(initial + 1);
  await page.clock.fastForward(46_000);
  release();
  await expect(page.getByRole("heading", { name: "Cleaning in progress" })).toBeVisible();
  expect(reads).toBe(initial + 1);
});
