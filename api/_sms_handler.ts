import { createHash } from "node:crypto";
import { dbRpc } from "./_db.js";
import { clientVisitLink } from "./_booking_links.js";
import { cleanerLinkSecretCandidates, mintCleanerLinkV2 } from "./_cleaner_link.js";
import { sendVisitReminders } from "./_visit_notices.js";
import { dispatchQuo } from "./_quo_dispatch.js";
import { linkMac, normalizePhone, same, validSignature, type Payload } from "./_sms.js";

type Req = { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body?: unknown };
type Res = { status(n: number): Res; end(body?: string): void; setHeader(k: string, v: string): void };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const sidPattern = /^SM[0-9a-f]{32}$/i;
function binding(p: Payload) { return p.audience === "cleaner" ? p.hash : p.email; }
function cleanerToken(p: Payload) {
  if (!p.hash || !p.issuance || !(Date.parse(p.expiry) > Date.now())) return null;
  for (const secret of cleanerLinkSecretCandidates()) {
    const token = mintCleanerLinkV2(secret, p.visit, p.issuance);
    if (same(createHash("sha256").update(token).digest("hex"), p.hash)) return token;
  }
  return null;
}
function form(raw: unknown): Record<string, string> | null {
  const entries = typeof raw === "string" ? Array.from(new URLSearchParams(raw)) : raw && typeof raw === "object" ? Object.entries(raw) : [];
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of entries) {
    if (typeof value !== "string" || key in fields) return null;
    fields[key] = value;
  }
  return fields;
}
export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const end = (n: number) => res.status(n).end();
  try {
    const origin = process.env.SMS_PUBLIC_ORIGIN || "https://www.gatehousehomecleaning.com";
    const path = req.url ?? "";
    const url = new URL(path, origin);
    if (!origin.startsWith("https://") || url.origin !== origin || url.pathname !== "/api/visit" || url.searchParams.get("sms") !== "1") return end(400);
    const job = url.searchParams.get("open");
    if (req.method === "GET" && job) {
      const until = url.searchParams.get("until") ?? "", sig = url.searchParams.get("sig") ?? "", secret = process.env.SMS_LINK_SECRET;
      if (!secret || !uuid.test(job) || !/^\d{10}$/.test(until) || Number(until) <= Date.now() / 1000) return end(410);
      const p = await dbRpc<Payload>("gh_sms_link", { job });
      if (!p || !binding(p) || !same(linkMac(job, until, binding(p), secret), sig)) return end(410);
      let location: string;
      if (p.audience === "cleaner") {
        const ct = cleanerToken(p); if (!ct) return end(410);
        location = "/cleaner?ct=" + ct;
      } else {
        const key = process.env.BOOKING_LINK_SECRET || process.env.STRIPE_SECRET_KEY;
        if (!key) return end(503);
        const u = new URL(clientVisitLink(key, { bid: p.booking, email: p.email }));
        location = u.pathname + u.search + (["complete", "payment_reminder"].includes(p.kind) ? "#report" : "");
      }
      res.setHeader("Location", location); return end(303);
    }
    if (req.method === "GET" && url.search === "?sms=1") {
      const secret = process.env.SMS_CRON_SECRET || process.env.CRON_SECRET;
      if (!secret || !same(String(req.headers.authorization ?? ""), "Bearer " + secret)) return end(403);
      // Reuse the authenticated minute tick without depending on a text
      // job, phone number, opt-in or successful Quo call. Never run the
      // production email sweep on a pilot wake-up.
      const now = Date.now();
      const emailTick = process.env.VERCEL_ENV === "production" && Math.floor(now / 60000) % 5 === 0;
      const results = await Promise.allSettled([dispatchQuo(), emailTick ? sendVisitReminders(now) : 0]);
      return end(results.some(r => r.status === "rejected") ? 503 : 200);
    }
    if (req.method !== "POST") return end(405);
    const fields = form(req.body);
    if (!String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded") || !fields ||
      !validSignature(origin + path, fields, process.env.TWILIO_AUTH_TOKEN ?? "", String(req.headers["x-twilio-signature"] ?? "")) ||
      fields.AccountSid !== process.env.TWILIO_ACCOUNT_SID || !sidPattern.test(fields.MessageSid ?? "")) return end(403);
    const statusJob = url.searchParams.get("status");
    if (statusJob && uuid.test(statusJob)) {
      if (!["queued", "sending", "sent", "delivered", "undelivered", "failed"].includes(fields.MessageStatus)) return end(204);
      const stored = await dbRpc("gh_sms_delivery", {
        job: statusJob, provider_sid: fields.MessageSid, delivery_status: fields.MessageStatus,
        code: /^\d{1,8}$/.test(fields.ErrorCode ?? "") ? fields.ErrorCode : null
      });
      return end(stored ? 204 : 503);
    }
    if (url.search !== "?sms=1" || fields.To !== process.env.TWILIO_SMS_NUMBER || !process.env.TWILIO_SMS_NUMBER) return end(403);
    const word = (fields.OptOutType || fields.Body || "").trim().toUpperCase();
    const command = ["STOP", "STOPALL", "END", "QUIT", "UNSUBSCRIBE", "CANCEL", "REVOKE", "OPTOUT"].includes(word) ? "STOP" :
      ["START", "UNSTOP"].includes(word) ? "START" : word === "HELP" ? "HELP" : null;
    const number = normalizePhone(fields.From);
    if (command && number) {
      // A delayed START must never lift a more recent STOP. Twilio's message
      // resource provides the provider timestamp; fail closed until verified.
      let eventTime: string | null = null;
      if (command === "START") {
        const credentials = Buffer.from(fields.AccountSid + ":" + process.env.TWILIO_AUTH_TOKEN).toString("base64");
        const received = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + fields.AccountSid + "/Messages/" + fields.MessageSid + ".json", {
          headers: { Authorization: "Basic " + credentials }, signal: AbortSignal.timeout(4000),
        });
        if (!received.ok) return end(503);
        const record = await received.json();
        if (record.direction !== "inbound" || record.from !== number || record.to !== fields.To ||
          record.sid !== fields.MessageSid || !Number.isFinite(Date.parse(record.date_created))) return end(503);
        eventTime = new Date(record.date_created).toISOString();
      }
      const stored = await dbRpc("gh_sms_keyword", { provider_sid: fields.MessageSid, number, command, event_time: eventTime });
      if (!stored) return end(503);
    }
    res.setHeader("Content-Type", "text/xml");
    return res.status(200).end("<Response/>");
  } catch { return end(503); }
}
