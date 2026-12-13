import { createCipheriv, createHash, randomBytes } from "crypto";
import { dbRpc } from "./_db.js";
import { gatehouseSiteOrigin } from "./_origin.js";

// Existing links still work. Never mix credentials from two different visits.
export function bookingReadToken(auth: string | string[] | undefined, legacy: string): string {
  if (auth === undefined) return legacy;
  if (legacy || typeof auth !== "string" || !/^Bearer [A-Za-z0-9._~-]+$/.test(auth)) return "";
  return auth.slice(7);
}

export type SmsVisitScope = { visit?: string; sms_link?: string };

export async function authorizeSmsVisitScope(
  booking: { bid: string; email: string } & SmsVisitScope,
  res: { status(code: number): { json(data: unknown): void } },
): Promise<boolean> {
  // Existing booking emails are authenticated by their existing signed tokens.
  if (booking.visit === undefined && booking.sms_link === undefined) return true;
  if (!booking.visit || !booking.sms_link) {
    res.status(403).json({ ok: false, state: "invalid_link", error: "invalid_booking" });
    return false;
  }
  const live = await dbRpc<{ visit?: string; booking?: string; email?: string }>(
    "gh_quo_open_link", { p_token: booking.sms_link },
  );
  if (live === null) {
    res.status(503).json({ ok: false, error: "status_unavailable" });
    return false;
  }
  if (live.visit === booking.visit && live.booking === booking.bid && live.email === booking.email) return true;
  res.status(403).json({ ok: false, state: "invalid_link", error: "invalid_booking" });
  return false;
}

/** Fresh encrypted link, containing only this visit's verified context. */
export function clientVisitLink(stripeKey: string, booking: { bid: string; email: string; name?: string } & SmsVisitScope, anchor = ""): string {
  const secret = process.env["BOOKING_LINK_SECRET"] || stripeKey;
  const key = createHash("sha256").update(`gatehouse-booking-link:${secret}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ...booking, name: booking.name ?? "", ts: Math.floor(Date.now() / 1000) })), cipher.final()]);
  const token = `v2.${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
  return `${gatehouseSiteOrigin()}/visit?bt=${token}${anchor}`;
}
