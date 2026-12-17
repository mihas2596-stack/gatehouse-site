// One-time visual review of the public landing page on the local test server.
import { test, expect } from "@playwright/test";
test("Review the public homepage before release", async ({page, baseURL}) => {
  expect(baseURL).toBe("http://127.0.0.1:4173");
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const local = url.origin === baseURL && !url.pathname.startsWith("/api/");
    const font = ["fonts.googleapis.com","fonts.gstatic.com"].includes(url.hostname);
    return (local || font) && route.request().method() === "GET" ? route.continue() : route.abort();
  });
  await page.goto("/");
  await page.locator("#work-photo img").evaluate((img: HTMLImageElement)=>img.decode());
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const [width,height] of [[320,640],[390,844],[430,932],[820,1180],[1440,900]]) {
    await page.setViewportSize({width,height});
    const bottom = await page.locator(".hero-section").evaluate(h=>Math.ceil(h.getBoundingClientRect().bottom));
    const snap = await page.screenshot({type:"jpeg",quality:66,clip:{x:0,y:0,width,height:Math.min(bottom+20,height)}});
    const data = snap.toString("base64");
    console.log("Home preview", width, bottom, data.length);
    for(let i=0;i<data.length;i+=3800) console.log("HomeJpeg"+width+"-"+i+" "+data.slice(i,i+3800));
  }
});
