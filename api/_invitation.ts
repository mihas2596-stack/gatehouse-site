import { MAX_QUOTE_CENTS, MIN_QUOTE_CENTS } from "../src/config/privateQuote.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { SERVICE_ZIPS } from "../src/config/service-area.js";
import { gatehouseSiteOrigin } from "./_origin.js";
import { todayInNewYork } from "./_visit_date.js";
import type { Checklist } from "./_room_report.js";
import type { WorkRoom } from "./_work_scope.js";

const money = z.number().int().min(MIN_QUOTE_CENTS).max(MAX_QUOTE_CENTS);
const fields = z.object({
  email: z.string().trim().email().max(255).toLowerCase(),
  zip: z.string().refine(z => SERVICE_ZIPS.has(z)), amount_cents: money,
  promo_amount_cents: money.optional(),
  bedrooms: z.number().int().min(1).max(5), full_baths: z.number().int().min(1).max(5),
  half_baths: z.number().int().min(0).max(2), windows: z.number().int().min(0).max(40),
  all_windows: z.literal(true).optional(),
  pets: z.boolean(), garage: z.boolean(), basement: z.boolean(), laundry: z.boolean(),
});
const payload = fields.extend({ id: z.string().uuid(), exp: z.number(), promo_digest: z.string().optional() });
export type Invitation = z.infer<typeof payload>;
const digest = (str: string) => createHash("sha256").update(str).digest();
const key = (secret: string) => digest("gatehouse/deep-quote/v1/" + gatehouseSiteOrigin() + "/" + secret);

export function createInvitation(input: unknown, secret: string, now = Date.now()) {
  const parsed = fields.safeParse(input);
  if (!secret || !parsed.success || (parsed.data.all_windows && parsed.data.windows !== 0) || (parsed.data.promo_amount_cents ?? 0) >= parsed.data.amount_cents) return null;
  const code = parsed.data.promo_amount_cents ? randomBytes(6).toString("hex").toUpperCase() : undefined;
  const invitation: Invitation = { ...parsed.data, id: randomUUID(), exp: now + 72 * 3600000,
    ...(code ? { promo_digest: digest(code).toString("hex") } : {}) };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(invitation)), cipher.final()]);
  const token = Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
  return { url: gatehouseSiteOrigin() + "/quote#invite=" + token, ...(code ? { promo_code: code } : {}) };
}

export function readInvitation(token: unknown, now = Date.now()): Invitation | null {
  const secret = process.env.ADMIN_TOKEN;
  if (!secret || typeof token !== "string" || !/^[A-Za-z0-9_-]{60,1600}$/.test(token)) return null;
  try {
    const bytes = Buffer.from(token, "base64url");
    if (bytes.toString("base64url") !== token) return null;
    const decipher = createDecipheriv("aes-256-gcm", key(secret), bytes.subarray(0,12));
    decipher.setAuthTag(bytes.subarray(12,28));
    const value = payload.parse(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString("utf8")));
    return value.exp > now ? value : null;
  } catch { return null; }
}

export function promoMatches(offer: Invitation, code: unknown) {
  return offer.promo_digest ? typeof code === "string" && code.length < 32 &&
    timingSafeEqual(digest(code.trim().toUpperCase()), Buffer.from(offer.promo_digest, "hex")) : !code;
}

// Do not return the recipient, booking ID, promo or discounted amount
// to a visitor who has supplied only the invitation.
export function quotePreview(offer: Invitation, code: unknown) {
  const { email, id, promo_digest, promo_amount_cents, ...scope } = offer;
  if (code && !promoMatches(offer, code)) return null;
  return { ...scope, has_promo: !!promo_digest, ...(code ? { promo_amount_cents } : {}) };
}

export function addAgreedRooms(rooms: WorkRoom[], o: Invitation) {
  const items = (...labels: string[]) => labels.map(label => ({ label, done: false }));
  if (o.basement) rooms.push({ name: "Finished basement", items: items("Reachable surfaces dusted", "Floors vacuumed and mopped where suitable") });
  if (o.laundry) rooms.push({ name: "Laundry room", items: items("Appliance exteriors and surfaces wiped", "Floor cleaned") });
  if (o.garage) rooms.push({ name: "Garage", items: items("Floor swept", "Cobwebs removed", "Reachable surfaces wiped") });
  let extras = rooms.find(r => r.name === "Additional agreed work");
  if (!extras) { extras = { name: "Additional agreed work", items: [] }; rooms.push(extras); }
  extras.items.push(...items("Baseboards and doors wiped", "Reachable ceiling fans and vents dusted",
    "Under accessible furniture cleaned", "Stairs cleaned", ...(o.all_windows ? ["All safely reachable interior windows cleaned"] : []),
    ...(o.windows || o.all_windows ? ["Blinds and window sills cleaned"] : [])));
}

type AccessVisit = { visit_date?: string | null; window?: string | null; cleaner_id?: string | null;
  cleaner_profile?: { partner?: { id: string } } | null; checklist?: Checklist | null; reclean_status?: string | null };
export function emailAccessStamp(row: AccessVisit) {
  return [row.visit_date, row.window, row.cleaner_id, row.cleaner_profile?.partner?.id].join("|");
}
export function awaitingEmail(row: AccessVisit) {
  return !!row.checklist?.email_only && !row.checklist.started_at &&
    (!row.cleaner_id || row.visit_date !== todayInNewYork(Date.now()) || row.checklist.email_access !== emailAccessStamp(row));
}
