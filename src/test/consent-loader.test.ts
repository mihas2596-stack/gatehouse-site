// @vitest-environment node
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";

const html = readFileSync("index.html", "utf8");
const live = "https://www.gatehousehomecleaning.com";
function boot(path: string, referrer = "https://example.org/") {
  // Only the two inline scripts from our public template. JSDOM does not
  // load any external resources with its default resource settings.
  const dom = new JSDOM(html, { url: live + path, referrer, runScripts: "dangerously" });
  const w = dom.window;
  const count = () => w.document.querySelectorAll('script[src*="googletagmanager.com/gtm.js"]').length;
  const consent = (analytics: boolean) => {
    w.Termly = { getConsentState: () => ({ analytics }) };
    w.document.dispatchEvent(new w.Event("gh-consent"));
  };
  return { w, count, consent };
}

it("requires Termly analytics permission even after interaction, then loads the container once", () => {
  const { w, count, consent } = boot("/");
  try {
    w.dispatchEvent(new w.Event("scroll"));
    expect(count()).toBe(0);
    consent(false);
    expect(count()).toBe(0);
    expect(html).not.toContain("googletagmanager.com/ns.html");
    consent(true);
    consent(true);
    expect(count()).toBe(1);
    expect(w.dataLayer.map((item: { event: string }) => item.event)).toEqual(["gtm.js"]);
  } finally { w.close(); }
});

it.each(["/quote?tp=fixture", "/?gh_test=1", "/quote#invite=fixture", "/thank-you?bt=fixture", "/?session_id=cs_test_fixture"])(
  "does not load GTM on an excluded entry %s", path => {
    const { w, count, consent } = boot(path);
    try { consent(true); expect(count()).toBe(0); } finally { w.close(); }
  });

it("ignores Stripe referrals before GTM starts without overriding an ordinary referrer", () => {
  const { w, consent } = boot("/", "https://checkout.stripe.com/");
  try {
    consent(true);
    expect(Array.from(w.dataLayer[0])).toEqual(["set", { ignore_referrer: true, page_referrer: "" }]);
    expect(w.dataLayer[1].event).toBe("gtm.js");
  } finally { w.close(); }
});
