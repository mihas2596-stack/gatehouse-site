// ../api/_db.ts
function dbConfig() {
  const url = process.env["SUPABASE_URL"];
  const key = process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!url || !key) return null;
  return { url: url.replace(/\/$/, ""), key };
}
var dbConfigured = () => dbConfig() !== null;
async function rest(cfg2, path, init = {}) {
  const { prefer, ...restInit } = init;
  let response;
  try {
    response = await fetch(`${cfg2.url}/rest/v1/${path}`, {
      ...restInit,
      headers: {
        apikey: cfg2.key,
        Authorization: `Bearer ${cfg2.key}`,
        "Content-Type": "application/json",
        ...prefer ? { Prefer: prefer } : {},
        ...restInit.headers ?? {}
      },
      signal: AbortSignal.timeout(15e3)
    });
  } catch {
    return { ok: false, status: 0, data: null };
  }
  let data = null;
  let text = "";
  try {
    text = await response.text();
  } catch {
    return { ok: response.ok, status: response.status, data: null };
  }
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: response.ok, status: response.status, data };
}
async function dbSelectStrict(table, query) {
  const cfg2 = dbConfig();
  if (!cfg2) return { ok: false, rows: [] };
  const r = await rest(cfg2, `${table}?${query}`);
  if (!r.ok || !Array.isArray(r.data)) return { ok: false, rows: [] };
  return { ok: true, rows: r.data };
}
async function dbInsert(table, row) {
  const cfg2 = dbConfig();
  if (!cfg2) return null;
  const r = await rest(cfg2, table, {
    method: "POST",
    body: JSON.stringify(row),
    prefer: "return=representation"
  });
  if (!r.ok || !Array.isArray(r.data) || !r.data[0]) return null;
  return r.data[0];
}
async function logEventStrict(visitId, bookingId, actor, event, detail) {
  if (!dbConfigured()) return false;
  const inserted = await dbInsert("gh_events", {
    visit_id: visitId,
    booking_id: bookingId,
    actor,
    event,
    detail: detail ?? null
  });
  return inserted !== null;
}
var MAX_PHOTO_BYTES = 15 * 1024 * 1024;

// check-quo-readiness.mjs
import { pathToFileURL } from "node:url";
var api = "https://api.quo.com";
var version = "2026-03-30";
var publicNumber = "+17705258599";
var production = "https://www.gatehousehomecleaning.com";
var events = ["message.delivered", "message.failed", "message.received", "message.undelivered"];
async function checkQuo(env2, request = fetch) {
  const inbox = env2.QUO_PHONE_NUMBER_ID;
  if (!env2.QUO_API_KEY || !/^PN[A-Za-z0-9_-]{1,128}$/.test(inbox || "")) {
    throw new Error("Set QUO_API_KEY and QUO_PHONE_NUMBER_ID in the private environment.");
  }
  const pilot = env2.QUO_SMS_MODE === "pilot";
  const origin2 = pilot ? env2.QUO_PILOT_SITE_ORIGIN : production;
  if (pilot && (!/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.gatehousehomecleaning\.com$/.test(origin2 || "") || origin2 === production)) {
    throw new Error("Set the dedicated Gatehouse pilot origin before checking the pilot.");
  }
  const url = origin2 + "/api/resend-webhook?provider=quo";
  async function get2(path, label) {
    try {
      const response = await request(api + path, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(1e4),
        headers: { Authorization: env2.QUO_API_KEY, "Quo-Api-Version": version }
      });
      if (!response.ok) return { error: label + " HTTP " + Number(response.status) };
      const json = await response.json();
      return { data: json.data };
    } catch {
      return { error: label + " request could not be verified" };
    }
  }
  const [registration, number, hooks] = await Promise.all([
    get2("/a2p-registration", "registration"),
    get2("/phone-numbers/" + inbox + "?include=restrictions", "number"),
    get2("/webhooks", "webhooks")
  ]);
  const errors = [registration, number, hooks].map((response) => response.error).filter(Boolean);
  const reg = registration.data;
  const sender = number.data;
  const matches = Array.isArray(hooks.data) ? hooks.data.filter((hook2) => hook2?.url === url) : [];
  const hook = matches[0];
  const checks = {
    soleProprietorApproved: reg?.status === "approved" && reg.draft === false && reg.type === "sole-prop",
    registeredSenderMatches: reg?.assignedPnId === inbox && sender?.id === inbox && sender.phoneNumber === publicNumber,
    usMessagingPermitted: sender?.restrictions?.messaging?.US === "unrestricted",
    exactWebhookEnabled: matches.length === 1 && hook.status === "enabled" && hook.apiVersion === version && Array.isArray(hook.events) && hook.events.length === events.length && events.every((event) => hook.events.includes(event)) && Array.isArray(hook.resourceIds) && hook.resourceIds.length === 1 && hook.resourceIds[0] === inbox
  };
  return { verified: errors.length === 0 && Object.values(checks).every(Boolean), target: pilot ? "pilot" : "production", checks, errors };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) throw new Error("This read-only check takes no arguments.");
    const result = await checkQuo(process.env);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.verified ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

// ../api/_email_delivery.ts
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
function encryptionKey(secretKey, bookingId, kind) {
  return createHash("sha256").update(`gatehouse-email:${kind}:${bookingId}:${process.env.BOOKING_LINK_SECRET || secretKey}`).digest();
}
function seal(body, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
function open(sealed, key) {
  const bytes = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}
async function sendPreparedClientEmail(input) {
  const { bookingId, visitId, kind, providerKey } = input;
  let body = input.body;
  if (dbConfigured() && visitId) {
    const event = `${kind}_email_prepared`;
    const prior = await dbSelectStrict(
      "gh_events",
      `booking_id=eq.${encodeURIComponent(bookingId)}&event=eq.${event}&order=id.asc&limit=1`
    );
    if (!prior.ok) return { ok: false, error: "email_snapshot_unreadable" };
    let snapshot = prior.rows.find((row) => row.event === event)?.detail;
    const key = encryptionKey(input.secretKey, bookingId, kind);
    if (!snapshot) {
      snapshot = { sealed: seal(body, key), prepared_at: (/* @__PURE__ */ new Date()).toISOString() };
      if (!await logEventStrict(visitId, bookingId, "system", event, snapshot)) {
        return { ok: false, error: "email_snapshot_unsaved" };
      }
    }
    const age = Date.now() - Date.parse(snapshot.prepared_at);
    if (!Number.isFinite(age) || age < 0 || age >= 23.9 * 36e5) {
      return { ok: false, error: "email_delivery_lookup_required" };
    }
    try {
      body = open(snapshot.sealed, key);
    } catch {
      return { ok: false, error: "email_snapshot_unreadable" };
    }
  }
  try {
    const idempotencyKey = kind.startsWith("reminder-") || kind.startsWith("visit-") ? `gh-${kind}` : `gh-${kind === "receipt" ? "receipt" : "payment-failed"}-${bookingId}`;
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      body,
      headers: {
        Authorization: `Bearer ${providerKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey
      },
      signal: AbortSignal.timeout(15e3)
    });
    if (!response.ok) return { ok: false, error: "email_delivery_failed" };
    const result = await response.json();
    return typeof result.id === "string" && result.id ? { ok: true, id: result.id } : { ok: false, error: "email_id_missing" };
  } catch {
    return { ok: false, error: "email_delivery_unknown" };
  }
}

// ../src/config/reclean.ts
var ISSUE_STEPS = "Open \u201CReport an issue\u201D and send your message.";
var ISSUE_CONFIRMATION = "Wait for confirmation that automatic payment is paused for this visit.";

// ../src/lib/bookingFrequency.ts
function bookingFrequencyLabel(value) {
  return value === "onetime" ? "One-time" : value === "every2weeks" ? "Every other week" : "";
}

// ../api/_email_copy.ts
var esc = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
var paymentReviewCopy = `You have 24 hours after we send your photo report to approve payment or report an issue. If you do neither, we\u2019ll charge your card at the next scheduled billing time after that window.

${ISSUE_STEPS} ${ISSUE_CONFIRMATION} Only your new approval can authorize payment (closing the issue does not restart it).`;
function emailDocument(options) {
  const paragraphs = options.paragraphs.flatMap((p) => p.split("\n\n")).filter(Boolean);
  const paragraph = (p) => `<p style="margin:14px 0;">${esc(p).replace(/\n/g, "<br>")}</p>`;
  const position = options.actionAfter ?? 2;
  const action = options.action ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;max-width:100%;"><tr><td style="background:#904b29;border-radius:8px;text-align:center;"><a href="${esc(options.action.url)}" style="display:block;padding:14px 20px;color:#fff;font-size:18px;line-height:1.35;font-weight:bold;text-decoration:none;">${esc(options.action.label)}</a></td></tr></table>` : "";
  const notes = [
    options.action && options.linkNote !== false && "Keep this link private.",
    options.supportNote !== false && "Questions? Reply to this email."
  ].filter(Boolean).join(" ");
  return `<div lang="en" style="font-family:Arial,sans-serif;max-width:540px;margin:0 auto;padding:16px;color:#292725;font-size:18px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;"><p style="margin:0 0 12px;font-size:16px;font-weight:bold;color:#35563d;">Gatehouse Home Cleaning</p><h1 style="font-size:26px;line-height:1.2;margin:0 0 12px;">${esc(options.heading)}</h1>` + (options.firstName && !["there", "Gatehouse"].includes(options.firstName) ? `<p style="margin:0;">Hi ${esc(options.firstName)},</p>` : "") + paragraphs.slice(0, position).map(paragraph).join("") + action + paragraphs.slice(position).map(paragraph).join("") + (notes ? `<p style="border-top:1px solid #e6d8c9;padding-top:12px;font-size:16px;color:#4c4945;">${notes}</p>` : "") + "</div>";
}
function reviewMessage(firstName, link, heading, paragraphs) {
  const label = "View report";
  return {
    text: [
      `Hi ${firstName},`,
      heading,
      paragraphs[0],
      `${label}:
${link}`,
      ...paragraphs.slice(1),
      "Keep this link private.",
      "Gatehouse Home Cleaning"
    ].join("\n\n") + "\n",
    html: emailDocument({ firstName, heading, paragraphs, action: { url: link, label }, actionAfter: 1, supportNote: false })
  };
}
function reportEmail(options) {
  const amount = options.amount || "the visit amount shown on your report";
  const frequency = bookingFrequencyLabel(options.frequency);
  const approval = `\u201CApprove & pay\u201D charges your card ${amount}${frequency ? ` (${frequency})` : ""} immediately.`;
  const paragraphs = options.autoChargeBlocked ? [
    "Automatic charging is blocked for this visit. Only you can approve payment.",
    approval,
    `Something still wrong? ${ISSUE_STEPS}`
  ] : [
    options.deadline ? `Review by ${options.deadline} (Atlanta time).` : "Please review your report within 24 hours.",
    approval,
    `Something wrong? ${ISSUE_STEPS} ${ISSUE_CONFIRMATION} It won\u2019t restart on its own.`,
    "If you do neither within 24 hours after we send your report, we\u2019ll charge your card at the next scheduled billing time."
  ];
  paragraphs[0] += options.lockedUp ? "\nYour cleaner confirmed they locked up and left your home." : "\nYour cleaner has finished the visit. Check each room for completed or skipped work.";
  return reviewMessage(options.firstName, options.link, "Your cleaning report is ready", paragraphs);
}
function emailReviewDeadline(deadlineMs) {
  return Number.isFinite(deadlineMs) ? new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  }).format(deadlineMs) : "";
}
function reportReminderEmail(options) {
  const deadline = emailReviewDeadline(options.issueDeadlineMs);
  const heading = "Your cleaning report is waiting";
  const remaining = options.nowMs < options.issueDeadlineMs;
  const paragraphs = remaining ? [
    `Review by ${deadline} (Atlanta time).`,
    `Choose \u201CApprove & pay\u201D to pay now. Something wrong? ${ISSUE_STEPS} ${ISSUE_CONFIRMATION} It won\u2019t restart on its own.`,
    "If you do neither within 24 hours after we sent your report, we\u2019ll charge your card at the next scheduled billing time."
  ] : [
    "The 24-hour review period has ended. Check your payment status on your visit page.",
    "If you didn\u2019t approve or report an issue, your card may be charged at the next scheduled billing time."
  ];
  return reviewMessage(options.firstName, options.link, heading, paragraphs);
}

// <stdin>
import { randomUUID } from "node:crypto";
var env = process.env;
var tag = "qa-4fa03a46-1231";
var origin = "https://prsrymygmmpqwvzdmeuz.supabase.co";
function guard(ok) {
  if (!ok) throw new Error("Isolated verification stopped");
}
guard(env.VERCEL_ENV === "preview" && env.VERCEL_GIT_COMMIT_REF === "work/quo-service-sms-20261211" && env.SUPABASE_URL?.replace(/\/$/, "") === origin && env.SUPABASE_SERVICE_ROLE_KEY && !["live", "pilot"].includes(env.SMS_MODE || "") && env.QUO_SMS_MODE !== "live" && Date.now() < Date.parse("2026-12-31T13:00:00Z"));
var cfg = await dbSelectStrict("gh_quo_settings", "select=live_enabled,test_enabled&limit=2");
guard(cfg.ok && cfg.rows.length === 1 && cfg.rows[0].live_enabled === false && cfg.rows[0].test_enabled === false);
var re = env.RESEND_API_KEY;
guard(/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || ""));
var raw = globalThis.fetch.bind(globalThis);
var signal = () => AbortSignal.timeout(12e3);
var report = async (event, data) => guard(await logEventStrict(null, tag, "system", "qa_sandbox_" + event, data));
var get = async (url, headers) => {
  try {
    const r = await raw(url, { redirect: "error", signal: signal(), headers });
    return { http: r.status, data: r.ok ? await r.json() : null };
  } catch {
    return { http: 0, data: null };
  }
};
async function preflight() {
  const result = { testDatabase: true, smsDispatch: false };
  if (re) {
    const hooks = await get("https://api.resend.com/webhooks", { Authorization: "Bearer " + re });
    result.resendList = hooks.http;
    if (Array.isArray(hooks.data?.data)) {
      const list = hooks.data.data.filter((x) => x.status === "enabled");
      result.resendEnabled = list.length;
      const used = list.filter((x) => x.endpoint === "https://www.gatehousehomecleaning.com/api/resend-webhook");
      result.appEndpoint = used.length;
      result.coverage = Object.fromEntries(["email.delivery_delayed", "email.bounced", "email.failed", "email.suppressed", "email.delivered", "email.received"].map((e) => [e, used.some((x) => x.events.includes(e))]));
    }
  } else result.resendList = null;
  if (env.QUO_API_KEY && env.QUO_PHONE_NUMBER_ID) {
    const chk = await checkQuo({ ...env, QUO_SMS_MODE: "off" });
    result.quo = chk.checks;
    result.pilotQuo = (await checkQuo({ ...env, QUO_SMS_MODE: "pilot" })).checks;
  } else result.quo = null;
  return result;
}
var ready = await preflight();
await report("pilot", ready);
var safeName = (s) => typeof s === "string" && /^[a-z_]{1,50}$/.test(s) ? s : "other";
var sendHttp = [];
var sendIssue = [];
var observe = async (r) => {
  let body = await r.clone().json().catch(() => ({}));
  return body;
};
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(String(input)), verb = init.method || "GET";
  if (u.origin === origin && /^\/rest\/v1\/gh_(visits|events)$/.test(u.pathname) && ["GET", "POST"].includes(verb)) {
    if (verb === "POST") guard(JSON.parse(String(init.body)).booking_id?.startsWith(tag));
    return raw(input, { ...init, redirect: "error" });
  }
  if (u.origin === "https://api.resend.com" && u.pathname === "/emails" && verb === "POST") {
    const body = JSON.parse(String(init.body));
    guard(body.to?.length === 1 && ["delivered@resend.dev", "bounced@resend.dev"].includes(body.to[0]) && !body.bcc && !body.cc && !body.reply_to && !body.attachments && body.subject.startsWith("[QA 4fa03a46]") && !/\?(?:ct|bt)=/.test(String(init.body)));
    const r = await raw(input, { ...init, redirect: "error" });
    sendHttp.push(r.status);
    if (!r.ok) {
      const e = await observe(r);
      sendIssue.push(safeName(e.name));
    }
    return r;
  }
  throw new Error("Unexpected network request");
};
async function mailTest() {
  if (!re) return;
  const time = Date.parse("2027-01-03T16:00:00Z");
  const info = { firstName: "Sandbox", link: "https://example.invalid/test-only" };
  const results = [];
  for (const kind of ["delivered", "bounced"]) {
    const copy = kind === "delivered" ? reportEmail({ ...info, amount: "$300", deadline: emailReviewDeadline(time), autoChargeBlocked: false }) : reportReminderEmail({ ...info, nowMs: time - 36e5, issueDeadlineMs: time });
    guard(copy.text.includes("Atlanta time"));
    const args = {
      secretKey: randomUUID(),
      providerKey: re,
      bookingId: tag,
      visitId: null,
      kind: "reminder-" + tag + "-" + kind,
      body: JSON.stringify({ from: "Gatehouse Home Cleaning <info@gatehousehomecleaning.com>", to: [kind + "@resend.dev"], subject: "[QA 4fa03a46] Sandbox " + kind, ...copy })
    };
    const first = await sendPreparedClientEmail(args);
    if (!first.ok) break;
    const retry = await sendPreparedClientEmail(args);
    guard(retry.ok && retry.id === first.id && /^[0-9a-f-]{36}$/i.test(first.id));
    let code = 0, status = "";
    for (let i = 0; i < 4; i++) {
      await new Promise((done) => setTimeout(done, 2500));
      const r = await get("https://api.resend.com/emails/" + first.id, { Authorization: "Bearer " + re });
      code = r.http;
      status = safeName(r.data?.last_event);
      if (!r.data || status === kind) break;
    }
    results.push({ kind, sameId: true, code, status });
  }
  await report("pilotmail", { sendHttp, sendIssue, results });
}
await mailTest().catch(() => report("pilotmail_error", { sendHttp, sendIssue }));
globalThis.fetch = raw;
