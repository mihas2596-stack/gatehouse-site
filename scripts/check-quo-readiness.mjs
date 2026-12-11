// Run with QUO_API_KEY and QUO_PHONE_NUMBER_ID injected by a secret manager.
// Only three authenticated GETs. Never print raw registration, phone, or webhook data.
import { pathToFileURL } from "node:url";

const api = "https://api.quo.com";
const version = "2026-03-30";
const publicNumber = "+17705258599";
const production = "https://www.gatehousehomecleaning.com";
const events = ["message.delivered", "message.failed", "message.received", "message.undelivered"];

export async function checkQuo(env, request = fetch) {
  const inbox = env.QUO_PHONE_NUMBER_ID;
  if (!env.QUO_API_KEY || !/^PN[A-Za-z0-9_-]{1,128}$/.test(inbox || "")) {
    throw new Error("Set QUO_API_KEY and QUO_PHONE_NUMBER_ID in the private environment.");
  }
  const pilot = env.QUO_SMS_MODE === "pilot";
  const origin = pilot ? env.QUO_PILOT_SITE_ORIGIN : production;
  if (pilot && (!/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.gatehousehomecleaning\.com$/.test(origin || "") || origin === production)) {
    throw new Error("Set the dedicated Gatehouse pilot origin before checking the pilot.");
  }
  const url = origin + "/api/resend-webhook?provider=quo";
  async function get(path, label) {
    try {
      const response = await request(api + path, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { Authorization: env.QUO_API_KEY, "Quo-Api-Version": version },
      });
      if (!response.ok) return { error: label + " HTTP " + Number(response.status) };
      const json = await response.json();
      return { data: json.data };
    } catch {
      return { error: label + " request could not be verified" };
    }
  }
  const [registration, number, hooks] = await Promise.all([
    get("/a2p-registration", "registration"), get("/phone-numbers/" + inbox + "?include=restrictions", "number"),
    get("/webhooks", "webhooks"),
  ]);
  const errors = [registration, number, hooks].map(response => response.error).filter(Boolean);
  const reg = registration.data;
  const sender = number.data;
  const matches = Array.isArray(hooks.data) ? hooks.data.filter(hook => hook?.url === url) : [];
  const hook = matches[0];
  const checks = {
    soleProprietorApproved: reg?.status === "approved" && reg.draft === false && reg.type === "sole-prop",
    registeredSenderMatches: reg?.assignedPnId === inbox && sender?.id === inbox && sender.phoneNumber === publicNumber,
    usMessagingPermitted: sender?.restrictions?.messaging?.US === "unrestricted",
    exactWebhookEnabled: matches.length === 1 && hook.status === "enabled" && hook.apiVersion === version
      && Array.isArray(hook.events) && hook.events.length === events.length && events.every(event => hook.events.includes(event))
      && Array.isArray(hook.resourceIds) && hook.resourceIds.length === 1 && hook.resourceIds[0] === inbox,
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
