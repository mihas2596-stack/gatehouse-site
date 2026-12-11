import { dbRpc } from "./_db.js";
import { normalizePhone } from "./_sms.js";

const stopWords = new Set(["STOP", "STOPALL", "END", "QUIT", "CANCEL", "UNSUBSCRIBE", "REVOKE", "OPTOUT", "OPT OUT"]);
// The carrier handles exact keywords. Also honor clear written withdrawals locally.
// Phrases such as "cancel my visit" or "please do not stop" do not revoke SMS.
function requestsStop(word: string) {
  const normalized = word.replace(/[.!?]+$/, "").replace(/’/g, "'").replace(/\s+/g, " ").trim();
  if (stopWords.has(normalized)) return true;
  return /^(?:PLEASE )?(?:STOP(?: (?:TEXTING|MESSAGING)(?: ME)?| (?:SENDING )?(?:ME )?(?:TEXTS|MESSAGES))?|UNSUBSCRIBE(?: ME)?|(?:DO NOT|DON'T) (?:TEXT|MESSAGE) ME|REMOVE ME FROM (?:YOUR|THE) (?:TEXT|SMS|MESSAGING|CONTACT) LIST)(?: PLEASE)?$/.test(normalized);
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export async function handleQuoEvent(input: unknown, inbox: string): Promise<number> {
  const event = object(input);
  const data = object(event.data);
  const context = object(data.context);
  const message = object(data.resource);
  const type = event.type;
  if (typeof type !== "string") return 400;
  if (!["message.received", "message.delivered", "message.failed", "message.undelivered"].includes(type)) return 204;
  if (!context.phoneNumberId) return 400;
  if (context.phoneNumberId !== inbox) return 204;
  // Subscriptions cover the shared Quo inbox even when the local worker is off.
  // A pilot receiver may only persist activity from its single authorized test conversation.
  const pilotReceiver = process.env.VERCEL_ENV !== "production" || process.env.QUO_SMS_MODE === "pilot" ||
    Boolean(process.env.QUO_PILOT_SITE_ORIGIN);
  if (pilotReceiver) {
    const allowed = normalizePhone(process.env.QUO_PILOT_PHONE);
    const recipients = context.recipientIdentifiers;
    if (!allowed || !Array.isArray(recipients) || recipients.length !== 1) return 204;
    const participant = type === "message.received" ? context.senderIdentifier : recipients[0];
    if (normalizePhone(participant) !== allowed) return 204;
  }
  if (typeof message.id !== "string" || !/^AC[A-Za-z0-9_-]{1,128}$/.test(message.id)) return 400;
  if (type === "message.received") {
    if (message.direction !== "incoming" || typeof message.text !== "string") return 400;
    const word = message.text.trim().toUpperCase();
    const keyword = requestsStop(word) ? "STOP" : ["HELP", "INFO"].includes(word) ? "HELP" :
      ["START", "UNSTOP"].includes(word) ? "START" : null;
    if (!keyword) return 204;
    const phone = normalizePhone(context.senderIdentifier);
    if (!phone) return 204; // Quo also delivers internal, non-phone identifiers.
    if (typeof message.createdAt !== "string" || !Number.isFinite(Date.parse(message.createdAt))) return 400;
    // Quo confirms STOP itself. HELP is surfaced to the owner. Never reply to
    // these via a second automated send or turn a HELP into a subscription.
    return (await dbRpc("gh_quo_keyword", { p_id: message.id, p_phone: phone, p_keyword: keyword,
      p_time: new Date(message.createdAt).toISOString() })) === true ? 204 : 503;
  }
  if (message.direction !== "outgoing") return 400;
  const status = type.slice("message.".length);
  return (await dbRpc("gh_quo_delivery", { p_provider_id: message.id, p_status: status })) === true ? 204 : 503;
}
