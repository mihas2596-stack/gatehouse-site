import { createHash } from "node:crypto";

// The browser consumes its opt-in once. Also collapse overlapping requests
// on a warm instance. A prior card_confirmed is not a delivery receipt:
// Stripe's webhook can record it before the browser returns.
const attempted = new Set<string>();
const gaIds = /^(\d{1,10}\.[1-9]\d{8,10})\|([1-9]\d{8,10})$/;

export async function measureVerifiedCard(
  header: string | string[] | undefined,
  bookingId: string,
): Promise<void> {
  const secret = process.env["GA4_API_SECRET"]?.trim();
  if (!secret || process.env["VERCEL_ENV"] !== "production" || typeof header !== "string") return;
  const ids = gaIds.exec(header);
  if (!ids) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const key = createHash("sha256").update(bookingId).digest("hex");
    if (attempted.has(key)) return;
    if (attempted.size >= 2048) attempted.delete(attempted.values().next().value!);
    attempted.add(key);

    // No page URL, referrer, Stripe identifiers or booking data in GA4.
    const params = new URLSearchParams({ measurement_id: "G-MCVGYRQZWG", api_secret: secret });
    const controller = new AbortController();
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, 350);
    });
    await Promise.race([
      deadline,
      fetch(`https://www.google-analytics.com/mp/collect?${params}`, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: ids[1],
          consent: { ad_user_data: "DENIED", ad_personalization: "DENIED" },
          events: [{ name: "gh_card_saved", params: { session_id: Number(ids[2]), form_type: "quote" } }],
        }),
      }),
    ]);
  } catch {
    // Never retry, log the secret-bearing URL or interrupt a verified setup.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
