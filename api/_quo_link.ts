import { clientVisitLink } from "./_booking_links.js";
import { dbRpc } from "./_db.js";

export async function redeemQuoLink(compactToken: unknown): Promise<{ status: number; bt?: string }> {
  if (typeof compactToken !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(compactToken)) return { status: 410 };
  const bytes = Buffer.from(compactToken, "base64url");
  if (bytes.length !== 16 || bytes.toString("base64url") !== compactToken) return { status: 410 };
  const token = bytes.toString("hex");
  const key = process.env.BOOKING_LINK_SECRET || process.env.STRIPE_SECRET_KEY;
  if (!key) return { status: 503 };
  const match = await dbRpc<{ visit?: string; booking?: string; email?: string }>("gh_quo_open_link", { p_token: token });
  if (match === null) return { status: 503 };
  if (!match?.visit || !match.booking || !match.email) return { status: 410 };
  const link = clientVisitLink(key, { bid: match.booking, email: match.email, visit: match.visit, sms_link: token });
  const bt = new URL(link).searchParams.get("bt");
  return bt ? { status: 200, bt } : { status: 503 };
}
