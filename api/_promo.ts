import { createHash, randomBytes } from "node:crypto";
import { MAX_QUOTE_CENTS, MIN_QUOTE_CENTS } from "../src/config/privateQuote.js";
import { dbInsert, dbSelectStrict } from "./_db.js";
import { gatehouseSiteOrigin } from "./_origin.js";

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const lifetime = 72 * 60 * 60 * 1000;
type Promo = { amount_cents: number; expires_at: number };

export function validPromoAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_QUOTE_CENTS && value <= MAX_QUOTE_CENTS;
}

// Only the owner receives the bearer code. The journal stores a deployment-
// scoped lookup key, never the redeemable value or a customer identifier.
function lookupKey(code: string) {
  return "promo_" + createHash("sha256").update(gatehouseSiteOrigin() + "/" + code).digest("hex");
}

export async function issuePromo(amount_cents: number) {
  const promo_code = Array.from(randomBytes(16), b => alphabet[b & 31]).join("");
  const detail = { amount_cents, expires_at: Date.now() + lifetime };
  const issued = await dbInsert("gh_events", {
    actor: "owner", event: "promo_issued", booking_id: lookupKey(promo_code), detail,
  });
  return issued ? { ...detail, promo_code } : null;
}

export async function lookupPromo(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 32) return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-HJ-NP-Z2-9]{16}$/.test(code)) return null;
  const key = lookupKey(code);
  const result = await dbSelectStrict<{ detail: Promo }>("gh_events",
    `booking_id=eq.${key}&event=eq.promo_issued&actor=eq.owner&select=detail&limit=2`);
  if (!result.ok) return "unavailable";
  const detail = result.rows[0]?.detail;
  if (result.rows.length !== 1 || !detail || !validPromoAmount(detail.amount_cents) ||
      !Number.isSafeInteger(detail.expires_at) || detail.expires_at <= Date.now()) return null;
  return { key, amount_cents: detail.amount_cents, expires_at: detail.expires_at };
}
