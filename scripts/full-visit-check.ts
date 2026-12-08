// Isolated build-time test only. No HTTP QA endpoints, no production deployment.
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import ownerAction from "../api/booking-action.js";
import ownerHandler from "../api/owner.js";
import ownerAuth from "../api/owner-auth.js";
import cleaner from "../api/cleaner.js";
import report from "../api/report.js";
import visit from "../api/visit.js";
import cardStatus from "../api/card-status.js";
import { chargeVisit } from "../api/_payment_obligation.js";
type Row = Record<string, any>;
const TEST_DB = "https://prsrymygmmpqwvzdmeuz.supabase.co";
const originalFetch = globalThis.fetch.bind(globalThis);
const print = console.log.bind(console);
// Application errors sometimes contain URLs/tokens. Never print their bodies.
console.log = console.error = console.warn = console.info = console.debug = () => {};
class SafeFailure extends Error { constructor(public code: string) { super(code); } }
function ensure(value: unknown, code: string): asserts value {
  if (!value) throw new SafeFailure(code);
}
function status(name: string, extra: Row = {}) {
  print("READINESS " + JSON.stringify({ step: name, ...extra }));
}
const amountByBooking = new Map<string, number>();
const expectedPrice = (bookingId: string) => amountByBooking.get(bookingId) ?? 0;
const run = "QA full visit Dec08";
const bookingIds = new Set<string>(), visitIds = new Set<string>(), customerIds = new Set<string>();
const cleanerIds = new Set<string>(), paymentMethods = new Set<string>(), intentIds = new Set<string>();
const sessionIds = new Set<string>(), storagePaths = new Set<string>();
const createdByBooking = new Map<string, string>();
const paidBookings = new Set<string>();
// Message bodies stay in this process only: assertions may inspect them,
// but no private URL, recipient, token or full body is printed or persisted.
const emails: Array<{ id: string; key: string; to: string[]; subject: string; text: string; html: string }> = [];
let activeStep = "preflight", denied = "", syntheticAccessDeletesSuppressed = 0;
let realRequests = 0, sequence = 0, paymentCreates = 0, safeToMutate = false;
let origin = "";
const fixtureTokens = new Map<string, string>();
function ownsPath(path: string) {
  return [...visitIds].some(id => path.startsWith(`visits/${id}/`));
}
function deny(code: string): never { denied ||= code; throw new SafeFailure(code); }
function permit(value: unknown, code: string): asserts value { if (!value) deny(code); }
function equalFilter(url: URL, key: string, ids: Set<string>) {
  const filter = url.searchParams.get(key);
  return !!filter?.startsWith("eq.") && ids.has(filter.slice(3));
}
function reply(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
}

async function guardedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  // Application currently uses URL/string + init. An unreviewed Request input
  // fails closed rather than bypassing method/body inspection.
  permit(!(input instanceof Request), "request_object_not_reviewed");
  const url = new URL(String(input));
  const method = (init.method ?? "GET").toUpperCase();
  const path = decodeURIComponent(url.pathname);
  const params = new URLSearchParams(typeof init.body === "string" || init.body instanceof URLSearchParams ? String(init.body) : "");
  const parseBody = (): Row => {
    try { return JSON.parse(String(init.body ?? "{}")); }
    catch { return deny("unexpected_json_body"); }
  };
  permit(!denied, "previous_request_denied");
  permit(url.protocol === "https:", "https_required");
  if (url.hostname === "api.resend.com") {
    // No provider request is ever made, regardless of endpoint or credentials.
    permit(path === "/emails" && method === "POST", "unreviewed_resend_operation");
    const body = parseBody();
    const recipients = [body.to, body.cc, body.bcc].flat(2).filter(Boolean);
    permit(recipients.length > 0 && recipients.every(x => typeof x === "string" && x.endsWith("@example.test")), "non_synthetic_email_recipient");
    const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
    const existing = key ? emails.find(e => e.key === key) : undefined;
    if (existing) return reply({ id: existing.id });
    const record = { id: randomUUID(), key, to: [body.to].flat().filter((value): value is string => typeof value === "string"), subject: typeof body.subject === "string" ? body.subject : "", text: typeof body.text === "string" ? body.text : "", html: typeof body.html === "string" ? body.html : "" };
    emails.push(record);
    return reply({ id: record.id });
  }
  permit(url.origin === TEST_DB || url.origin === "https://api.stripe.com", "outbound_host_denied");
  // Only GET/HEAD preflight is allowed until key mode and webhook isolation pass.
  permit(safeToMutate || method === "GET" || method === "HEAD", "mutation_before_preflight");
  permit(method !== "DELETE" || (url.origin === TEST_DB && path === "/rest/v1/gh_visit_access" && equalFilter(url, "visit_id", visitIds)), "delete_forbidden");
  if (method === "DELETE") {
    // These new fixtures never store access secrets. Do not issue ANY deletion.
    syntheticAccessDeletesSuppressed++;
    return reply([]);
  }
  if (url.origin === TEST_DB && path === "/rest/v1/rpc/gh_same_cleaner_request") {
    const body = parseBody();
    permit(method === "POST" && body.p_action === "view_report" && visitIds.has(body.p_visit_id) && bookingIds.has(body.p_booking_id), "unscoped_report_view");
  } else if (url.origin === TEST_DB && path.startsWith("/rest/v1/")) {
    const table = path.slice("/rest/v1/".length);
    permit(["gh_visits", "gh_events", "gh_photos", "gh_visit_access", "gh_cleaners"].includes(table), "db_table_denied");
    if (method === "POST") {
      const body = parseBody();
      if (table === "gh_visits") {
        deny("no_new_visits_in_replay");
        permit(body.client_name?.startsWith(run) && body.amount_cents === expectedPrice(body.booking_id), "visit_fixture_or_price_changed");
        // Tag from the first insert, so even an interrupted run is unmistakably
        // synthetic. No amount, state, price setting or customer field changes.
        init = { ...init, body: JSON.stringify({ ...body, is_test: true }) };
      } else if (table === "gh_cleaners") {
        permit(body.name === run + " Cleaner" && body.phone === "7705550101", "cleaner_create_not_owned");
      } else {
        if (table === "gh_events" && body.event === "owner_login_link_sent" && !body.booking_id && !body.visit_id) return reply([]);
        permit((body.booking_id && bookingIds.has(body.booking_id)) || (body.visit_id && visitIds.has(body.visit_id)), "db_insert_not_owned");
        if (body.booking_id) permit(bookingIds.has(body.booking_id), "booking_reference_not_owned");
        if (body.visit_id) permit(visitIds.has(body.visit_id), "visit_reference_not_owned");
        if (table === "gh_photos") permit(storagePaths.has(body.storage_path), "photo_not_owned");
        permit(table !== "gh_visit_access", "access_secret_fixture_not_expected");
      }
    } else if (method === "PATCH") {
      const ids = table === "gh_cleaners" ? cleanerIds : visitIds;
      permit(equalFilter(url, "id", ids) || equalFilter(url, "booking_id", bookingIds) || equalFilter(url, "visit_id", visitIds), "db_update_not_scoped");
      const body = parseBody();
      if (body.stripe_customer_id) permit(customerIds.has(body.stripe_customer_id), "customer_reference_not_owned");
      if (body.cleaner_id) permit(cleanerIds.has(body.cleaner_id), "cleaner_reference_not_owned");
      if (body.payment_intent_id) permit(intentIds.has(body.payment_intent_id), "intent_reference_not_owned");
      if (body.amount_cents != null) {
        const bidFilter = url.searchParams.get("booking_id")?.slice(3);
        const visitFilter = url.searchParams.get("id")?.slice(3) ?? url.searchParams.get("visit_id")?.slice(3);
        const bid = bidFilter ?? [...createdByBooking].find(([, visit]) => visit === visitFilter)?.[0] ?? "";
        permit(body.amount_cents === expectedPrice(bid) && expectedPrice(bid) > 0, "price_mutation_denied");
      }
      permit(body.is_test !== false, "test_flag_must_remain");
    } else permit(method === "GET" || method === "HEAD", "db_method_denied");
  } else if (url.origin === TEST_DB && path.startsWith("/storage/v1/")) {
    if (path === "/storage/v1/object/list/report-photos" && method === "POST") {
      permit(ownsPath(String(parseBody().prefix ?? "")), "storage_list_not_owned");
    } else {
      const object = path.split("/report-photos/")[1];
      permit(object && ownsPath(object), "storage_object_not_owned");
      if (path.startsWith("/storage/v1/object/upload/sign/") && method === "POST") {
        storagePaths.add(object);
      } else if (method === "PUT") {
        permit(storagePaths.has(object) && path.startsWith("/storage/v1/object/upload/sign/"), "storage_upload_not_signed");
        permit(new Headers(init.headers).get("x-upsert") !== "true", "storage_overwrite_denied");
      } else permit(method === "GET" || method === "HEAD" || (method === "POST" && path.startsWith("/storage/v1/object/sign/")), "storage_method_denied");
    }
  } else if (url.origin === "https://api.stripe.com") {
    permit(new Headers(init.headers).get("Authorization") === `Bearer ${process.env.STRIPE_SECRET_KEY}`, "stripe_key_mismatch");
    if (method === "POST") {
      if (/^\/v1\/customers\/[^/]+$/.test(path)) {
        permit(customerIds.has(path.split("/")[3]), "stripe_customer_update_not_owned");
        if (params.has("invoice_settings[default_payment_method]")) permit(paymentMethods.has(params.get("invoice_settings[default_payment_method]")!), "stripe_default_card_not_owned");
      } else if (path === "/v1/payment_intents") {
        permit(paidBookings.has(params.get("metadata[gh_booking_id]") ?? "") && customerIds.has(params.get("customer") ?? "") && paymentMethods.has(params.get("payment_method") ?? ""), "charge_not_owned");
        permit(params.get("amount") === String(expectedPrice(params.get("metadata[gh_booking_id]") ?? "")) && params.get("currency") === "usd" && bookingIds.has(params.get("metadata[gh_booking_id]") ?? ""), "unexpected_test_charge");
        paymentCreates++;
      } else deny("stripe_mutation_not_reviewed");
    } else permit(method === "GET", "stripe_method_denied");
  } else deny("outbound_path_denied");
  realRequests++;
  // No redirects can forward credentials or bypass the hostname guard.
  const response = await originalFetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(20000) });
  if (response.ok && method === "POST") {
    const data = await response.clone().json().catch(() => null);
    if (url.origin === TEST_DB && path === "/rest/v1/gh_visits") {
      for (const row of Array.isArray(data) ? data : []) {
        permit(bookingIds.has(row.booking_id) && row.is_test === true, "created_visit_not_test");
        visitIds.add(row.id); createdByBooking.set(row.booking_id, row.id);
      }
    }
    if (url.origin === TEST_DB && path === "/rest/v1/gh_cleaners") {
      for (const row of Array.isArray(data) ? data : []) cleanerIds.add(row.id);
    }
    if (url.origin === "https://api.stripe.com") {
      permit(data?.livemode === false, "stripe_object_not_test_mode");
      if (path === "/v1/payment_intents") intentIds.add(data.id);
    }
  }
  return response;
}

async function stripe(path: string, body?: Record<string, string>) {
  const result = await fetch(`https://api.stripe.com/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `${run}-${activeStep}` } : {}) },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
  ensure(result.ok, `stripe_http_${result.status}`);
  return await result.json() as Row;
}
async function db(path: string, patch?: Row) {
  const result = await fetch(`${TEST_DB}/rest/v1/${path}`, {
    method: patch ? "PATCH" : "GET",
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json", Prefer: "return=representation" },
    ...(patch ? { body: JSON.stringify(patch) } : {}),
  });
  ensure(result.ok, `db_http_${result.status}`);
  return await result.json() as Row[];
}
async function call(name: string, handler: any, body?: Row, options: { query?: Row; owner?: boolean; allowError?: boolean } = {}) {
  activeStep = name;
  const out = { code: 0, body: {} as Row, status(code: number) { this.code = code; return this; }, json(body: Row) { this.body = body; }, setHeader() {}, end() {} };
  await handler({ method: body ? "POST" : "GET", body, query: options.query ?? {}, headers: { origin, "x-forwarded-for": `203.0.113.${++sequence % 200 + 1}`, ...(options.owner ? { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } : {}) } }, out);
  ensure(!denied, denied || "network_guard_denied");
  if (!options.allowError) {
    const code = typeof out.body.error === "string" && /^[a-z_]{1,70}$/.test(out.body.error) ? out.body.error : "handler_failed";
    ensure(out.code === 200 && out.body.ok === true, `${code}_http_${out.code}`);
  }
  return out;
}
function tinyPng() {
  function crc32(bytes: Buffer) {
    let c = 0xffffffff;
    for (const byte of bytes) { c ^= byte; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type: string, bytes: Buffer) {
    const tagged = Buffer.concat([Buffer.from(type), bytes]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(tagged));
    return Buffer.concat([size, tagged, crc]);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.from([0,160,160,160,255]))), chunk("IEND", Buffer.alloc(0))]);
}
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());


async function preflight(){
  ensure(process.env.VERCEL_ENV === "preview", "preview_required");
  ensure(process.env.SUPABASE_URL === TEST_DB, "exact_test_database_required");
  ensure(process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_"), "stripe_test_secret_required");
  ensure(process.env.STRIPE_PUBLISHABLE_KEY?.startsWith("pk_test_"), "stripe_test_publishable_required");
  ensure(process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.ADMIN_TOKEN, "credentials_missing");
  ensure(["", "off", "disabled"].includes(process.env.SMS_MODE ?? ""), "sms_must_be_disabled");
  ensure(process.env.VERCEL_GIT_COMMIT_REF === "qa/full-visit-dec08", "dedicated_preview_required");
  origin = `https://${process.env.VERCEL_URL ?? ""}`;
  ensure(/^https:\/\/gatehouse-site-[A-Za-z0-9-]+\.vercel\.app$/.test(origin), "known_preview_origin_required");
  globalThis.fetch = guardedFetch;
  process.env.OWNER_NOTIFICATION_EMAIL = "full-visit-owner@example.test";
  process.env.RESEND_API_KEY = "readiness_local_sink_never_transmitted";
  const balance = await stripe("/balance");
  ensure(balance.livemode === false, "stripe_live_mode_refused");
  // External Stripe webhook calls cannot be intercepted by this process. They
  // could otherwise notify the real owner, despite the local email sink.
  const hooks = await stripe("/webhook_endpoints?limit=100");
  ensure(Array.isArray(hooks.data) && hooks.has_more === false, "webhook_inventory_incomplete");
  const enabledHooks = hooks.data.filter((h: Row) => h.status !== "disabled");
  status("stripe_preflight", { ok: true, livemode: false, enabled_webhooks: enabledHooks.length, subscriptions: enabledHooks.map((h: Row) => (h.enabled_events ?? []).filter((e: unknown) => typeof e === "string" && /^[a-z_*\.]{1,80}$/.test(e))) });
  // Workbench can also use the newer Event Destinations API. A partial
  // inventory is insufficient evidence that asynchronous delivery is absent.
  const destinationsResponse = await fetch("https://api.stripe.com/v2/core/event_destinations?limit=100", {
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Stripe-Version": "2026-11-18.endive" },
  });
  const destinations = await destinationsResponse.json().catch(() => ({})) as Row;
  const destinationsKnown = destinationsResponse.ok && Array.isArray(destinations.data) && destinations.next_page_url === null;
  const enabledDestinations = destinationsKnown ? destinations.data.filter((d: Row) => d.status !== "disabled") : [];
  status("stripe_event_destinations", { ok: destinationsKnown, http: destinationsResponse.status, enabled: destinationsKnown ? enabledDestinations.length : null, subscriptions: enabledDestinations.map((h: Row) => (h.enabled_events ?? []).filter((e: unknown) => typeof e === "string" && /^[a-z_*\.]{1,80}$/.test(e))) });
  await db("gh_visits?select=id&limit=0");
  status("email_and_ads_isolation", { ok: true, actual_email_sends: 0, actual_ads_requests: 0, mode: "local_email_sink_and_ads_denied" });
  if (process.env.READINESS_PREFLIGHT_ONLY === "1") {
    status("preflight_complete", { ok: true, stripe_mutations_allowed: enabledHooks.length === 0 && destinationsKnown && enabledDestinations.length === 0, real_customer_messages: 0, database_mutations: 0, stripe_mutations: 0 });
    return;
  }
  ensure(enabledHooks.length === 0, "enabled_external_webhook_requires_isolation");
  ensure(destinationsKnown && enabledDestinations.length === 0, "event_destination_requires_isolation");
  safeToMutate = true;
  status("preflight", { ok: true, run, stripe_livemode: false, database: "gatehouse-test", sms: "disabled", email: "local_sink", external_webhooks: "none_enabled" });

}
const testDate = "2026-12-10";
const cases = [
  { label: "approval", email: "blockone-dec08-3ds@example.test", name: "Gatehouse Visit Test", last4: "4242" },
  { label: "complaint", email: "blockone-dec08-checkout@example.test", name: "Booking Test", last4: "0027" },
] as const;
const results: Row = { source: "eb4cf0c3", events: [], emailDelivery: "intercepted", realPayments: 0 };
function step(label:string){activeStep=label;results.events.push(label);status(label,{ok:true});}
function noteError(code:string){if(/^[a-zA-Z0-9_. :-]{1,110}$/.test(code))results.lastApiError=code;}
async function identify(c:typeof cases[number]){
  activeStep=c.label+"_find_saved_booking";
  const rows=await db("gh_visits?client_email=eq."+encodeURIComponent(c.email)+"&select=*");
  ensure(rows.length===1 && rows[0].client_name===c.name && rows[0].amount_cents===21900,"synthetic_booking_mismatch");
  const row=rows[0], bid=row.booking_id, cid=row.stripe_customer_id;
  bookingIds.add(bid);visitIds.add(row.id); customerIds.add(cid);createdByBooking.set(bid,row.id); amountByBooking.set(bid,21900);
  if(c.label==="approval")paidBookings.add(bid);
  const customer=await stripe("/customers/"+cid);
  ensure(customer.livemode===false&&customer.email===c.email,"stripe_customer_mismatch");
  const cards=await stripe("/payment_methods?type=card&customer="+cid);
  ensure(cards.data.length===1&&!cards.has_more&&cards.data[0].card.last4===c.last4&&cards.data[0].livemode===false,"test_card_binding_mismatch");
  paymentMethods.add(cards.data[0].id);
  const sessions=await stripe("/checkout/sessions?customer="+cid);
  const completed=sessions.data.filter((s:Row)=>s.status==="complete"&&s.mode==="setup"&&s.livemode===false);
  ensure(completed.length===1,"expected_one_completed_setup");
  const ret=new URL(completed[0].success_url);
  ensure(ret.pathname==="/save-card"&&/^gatehouse-site-[\w-]+\.vercel\.app$/.test(ret.host),"unexpected_return");
  const bt=ret.searchParams.get("bt");ensure(bt,"booking_token_missing");
  const journal=await db("gh_events?visit_id=eq."+row.id+"&event=eq.card_confirmed&select=id");ensure(journal.length===1,"original_card_not_verified");
  const pi=await stripe("/payment_intents?customer="+cid);const charges=await stripe("/charges?customer="+cid);
  ensure(!pi.has_more&&!charges.has_more&&pi.data.length<=(row.status==="paid"?1:0)&&charges.data.length<=(row.status==="paid"?1:0),"unexpected_prior_payment");
  step(c.label+"_one_saved_card_and_booking");
  return {...c,row,bid,bt,pm:cards.data[0].id,customer:cid};
}
type Fixture=Awaited<ReturnType<typeof identify>>;
async function readRow(f:Fixture){return (await db("gh_visits?id=eq."+f.row.id+"&select=*"))[0];}
let safePhase="initialization";
function phase(s:string){safePhase=s;activeStep=s;}
async function waitFor(check:()=>Promise<boolean>,code:string){for(let i=0;i<36;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,320));}throw new SafeFailure(code);}
let cleanerId="";
async function roster(){
  const name=run+" Cleaner";const existing=await db("gh_cleaners?name=eq."+encodeURIComponent(name)+"&select=id,active,phone");
  ensure(existing.length<2,"duplicate_qa_cleaner");
  if(existing.length){
    ensure(existing[0].phone==="7705550101"||String(existing[0].phone).endsWith("7705550101"),"fixture_cleaner_mismatch");
    cleanerId=existing[0].id;cleanerIds.add(cleanerId);
    if(!existing[0].active)await call("enable_fixture_roster",ownerAction,{action:"roster_update",cleaner_id:cleanerId,active:true},{owner:true});
  } else {
    const r=await call("create_fixture_roster",ownerAction,{action:"roster_add",cleaner_name:name,cleaner_phone:"7705550101",active:true},{owner:true});
    cleanerId=r.body.cleaner?.id;ensure(cleanerIds.has(cleanerId),"new_roster_id_missing");
  }
}
const realDate=Date;
function visitDay(){
  const target=realDate.parse(testDate+"T17:00:00Z"); const offset=target-realDate.now();
  // Only this isolated application process advances to the visit day. Storage and Stripe remain on their own clock.
  class VisitDate extends realDate {
    constructor(...args:any[]){if(args.length)super(...args as [any]);else super(realDate.now()+offset);}
    static now(){return realDate.now()+offset;}
  }
  globalThis.Date=VisitDate as DateConstructor;
}
async function runBrowser(fs:Fixture[]){
  const safeEnv={PATH:process.env.PATH,HOME:"/tmp",TMPDIR:"/tmp",LANG:"en_US.UTF-8"};
  phase("install_test_browser");
  execFileSync("npm",["install","--prefix","/tmp/ghqa-browser","--ignore-scripts","--no-audit","--no-fund","@sparticuz/chromium@158.0.1"],{env:safeEnv,stdio:"ignore",timeout:120000});
  const binary=(await import(pathToFileURL(createRequire(import.meta.url).resolve("@sparticuz/chromium",{paths:["/tmp/ghqa-browser"]})).href)).default;
  const executablePath=await binary.executablePath();
  const browser=await chromium.launch({executablePath,args:binary.args,env:{...safeEnv,LD_LIBRARY_PATH:process.env.LD_LIBRARY_PATH||""},headless:true});
  const handlers:Row={"/api/owner":ownerHandler,"/api/owner-auth":ownerAuth,"/api/booking-action":ownerAction,"/api/cleaner":cleaner,"/api/visit":visit,"/api/report":report,"/api/card-status":cardStatus};
  const server=createServer(async(req,res)=>{
    try{
      const u=new URL(req.url!,"http://localhost");const h=handlers[u.pathname];
      if(h){
        let raw="";for await(const chunk of req)raw+=chunk;
        const body=raw?JSON.parse(raw):undefined;
        const response={setHeader:(k:string,v:string)=>res.setHeader(k,v),status(n:number){res.statusCode=n;return this;},end:()=>res.end(),json(value:Row){
          if(value.error)noteError(u.pathname.split("/").pop()+" "+(body?.action||"get")+" "+value.error);
          res.setHeader("content-type","application/json");res.end(JSON.stringify(value));
        }};
        await h({method:req.method,query:Object.fromEntries(u.searchParams),headers:{...req.headers,origin,"x-forwarded-for":"192.0.2.104"},body},response);return;
      }
      if(["/owner","/cleaner","/report","/visit","/save-card"].includes(u.pathname)){res.setHeader("content-type","text/html");res.end(await readFile("dist/cabinet.html"));return;}
      if(/^\/assets\/[\w.-]+$/.test(u.pathname)){res.setHeader("content-type",u.pathname.endsWith(".js")?"application/javascript":u.pathname.endsWith(".css")?"text/css":"application/octet-stream");res.end(await readFile("dist"+u.pathname));return;}
      res.writeHead(404).end();
    } catch {if(!res.writableEnded)res.writeHead(500).end();}
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  const base="http://127.0.0.1:"+(server.address() as any).port;
  const urlFor=(link:string)=>{const u=new URL(link);return base+u.pathname+u.search+u.hash;};
  async function open(role:string) {
    const ctx=await browser.newContext({viewport:{width:role==="owner"?1024:390,height:860},serviceWorkers:"block"});
    await ctx.route("**/*",async r=>{
      const url=new URL(r.request().url());
      if(url.origin===base)return r.continue();
      if(url.origin===TEST_DB && url.pathname.includes("/report-photos/") && ownsPath(decodeURIComponent(url.pathname.split("/report-photos/")[1]))){
        const method=r.request().method();
        if(method==="OPTIONS")return r.fulfill({status:204,headers:{"access-control-allow-origin":base,"access-control-allow-methods":"GET, PUT, OPTIONS","access-control-allow-headers":"*"}});
        const rr=await guardedFetch(url,{method,headers:{"content-type":r.request().headers()["content-type"]||"image/jpeg","x-upsert":"false"},...(method==="PUT"?{body:r.request().postDataBuffer()!}:{})});
        return r.fulfill({status:rr.status,headers:{"content-type":rr.headers.get("content-type")||"image/jpeg","access-control-allow-origin":base},body:Buffer.from(await rr.arrayBuffer())});
      }return r.abort();
    });
    const page=await ctx.newPage();
    if(globalThis.Date!==realDate) await page.clock.setFixedTime(new realDate(testDate+"T17:00:00Z"));
    page.setDefaultTimeout(14500);return page;
  }
  try{
    phase("owner_email_signin");
    const owner=await open("owner");
    await owner.goto(base+"/owner?visit="+fs[0].row.id);
    await owner.getByRole("button",{name:"Send login link to my email"}).click();
    await waitFor(async()=>emails.some(e=>e.subject==="Gatehouse owner login link"),"owner_email_not_captured");
    const href=emails.find(e=>e.subject==="Gatehouse owner login link")!.text.match(/https:\/\/[^\s]+/)![0];
    await owner.goto(urlFor(href));await owner.getByText("Verifying your login link…").waitFor({state:"hidden"});
    const jobs=new Map<string,string>();
    for(const f of fs){
      phase(f.label+"_owner_open_request");
      await owner.goto(base+"/owner?visit="+f.row.id);const schedule=owner.locator("#block-schedule");
      await schedule.waitFor({state:"attached"});
      const row=await readRow(f);
      if(row.status!=="paid"&&row.report_status!=="sent"){
        if(!row.cleaner_id){
          const accept=owner.getByRole("button",{name:"Accept request for scheduling"});
          if(await accept.isVisible()){await accept.click();await accept.waitFor({state:"hidden"});}
          phase(f.label+"_owner_assign_by_ui");
          await schedule.getByLabel("Cleaner",{exact:true}).selectOption(cleanerId);
          await schedule.getByLabel("Confirmed visit date").fill(testDate);
          await schedule.getByLabel("Arrival start").fill("11:00");await schedule.getByLabel("Arrival end").fill("14:00");
          await schedule.getByRole("button",{name:"Assign & confirm visit"}).click();
        }
        const link=owner.getByLabel("Cleaner link (full URL)");
        if(row.cleaner_id && !await link.isVisible())await owner.getByRole("button",{name:"View link & message"}).click();
        await link.waitFor(); jobs.set(f.label,(await link.innerText()).trim());
      }
      const verified=await readRow(f);ensure(verified.cleaner_id===cleanerId && verified.visit_date===testDate && verified.window==="midday","assignment_or_window_mismatch");
      if(!["paid","sent"].includes(verified.status)&&verified.report_status!=="sent"){
        const cp=await open("client");await cp.goto(base+"/visit?bt="+encodeURIComponent(f.bt));
        await cp.getByText(run+" Cleaner",{exact:false}).first().waitFor();ensure((await cp.locator("main").innerText()).includes("11 AM"),"client_window_not_visible");
        await cp.context().close();
      }
      step(f.label+"_owner_assignment_verified");
    }
    visitDay();
    for(const f of fs){
      let row=await readRow(f);
      if(row.report_status!=="sent"){
        phase(f.label+"_cleaner_open_job");
        const worker=await open("cleaner");await worker.goto(urlFor(jobs.get(f.label)!));await worker.getByRole("heading",{name:"Your cleaning job"}).waitFor();
        const jobUrl=new URL(jobs.get(f.label)!);const ct=jobUrl.searchParams.get("ct");ensure(ct,"cleaner_link_without_job");
        const j=await call(f.label+"_cleaner_scope",cleaner,undefined,{query:{ct}});const rooms=j.body.checklist?.rooms;ensure(rooms?.length>0,"no_cleaner_rooms");
        for(const [index,room] of rooms.entries()){
          phase(f.label+"_room_"+index);
          const panel=worker.locator("details.scroll-mt-24").filter({has:worker.getByText(room.name,{exact:true})});
          if(await panel.getAttribute("open")===null)await panel.locator("summary").first().click();
          await panel.getByLabel("Complete",{exact:true}).check();
          if(!await panel.getByAltText(room.name+" after",{exact:true}).count()){
            await panel.getByLabel("Gallery (after)").setInputFiles({name:"room-result.png",mimeType:"image/png",buffer:tinyPng()});
          }
          await panel.getByAltText(room.name+" after",{exact:true}).first().waitFor();
        }
        phase(f.label+"_cleaner_submit");
        const finish=worker.getByRole("button",{name:"Finish & send report"});
        await waitFor(async()=>finish.isEnabled(),"cleaner_form_not_ready");
        await finish.click();
        phase(f.label+"_cleaner_submit_receipt");
        await worker.getByText(/Report published|waiting for the owner to review/i).first().waitFor();
        row=await readRow(f);
        if(row.report_status==="submitted"){
          await owner.goto(base+"/owner?visit="+f.row.id);
          await owner.getByRole("button",{name:"Publish & notify customer"}).click();
          await owner.getByRole("alertdialog").getByRole("button",{name:"Publish report"}).click();
        }
        await waitFor(async()=>(await readRow(f)).report_status==="sent","report_not_published");
        await worker.context().close();
      }
      phase(f.label+"_client_read_report");
      const photos=await db("gh_photos?visit_id=eq."+f.row.id+"&select=kind,storage_path,room");
      ensure(photos.length>0&&photos.every(p=>p.kind==="after"&&ownsPath(p.storage_path)),"photo_report_mismatch");
      results[f.label]={afterPhotos:photos.length};
      const sent=await db("gh_events?visit_id=eq."+f.row.id+"&event=eq.report_sent&select=id");ensure(sent.length===1,"duplicate_publication");
      const client=await open("client");const reportLink=base+"/report?bt="+encodeURIComponent(f.bt);await client.goto(reportLink);
      row=await readRow(f);
      if(row.status!=="paid"&&!row.issue_open){
        await client.getByRole("heading",{name:"Room results"}).waitFor();
        // Open the room thumbnails and verify an actual image was decoded by Chromium.
        const imageUrls=await client.locator("main img").evaluateAll(imgs=>imgs.map((img:any)=>img.currentSrc||img.src).filter(Boolean));
        const picture=imageUrls.find(u=>u.startsWith(TEST_DB+"/storage/"));
        ensure(picture,"client_report_has_no_photo");
        const displayed=await client.evaluate(async src=>{const im=new Image();im.src=src;await im.decode();return im.naturalWidth>0;},picture);
        ensure(displayed,"client_report_photo_not_readable");
        const charges=await stripe("/charges?customer="+f.customer);ensure(charges.data.length===0,"charged_before_approval");
        if(f.label==="approval"){
          phase("client_approve_219");
          await client.getByRole("button",{name:/Approve & pay.*219/}).click();
          await client.getByRole("heading",{name:"Paid — thank you"}).waitFor({timeout:35000});
        } else {
          phase("client_report_issue");
          await client.getByRole("button",{name:"Report an issue",exact:true}).click();
          await client.getByLabel("Which room?").selectOption("Kitchen");
          await client.getByLabel("What isn't right?").fill("QA fixture: the kitchen counter needs another wipe.");
          await client.getByRole("button",{name:"Send — pause payment"}).click();
          await client.getByText(/Your payment is paused/).first().waitFor();
        }
      }
      await client.reload();
      const final=await readRow(f);
      const chargeList=await stripe("/charges?customer="+f.customer);
      const intents=await stripe("/payment_intents?customer="+f.customer);
      ensure(!chargeList.has_more&&!intents.has_more,"incomplete_payment_history");
      if(f.label==="approval"){
        await client.getByRole("heading",{name:"Paid — thank you"}).waitFor();
        ensure(final.status==="paid"&&chargeList.data.length===1&&intents.data.length===1,"expected_exactly_one_charge");
        const ch=chargeList.data[0],pi=intents.data[0];ensure(ch.livemode===false&&pi.livemode===false&&ch.paid&&ch.amount===21900&&pi.amount_received===21900&&pi.status==="succeeded"&&pi.id===final.payment_intent_id,"stripe_amount_or_state_mismatch");
        const replay=await call("repeat_approval",report,{bt:f.bt,action:"approve",seen_publication_id:final.report_sent_at},{allowError:true});
        ensure(replay.body.error==="already_paid"&&(await stripe("/charges?customer="+f.customer)).data.length===1,"duplicate_payment");
        Object.assign(results[f.label],{stripeCharges:1,amountCents:21900,repeat:replay.body.error});
      } else {
        ensure(final.issue_open===true&&chargeList.data.length===0&&intents.data.length===0,"issue_was_charged");
        const reject=async():Promise<never>=>{throw new SafeFailure("blocked_timer_invoked_payment");};
        const blocked=await chargeVisit({secretKey:process.env.STRIPE_SECRET_KEY!,bookingId:f.bid,customerId:f.customer,customerEmail:f.email,paymentMethod:f.pm,source:"timer_24h",allowedBases:["timer_rule"],nowMs:Date.parse(final.report_sent_at)+26*3600000,deps:{setCustomerMeta:reject,sendReceipt:reject,sendPaymentFailedEmail:reject}});
        ensure(blocked.outcome==="blocked"&&blocked.error==="issue_open"&&(await stripe("/charges?customer="+f.customer)).data.length===0,"timer_not_blocked");
        Object.assign(results[f.label],{stripeCharges:0,issueOpen:true,timerAtHours:26,timer:blocked.error});
      }
      phase(f.label+"_owner_final_status");await owner.goto(base+"/owner?visit="+f.row.id);await owner.locator("#block-payment").waitFor({state:"attached"});
      const detail=await call(f.label+"_owner_detail",ownerHandler,undefined,{query:{view:"detail",visit_id:f.row.id},owner:true});
      ensure(f.label==="approval"?detail.body.visit.status==="paid":detail.body.visit.issue_open===true,"owner_final_status_mismatch");
      step(f.label+"_complete");
      await client.context().close();
    }
    ensure(!denied && results.approval.stripeCharges===1 && results.complaint.stripeCharges===0,"incomplete_run");
  }finally{globalThis.Date=realDate;await browser.close();server.close();}
}
async function main(){
  await preflight();const fixtures=[];for(const c of cases)fixtures.push(await identify(c));
  await roster();try{await runBrowser(fixtures);} finally{
    globalThis.Date=realDate;
    if(cleanerId&&!denied)await call("deactivate_qa_cleaner",ownerAction,{action:"roster_update",cleaner_id:cleanerId,active:false},{owner:true});
  }
  results.ok=true;status("full_visit_verified",{...results,deliveryCount:0,adsCount:0});
}
try{await main();}catch(e){
  results.ok=false;results.failedAt=safePhase;results.failure=e instanceof SafeFailure?e.code:(e as Error).name;
  results.denied=denied || undefined;status("full_visit_failed",results);process.exitCode=1;
}
