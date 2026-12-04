// Owner auth actions (owner order 2026-10-24) + quote test-price check.
// One file hosts three actions because the Vercel Hobby plan allows only
// 12 serverless functions per deployment and the site already uses all of
// them (2026-10-24: two login endpoints pushed the count to 14 and every
// deploy failed until they were merged here).
//   POST { action: "send" } (or no action) -> emails a 24-hour login
//     link to the owner address (OWNER_NOTIFICATION_EMAIL env, see
//     api/_owner_email.ts). The
//     recipient is never taken from the caller, so the endpoint cannot be
//     used to mail links to anyone else, and it always answers ok:true on
//     throttle so a caller cannot probe whether a link was just sent.
//   POST { action: "verify", ol } -> { ok: true, session } when the link
//     token verifies, else 401. The session token (os1, 30 days) is what the
//     /owner page then sends as its Bearer token.
//   GET ?token= -> verifies an owner test-price token's signature and
//     expiry WITHOUT creating anything (folded from test-price-check.ts).
//   GET ?notfound=1 -> the branded 404 page (N2, folded from
//     api/not-found.ts on 09.11.2026 — the Hobby plan allows only 12
//     serverless functions and the extra file pushed the count to 13).
// Throttle: at most one link email per 5 minutes (gh_events journal). If
// the database is unavailable the throttle fails open — the panel itself
// needs the database anyway, so this only matters for the send step.
import { dbSelect, logEvent } from "./_db.js";
import { ownerNotificationEmail, ownerPanelUrl } from "./_owner_email.js";
import { mintOwnerLoginToken, mintOwnerSessionToken, verifyOwnerLoginToken } from "./_owner_auth.js";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { notFoundHandler } from "./_not_found.js";
import { isAllowedOrigin } from "./_origin.js";

type Req = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

const ALLOWED_ORIGINS = [
  "https://gatehousehomecleaning.com",
  "https://www.gatehousehomecleaning.com",
  "http://localhost:8080",
];

const FROM_EMAIL = "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>";
const THROTTLE_MS = 5 * 60 * 1000;

export default async function handler(req: Req, res: Res) {
  // Temporary read-only preview diagnostics. Never active in production.
  if (req.method === "GET" && req.query?.["readiness_probe"] === "1") {
    res.setHeader("Cache-Control", "no-store");
    if (process.env.VERCEL_ENV !== "preview") return res.status(404).json({ ok: false });
    const stripe = process.env.STRIPE_SECRET_KEY ?? "";
    const db = process.env.SUPABASE_URL ?? "";
    const dbTest = db.replace(/\/$/, "") === "https://prsrymygmmpqwvzdmeuz.supabase.co";
    const inspect = async (url: string, key: string, supabase = false) => {
      if (!key) return { http: 0, configured: false };
      try {
        const response = await fetch(url, { headers: { Authorization: "Bearer " + key, ...(supabase ? { apikey: key } : {}) }, signal: AbortSignal.timeout(10000) });
        const data = await response.json().catch(() => ({}));
        return { http: response.status, ...(typeof data.livemode === "boolean" ? { livemode: data.livemode } : {}) };
      } catch { return { http: 0, unavailable: true }; }
    };
    const [payment, database, email] = await Promise.all([
      inspect("https://api.stripe.com/v1/balance", stripe),
      dbTest ? inspect(db.replace(/\/$/, "") + "/rest/v1/gh_visits?select=id&limit=0", process.env.SUPABASE_SERVICE_ROLE_KEY ?? "", true) : Promise.resolve({ skipped: true }),
      inspect("https://api.resend.com/domains", process.env.RESEND_API_KEY ?? "")
    ]);
    return res.status(200).json({ preview: true, stripe_key_mode: stripe.startsWith("sk_test_") ? "test" : stripe.startsWith("sk_live_") ? "live" : "unknown", payment, database_is_gatehouse_test: dbTest, database, email, sms_mode: process.env.SMS_MODE ?? "disabled", publishable_key_mode: (process.env.STRIPE_PUBLISHABLE_KEY ?? "").startsWith("pk_test_") ? "test" : (process.env.STRIPE_PUBLISHABLE_KEY ?? "").startsWith("pk_live_") ? "live" : "missing_or_unknown" });
  }

  // N2 (09.11.2026): the catch-all rewrite in vercel.json points unknown
  // paths here (?notfound=1). Answer with the branded 404 before any
  // origin/auth check — a 404 must not depend on them.
  if (req.query?.["notfound"] === "1") return notFoundHandler(req, res);
  const requestId = Math.random().toString(36).slice(2);
  const json = (status: number, body: Record<string, unknown>) =>
    res.status(status).json({ requestId, ...body });
  const origin = req.headers["origin"];
  if (origin && !isAllowedOrigin(origin, ALLOWED_ORIGINS)) {
    return json(403, { ok: false, error: "origin_not_allowed" });
  }
  if (req.method === "GET") {
    // Quote test-price check (was GET /api/test-price-check): verify the
    // tp1 token's signature + expiry, create nothing.
    const token = typeof req.query?.["token"] === "string" ? (req.query["token"] as string) : "";
    const adminToken = process.env["ADMIN_TOKEN"] ?? "";
    if (!token || !adminToken) return json(200, { ok: false });
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "tp1") return json(200, { ok: false });
    const exp = parseInt(parts[1] ?? "", 10);
    if (!Number.isFinite(exp) || exp * 1000 < Date.now() || exp > Math.floor(Date.now() / 1000) + 48 * 3600) {
      return json(200, { ok: false, expired: true });
    }
    const key = createHash("sha256").update(`gatehouse-test-price:${adminToken}`).digest();
    const expected = createHmac("sha256", key).update(`tp1.${parts[1]}.${parts[2]}`).digest("base64url");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(parts[3] ?? "", "utf8");
    return json(200, { ok: a.length === b.length && timingSafeEqual(a, b) });
  }
  if (req.method !== "POST") return json(405, { ok: false, error: "method_not_allowed" });

  const ADMIN_TOKEN = process.env["ADMIN_TOKEN"] ?? "";
  const RESEND_API_KEY = process.env["RESEND_API_KEY"] ?? "";
  const body = (req.body ?? {}) as Record<string, unknown>;
  const action = typeof body["action"] === "string" ? (body["action"] as string) : "send";
  if (action === "verify") {
    if (!ADMIN_TOKEN) return json(500, { ok: false, error: "server_error" });
    const ol = typeof body["ol"] === "string" ? (body["ol"] as string) : "";
    const nowSec = Math.floor(Date.now() / 1000);
    if (!verifyOwnerLoginToken(ol, ADMIN_TOKEN, nowSec)) {
      return json(401, { ok: false, error: "unauthorized" });
    }
    return json(200, { ok: true, session: mintOwnerSessionToken(ADMIN_TOKEN, nowSec) });
  }
  if (!ADMIN_TOKEN || !RESEND_API_KEY) {
    console.warn(JSON.stringify({ requestId, step: "owner_login_email_unconfigured" }));
    return json(500, { ok: false, error: "server_error" });
  }

  // Throttle: one link email per 5 minutes, silently.
  try {
    const recent = await dbSelect<{ created_at: string }>(
      "gh_events",
      "event=eq.owner_login_link_sent&order=created_at.desc&limit=1",
    );
    const last = recent[0]?.created_at;
    if (last && Date.parse(last) > Date.now() - THROTTLE_MS) {
      return json(200, { ok: true });
    }
  } catch {
    // Throttle check failed — continue; the panel needs the DB anyway.
  }

  const emailFailed = (providerStatus?: number) => {
    console.warn(JSON.stringify({ requestId, step: "owner_login_email_failed", providerStatus }));
    return json(500, { ok: false, error: "email_failed" });
  };

  try {
    const token = mintOwnerLoginToken(ADMIN_TOKEN, Math.floor(Date.now() / 1000));
    const link = new URL(ownerPanelUrl(typeof body.visit === "string" ? body.visit : null));
    link.hash = new URLSearchParams({ ol: token }).toString();

    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: [ownerNotificationEmail()],
        subject: "Gatehouse owner login link",
        text: `Open this link to enter the Gatehouse owner panel (no key needed):\n\n${link}\n\nThe link works for 24 hours. If you did not request it, ignore this email.`,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return emailFailed(r.status);
    await logEvent(null, null, "owner", "owner_login_link_sent");
  } catch {
    return emailFailed();
  }
  return json(200, { ok: true });
}
