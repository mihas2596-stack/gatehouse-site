import { expect, test, type Page } from "@playwright/test";
import type { DispatchInfo } from "../src/components/CleanerDispatch";

test.use({ serviceWorkers: "block" });

async function job(page: Page, baseURL: string, confirmed = true, conflict = false) {
  const origin = new URL(baseURL).origin;
  const writes: string[] = [];
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const dispatch: DispatchInfo = { version: "v0", answer: null, access: null, late: false, today: true };
  await page.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname !== "/api/cleaner") {
      return url.pathname.startsWith("/api/") || req.method() !== "GET" ? route.abort() : route.continue();
    }
    if (req.method() === "GET") return route.fulfill({ json: {
      ok: true, confirmed, editable: confirmed, dispatch,
      visit: { date: today, window: "midday", client_first_name: "Sam", client_phone: "7705550100",
        address: "123 Sample Street", entry: { method: "home" } },
      checklist: { free_cancellation: true, rooms: [] }, photos: [], report_status: "none",
    } });
    const { action, version, choice } = req.postDataJSON();
    writes.push(action + ":" + choice);
    if (action !== "job_update" || version !== dispatch.version) return route.abort();
    if (conflict) return route.fulfill({ status: 409, json: { ok: false, error: "schedule_conflict" } });
    dispatch.version = "v" + writes.length;
    dispatch.answer = choice === "decline" ? "declined" : "accepted";
    if (choice === "late") dispatch.late = true;
    if (choice === "entry_confirmed") dispatch.access = "confirmed";
    if (choice === "unreachable" || choice === "cancel_requested") dispatch.access = choice;
    return route.fulfill({ json: { ok: true, dispatch } });
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  return { button, writes };
}

test("an entry update can recover from no answer, while a client cancellation is only a request", async ({ page, baseURL }) => {
  const { button, writes } = await job(page, baseURL!);
  await page.goto("/cleaner?ct=fixture-dispatch");
  await expect(button("Accept job")).toBeEnabled();
  for (const width of [320, 390, 430, 820, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Accept job").click();
  await expect(page.getByText("Job accepted.", { exact: true })).toBeVisible();
  await button("Can’t reach client").click();
  await expect(page.getByText(/You couldn’t reach the client/)).toBeVisible();
  await expect(button("Start cleaning")).toHaveCount(0);
  await button("Entry confirmed").click();
  await expect(button("Start cleaning")).toBeEnabled();
  await button("Running late").click();
  await expect(page.getByText(/Delay recorded/)).toBeVisible();
  await button("Client cancelled").click();
  await button("Go back").click();
  await button("Client cancelled").click();
  await button("Send for review").click();
  await expect(page.getByRole("heading", { name: "Cancellation requested" })).toBeVisible();
  await expect(button("Start cleaning")).toHaveCount(0);
  expect(writes).toEqual(["job_update:accept", "job_update:unreachable", "job_update:entry_confirmed", "job_update:late", "job_update:cancel_requested"]);
});

test("an offer can be declined, but a preview cannot reply or report a delay", async ({ page, baseURL }) => {
  const { button, writes } = await job(page, baseURL!, false);
  await page.goto("/cleaner?ct=fixture-dispatch&pv=1");
  await expect(page.getByText(/Preview only/)).toBeVisible();
  await expect(button("Accept job")).toHaveCount(0);
  await expect(button("Decline job")).toHaveCount(0);
  await page.goto("/cleaner?ct=fixture-dispatch");
  await expect(button("Running late")).toHaveCount(0);
  await expect(button("Entry confirmed")).toHaveCount(0);
  await button("Decline job").click();
  await button("Yes, decline").click();
  await expect(page.getByRole("heading", { name: "Job declined" })).toBeVisible();
  await expect(page.getByText(/123 Sample Street/)).toHaveCount(0);
  expect(writes).toEqual(["job_update:decline"]);
});

test("a conflicting job is not shown as accepted", async ({ page, baseURL }) => {
  const { button, writes } = await job(page, baseURL!, false, true);
  await page.goto("/cleaner?ct=fixture-dispatch");
  await button("Accept job").click();
  await expect(page.getByText(/overlaps another job/)).toBeVisible();
  await expect(button("Accept job")).toBeEnabled();
  expect(writes).toEqual(["job_update:accept"]);
});
