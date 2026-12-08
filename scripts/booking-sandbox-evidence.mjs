import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const env = process.env;
const db = "https://prsrymygmmpqwvzdmeuz.supabase.co";
assert.equal(env.VERCEL_ENV, "preview", "Preview only");
assert.equal(env.VERCEL_GIT_COMMIT_REF, "qa/booking-block-one-receipt", "Isolated QA branch only");
assert.ok(env.SUPABASE_URL === db && env.SUPABASE_SERVICE_ROLE_KEY, "Dedicated gatehouse-test database required");
assert.ok(env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "Stripe test mode required");
assert.ok(["", "off", "disabled"].includes(env.SMS_MODE || ""), "SMS disabled required");
async function get(label, url, headers) {
  const response = await fetch(url, {headers});
  assert.ok(response.ok, label + " HTTP " + response.status);
  return response.json();
}
const stripe = { Authorization: "Bearer " + env.STRIPE_SECRET_KEY };
const balance = await get("Stripe balance", "https://api.stripe.com/v1/balance", stripe);
assert.ok(balance.livemode === false, "Test balance required");
const hooks = await get("Stripe webhooks", "https://api.stripe.com/v1/webhook_endpoints?limit=100", stripe);
assert.ok(hooks.has_more === false && hooks.data.every(x => x.status === "disabled"), "Active test webhook found");
const destinations = await get("Stripe destinations", "https://api.stripe.com/v2/core/event_destinations?limit=100", {...stripe, "Stripe-Version": "2026-11-18.endive"});
assert.ok(destinations.next_page_url === null && destinations.data.every(x => x.status === "disabled"), "Active test event destination found");
const dbHeaders = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY };
const email = "blockone-dec08-checkout@example.test";
const rows = await get("Synthetic booking", db + "/rest/v1/gh_visits?select=id,status,amount_cents,stripe_customer_id,booking_id&client_email=eq." + encodeURIComponent(email), dbHeaders);
assert.ok(rows.length === 1 && rows[0].amount_cents === 21900, "Expected exactly one $219 booking");
const visit = rows[0];
const events = await get("Synthetic visit history", db + "/rest/v1/gh_events?select=event&visit_id=eq." + encodeURIComponent(visit.id), dbHeaders);
const customers = await get("Synthetic customer", "https://api.stripe.com/v1/customers?limit=3&email=" + encodeURIComponent(email), stripe);
assert.ok(customers.data.length === 1 && !customers.has_more && customers.data[0].livemode === false, "Expected one test customer");
const customer = customers.data[0];
assert.ok(customer.id === visit.stripe_customer_id || customer.metadata?.gh_booking_id === visit.booking_id, "Booking must own its Stripe customer");
const query = "?limit=10&customer=" + encodeURIComponent(customer.id);
const methods = await get("Saved test cards", "https://api.stripe.com/v1/payment_methods" + query + "&type=card", stripe);
const charges = await get("Synthetic charges", "https://api.stripe.com/v1/charges" + query, stripe);
const sessions = await get("Synthetic checkout", "https://api.stripe.com/v1/checkout/sessions" + query, stripe);
const evidence = {
  bookingBuild: "7c0fc23", testDatabase: true, stripeLive: false, bookings: rows.length,
  priceCents: visit.amount_cents, savedCards: methods.data.length, charges: charges.data.length,
  completedSetupSessions: sessions.data.filter(s => s.mode === "setup" && s.status === "complete" && s.livemode === false).length,
  confirmedVisits: events.filter(e => e.event === "visit_confirmed").length,
  savedCardEvents: events.filter(e => e.event === "card_confirmed").length,
};
assert.ok(!methods.has_more && !charges.has_more && !sessions.has_more, "Incomplete evidence");
console.log("Synthetic booking evidence", JSON.stringify(evidence));
assert.equal(evidence.savedCards, 1, "Exactly one saved card");
assert.equal(evidence.charges, 0, "No charges at booking");
assert.equal(evidence.completedSetupSessions, 1, "Exactly one completed hosted setup");
assert.equal(evidence.confirmedVisits, 0, "Requested date remains unconfirmed");
assert.equal(evidence.savedCardEvents, 1, "Backend verified the card exactly once");
await writeFile("dist/booking-sandbox-evidence.json", JSON.stringify(evidence));
assert.equal(events.filter(e => ["owner_card_ready_email", "card_saved_email"].includes(e.event)).length, 0, "Unexpected card email receipt in original test");
const { execFileSync } = await import("node:child_process");
const { createServer } = await import("node:http");
const { readFile } = await import("node:fs/promises");
const { createRequire } = await import("node:module");
const { build } = await import("esbuild");
const { chromium } = await import("playwright");
const safeEnv = { PATH: env.PATH, HOME: "/tmp", TMPDIR: "/tmp", LANG: "en_US.UTF-8" };
execFileSync("npm", ["install", "--prefix", "/tmp/ghqa-browser", "--ignore-scripts", "--no-audit", "--no-fund", "@sparticuz/chromium@158.0.1"], {env: safeEnv, stdio: "ignore", timeout: 120000});
const packaged = await import(createRequire(import.meta.url).resolve("@sparticuz/chromium", {paths: ["/tmp/ghqa-browser"]}));
const binary = packaged.default;
const executablePath = await binary.executablePath();
await build({stdin:{contents:'export { default as card } from "./api/card-status.ts"; export { default as visit } from "./api/visit.ts";',resolveDir:process.cwd()},outfile:".qa-read-handlers.mjs",platform:"node",bundle:true,format:"esm",packages:"external",logLevel:"silent"});
const handlers = await import("../.qa-read-handlers.mjs");
const originalFetch=globalThis.fetch, originalLog=console.log.bind(console);
delete env.RESEND_API_KEY;
globalThis.fetch = (url, init) => {
  const dest=new URL(url);
  if (!["GET","HEAD"].includes(init?.method || "GET") || !["https://api.stripe.com",db].includes(dest.origin)) return Promise.reject(new Error("Read-only test"));
  return originalFetch(url,init);
};
console.log=console.info=console.warn=console.error=()=>{};
let phase="return page", browser, server;
try {
  server=createServer(async(req,res)=>{
    try {
      const u=new URL(req.url,"http://localhost");
      if (req.method!=="GET") {res.writeHead(405).end();return;}
      if (u.pathname.startsWith("/api/")) {
        const handler=u.pathname==="/api/card-status"?handlers.card:u.pathname==="/api/visit"?handlers.visit:null;
        if (!handler) {res.writeHead(404).end();return;}
        const response={
          setHeader:(...args)=>res.setHeader(...args),
          status(code){res.statusCode=code;return this;},
          json(value){res.setHeader("content-type","application/json");res.end(JSON.stringify(value));}
        };
        await handler({method:"GET",headers:{},query:Object.fromEntries(u.searchParams)},response);
      } else if (["/save-card","/visit"].includes(u.pathname)) {
        res.setHeader("content-type","text/html");res.end(await readFile("dist/cabinet.html"));
      } else if (/^\/assets\/[a-z0-9_.-]+$/i.test(u.pathname)) {
        res.setHeader("content-type",u.pathname.endsWith(".js")?"application/javascript":u.pathname.endsWith(".css")?"text/css":"application/octet-stream");
        res.end(await readFile("dist"+u.pathname));
      } else res.writeHead(404).end();
    } catch {if(!res.writableEnded) res.writeHead(500).end();}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  browser=await chromium.launch({executablePath,args:binary.args,env:{...safeEnv,LD_LIBRARY_PATH:env.LD_LIBRARY_PATH || ""},headless:true});
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
  await page.route("**/*",route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const sess=sessions.data.find(s=>s.status==="complete");
  const ret=new URL(sess.success_url.replace("{CHECKOUT_SESSION_ID}",sess.id));
  assert.equal(ret.pathname,"/save-card");
  await page.goto(origin+ret.pathname+ret.search);
  for (const load of [1,2]) {
    if(load===2){phase="refresh return page";await page.reload();}
    await page.getByRole("heading",{name:"Cleaning request received"}).waitFor({timeout:20000});
    await page.getByText("Card saved. $0 charged today.",{exact:true}).waitFor();
    assert.ok((await page.locator("main").innerText()).includes("Your visit isn’t confirmed yet"));
    assert.ok((await page.locator("main").innerText()).includes("$219"));
  }
  phase="private visit";
  await page.getByRole("link",{name:"Your visit",exact:true}).click();
  await page.getByText("Requested — not confirmed yet",{exact:true}).first().waitFor({timeout:20000});
  phase="check duplicate events after refresh";
  const after = await get("Journal", db + "/rest/v1/gh_events?select=event&visit_id=eq." + encodeURIComponent(visit.id), dbHeaders);
  assert.equal(after.filter(e=>e.event==="card_confirmed").length,1);
  originalLog("Verified mobile Stripe return, refresh, $0, $219, private visit and exactly one card event; no provider delivery receipts.");
} catch {
  throw new Error("Isolated browser check failed at "+phase);
} finally {
  if(browser) await browser.close();
  if(server) server.close();
}
