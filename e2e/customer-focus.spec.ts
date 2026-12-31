import { test, expect } from "@playwright/test";

test.use({ serviceWorkers: "block" });

for (const [width, height] of [[320, 640], [390, 844], [430, 932], [820, 1180], [1440, 900]]) {
  test(`compact footer and contact links at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === origin && route.request().method() === "GET" && !url.pathname.startsWith("/api/")
        ? route.continue() : route.abort();
    });
    await page.setViewportSize({ width, height });
    const footer = page.getByRole("contentinfo");
    const toggle = footer.getByRole("button", { name: "Site links" });
    const links = footer.locator("#footer-links");
    const contacts = ["tel:+17705258599", "mailto:hello@gatehousehomecleaning.com", "/privacy", "/terms"];
    const checkLinks = async (expected: string[]) => {
      const visible = footer.locator("a:visible");
      await expect(visible).toHaveCount(expected.length);
      const rendered = await visible.evaluateAll(nodes => nodes.map(node => {
        const { left, right, height } = node.getBoundingClientRect();
        return { to: node.getAttribute("href"), left, right, height };
      }));
      expect(rendered.map(item => item.to).sort()).toEqual([...expected].sort());
      for (const item of rendered) {
        expect(item.left).toBeGreaterThanOrEqual(0);
        expect(item.right).toBeLessThanOrEqual(width);
        expect(item.height).toBeGreaterThanOrEqual(44);
      }
      expect(await footer.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    };

    await page.goto("/");
    await expect(footer).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await expect(footer.locator(".mobile-cta-space")).toBeHidden();
    const homeHeight = (await footer.boundingBox())!.height;
    console.log(`Home footer at ${width}px: ${homeHeight}px`);
    expect(homeHeight).toBeLessThanOrEqual(width < 768 ? 150 : 116);
    if (width < 768) {
      await checkLinks(contacts);
      await expect(links).toBeHidden();
      await toggle.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    } else {
      await expect(toggle).toBeHidden();
    }
    await checkLinks([...contacts, "/about", "/services", "/areas", "/contact", "/whats-included", "/faq"]);
    await links.locator('a[href="/faq"]').click();
    await expect(page).toHaveURL(/\/faq$/);
    if (width < 768) {
      const bar = page.locator('nav[aria-label="Quick action"]');
      const spacer = footer.locator(".mobile-cta-space");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // At the top of FAQ, the inline quote action is below the fold.
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(bar).toBeVisible();
      await expect(spacer).toBeVisible();
      expect((await spacer.boundingBox())!.height).toBeGreaterThanOrEqual((await bar.boundingBox())!.height);
      expect(await page.locator("main").evaluate(el => getComputedStyle(el).paddingBottom)).toBe("0px");
      await toggle.click();
      await expect(links).toBeVisible();
      await toggle.click();
      await expect(links).toBeHidden();
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      // The inline action takes over at the end of FAQ. No duplicate button or empty strip.
      await expect(page.locator("main [data-main-cta]")).toBeInViewport();
      await expect(bar).toHaveCount(0);
      await expect(spacer).toBeHidden();
      await expect(footer.locator('a[href="/terms"]')).toBeInViewport({ ratio: 1 });
      await expect(footer.locator('a[href="/privacy"]')).toBeInViewport({ ratio: 1 });
      const blocked = await footer.locator("a:visible").evaluateAll(anchors => anchors.some(a => {
        const rect = a.getBoundingClientRect();
        return !a.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }));
      expect(blocked).toBe(false);
    }

    await page.goto("/quote");
    await expect(footer.locator("button, .mobile-cta-space")).toHaveCount(0);
    await checkLinks(contacts);
    expect((await footer.boundingBox())!.height).toBeLessThanOrEqual(width < 768 ? 104 : 64);
  });

  test(`customer actions and disclosures at ${width}px`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === origin && route.request().method() === "GET" && !url.pathname.startsWith("/api/")
        ? route.continue() : route.abort();
    });
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const quick = page.locator('nav[aria-label="Quick action"]');
    await expect(quick).toHaveCount(0);
    const price = page.locator(".hero-section a[data-main-cta]");
    await expect(price).toBeInViewport({ ratio: 1 });
    await expect(page.locator('header a[href="/quote"]:visible')).toHaveCount(0);
    await expect(page.locator("#when-you-pay")).toContainText("24 hours");
    const preview = page.locator("#work-photo");
    const sample = preview.getByRole("link", { name: "See a sample photo report" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("before you pay.");
    await expect(preview.getByText("After cleaning · Bedroom", { exact: true })).toBeVisible();
    await expect(preview.getByRole("img", { name: /Sunlit bedroom with a made bed/ })).toBeVisible();
    await expect(preview.getByRole("link", { name: "Our Work" })).toHaveAttribute("href", "/gallery");
    await expect(preview.getByRole("listitem")).toHaveCount(0);
    await expect(sample).toHaveAttribute("aria-expanded", "false");
    await expect(sample).toHaveText(/Sample photo report/);
    await preview.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const card = (await preview.boundingBox())!;
    const action = (await price.boundingBox())!;
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.x + card.width).toBeLessThanOrEqual(width);
    if (width < 768) expect(card.y).toBeGreaterThan(action.y + action.height);
    else expect(card.x).toBeGreaterThan(action.x + action.width);
    if (width >= 390) await expect(preview).toBeInViewport({ ratio: 0.99 });
    await sample.click();
    await expect(page.getByText("SAMPLE — DEMO ONLY")).toBeVisible();
    await expect(page.locator("#home-sample-report")).toBeFocused();
    await expect(page.getByText("SAMPLE — DEMO ONLY")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Hide sample report" })).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Hide sample report" }).click();
    await expect(sample).toBeFocused();
    await expect(sample).toHaveAttribute("aria-expanded", "false");
    const owner = page.locator('section[aria-labelledby="meet-nick"]');
    const payment = (await page.locator("#when-you-pay").boundingBox())!;
    const lastPrice = (await page.locator("main a[data-main-cta]").last().boundingBox())!;
    if (width < 1024) {
      await expect(owner).toBeHidden();
      const ask = page.getByRole("button", { name: "Questions? Contact the owner", exact: true });
      const portrait = ask.locator("img");
      await expect(portrait).toBeVisible();
      await portrait.evaluate((img: HTMLImageElement) => img.decode());
      const profile = (await ask.boundingBox())!;
      const firstPrice = (await price.boundingBox())!;
      expect(profile.y).toBeGreaterThanOrEqual(firstPrice.y + firstPrice.height);
      expect(profile.y + profile.height).toBeLessThanOrEqual(payment.y);
      expect(lastPrice.y).toBeGreaterThanOrEqual(payment.y + payment.height);
      const areas = (await page.getByRole("link", { name: "Check our service area" }).boundingBox())!;
      if (width < 768) expect(areas.y).toBeGreaterThanOrEqual(lastPrice.y + lastPrice.height);
      else expect(areas.x).toBeGreaterThanOrEqual(lastPrice.x + lastPrice.width);
      const footer = page.getByRole("contentinfo");
      await expect(footer.locator("a[href^='mailto:']")).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
      if (width < 768) await footer.getByRole("button", { name: "Site links" }).click();
      await footer.getByRole("link", { name: "About Gatehouse" }).click();
    } else {
      await page.getByRole("img", { name: "Nick, owner of Gatehouse Home Cleaning" }).evaluate((img: HTMLImageElement) => img.decode());
      const profile = (await owner.boundingBox())!;
      expect(profile.y).toBeGreaterThanOrEqual(payment.y + payment.height);
      expect(lastPrice.y).toBeGreaterThanOrEqual(profile.y + profile.height);
      await expect(owner.getByRole("link", { name: "Email Nick" })).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
      await owner.getByRole("link", { name: "About Gatehouse" }).click();
    }
    await expect(page).toHaveURL(/\/about$/);
    await expect(page.getByRole("img", { name: "Nick, founder of Gatehouse Home Cleaning" })).toBeInViewport({ ratio: 0.98 });
    const directEmail = page.locator("main").getByRole("link", { name: "hello@gatehousehomecleaning.com" });
    await expect(directEmail).toBeInViewport({ ratio: 1 });
    await expect(directEmail).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
    await page.getByRole("link", { name: "View a sample photo report" }).click();
    await expect(page.getByText("SAMPLE — DEMO ONLY")).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Close sample report" }).click();
    await expect(sample).toBeFocused();
    await page.locator("#when-you-pay").getByRole("link", { name: "How free re-cleans work" }).click();
    await expect(page.locator("#reclean")).toHaveAttribute("data-state", "open");
    await expect(page.locator("#reclean").getByText(/we’ll re-clean that area for free within/)).toBeInViewport();
    await page.goto("/");
    await price.click();
    await page.locator("#q-zip").fill("30024");
    const extras = page.getByRole("button", { name: /Add extras/ });
    await expect(extras).toHaveAttribute("aria-expanded", "false");
    await page.locator("#q-bed").selectOption("2");
    const full = (await page.locator("#q-fullba").boundingBox())!;
    const half = (await page.locator("#q-halfba").boundingBox())!;
    expect(half.y).toBeCloseTo(full.y, 0);
    expect(half.x).toBeGreaterThanOrEqual(full.x + full.width);
    await expect(page.getByText("$149", { exact: true })).toBeVisible();
    await page.locator("#q-halfba").selectOption("1");
    await expect(page.getByText("$149", { exact: true })).toBeVisible();
    const next = page.getByRole("button", { name: "Choose a date" });
    await expect(next).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const box = (await next.boundingBox())!;
    const above = (await extras.boundingBox())!;
    expect(above.y + above.height).toBeLessThanOrEqual(box.y);
    console.log(`Quote at ${width}px, date action ends at ${Math.ceil(box.y + box.height)}px`);
    if (width >= 390) await expect(next).toBeInViewport({ ratio: 1 });
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "Your visit" })).toBeFocused();
    await expect(page.getByText(/confirm availability by email/)).toBeInViewport();
    await expect(page.getByRole("button", { name: "Back to price" })).toBeInViewport();
    await expect(page.locator("#b-date")).toBeInViewport();
    await expect(page.getByText(/next scheduled billing time/)).toBeVisible();
    await expect(page.getByText(/cancel for free any time before cleaning starts/).first()).toBeVisible();
    await expect(page.locator('aside[aria-labelledby="request-heading"]')).toContainText("1 half bathroom");
    await expect(page.locator("#b-terms")).not.toBeChecked();
    await expect(page.locator("#b-photo")).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Send request" })).toHaveCount(1);
    await page.getByRole("button", { name: "Back to price" }).click();
    await expect(page.locator("#q-zip")).toHaveValue("30024");
    await expect(page.locator("#q-halfba")).toHaveValue("1");
    await page.goto("/services");
    await expect(page.locator("article a[data-main-cta]")).toHaveCount(4);
    await expect(page.locator("#service-pricing")).toContainText("2 full bathrooms");
    await expect(page.getByRole("link", { name: "See the room-by-room checklist" })).toHaveAttribute("href", "/whats-included");
    expect(await page.locator("main article, main details dl, main details dd").evaluateAll(nodes =>
      nodes.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
    await expect(quick).toHaveCount(0);
    await page.goto("/faq");
    await page.getByRole("button", { name: /not happy with the cleaning/ }).click();
    await expect(page.getByText(/send your message. Wait for confirmation/)).toBeVisible();
    await page.getByRole("button", { name: /get into my home/ }).click();
    await expect(page.getByText(/pause the visit and contact you/)).toBeVisible();
    await expect(page.getByText(/cleaner will call 60–90 minutes before they plan to leave/)).toBeVisible();
    await expect(page.getByText(/Gatehouse will cancel the visit/)).toBeVisible();
    await expect(page.getByText(/within 15 minutes of their first call or text at the door/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("button", { name: /When will my cleaner arrive/ }).click();
    await expect(page.getByText(/look for an email reminder about a day before arrival/)).toBeVisible();
    await page.getByRole("button", { name: /if the cleaner can't make it/ }).click();
    await expect(page.getByText(/offer a new date or cancel at no charge/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("a personal quote can be requested without losing work or disclosing the form", async ({ page }) => {
  for (const width of [320, 390, 430, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const hero = page.locator(".hero-section");
    await expect(hero.locator("#work-photo img")).toHaveAttribute("src", "/work/room-45.webp");
    await hero.getByText("Who comes to my home?").click();
    await expect(hero.getByRole("link", { name: "Email Nick directly" })).toHaveAttribute("href", "mailto:hello@gatehousehomecleaning.com");
    await hero.locator("a[data-main-cta]").click();
    await page.locator("#q-zip").fill("30518");
    await page.getByText("Change cleaning type").click();
    await page.getByRole("radio", { name: /^Deep For a lived-in home/ }).click();
    await page.getByRole("button", { name: /Add extras/ }).click();
    await page.locator("#q-garage").check();
    const link = page.getByRole("link", { name: /No code.*custom quote/ });
    await expect(link).toBeVisible();
    await page.getByRole("button", { name: "Choose a date" }).click();
    await page.locator("#b-email").fill("visitor@example.test");
    await page.locator("#b-address").fill("19 Fixture Lane");
    await page.locator("#b-email-entry").check();
    await expect(page.locator("#b-phone")).toBeHidden();
    await expect(page.getByRole("button", { name: "Send request", exact: true })).toBeDisabled();
    const mail = new URL((await link.getAttribute("href"))!);
    expect(mail.searchParams.get("body")).toContain("Garage");
    expect(mail.searchParams.get("body")).not.toMatch(/Fixture|visitor|30518/);
    await page.reload();
    await expect(page.locator("#b-email")).toHaveValue("visitor@example.test");
    await expect(page.locator("#b-address")).toHaveValue("19 Fixture Lane");
    await expect(page.locator("#b-email-entry")).toBeChecked();
    await expect(link).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.evaluate(() => sessionStorage.clear());
  }
});
