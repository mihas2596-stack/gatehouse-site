import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import SEO from "@/components/SEO";
import { SERVICE_ZIPS } from "@/config/service-area";
import { requestJson } from "@/lib/requestJson";
import type { Invitation } from "../../api/_invitation";

type Preview = Omit<Invitation, "id" | "promo_digest" | "email"> & { has_promo: boolean };
export type PrivateOffer = Preview & { invite: string; promo_code?: string; extras: string[] };

const dollars = (cents: number) => "$" + (cents / 100).toFixed(cents % 100 ? 2 : 0);
const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;
function privateExtras(q: Preview) {
  return [
    q.windows > 0 && `${count(q.windows, "interior window")} with blinds and sills`,
    q.pets && "Extra pet hair removal (pet waste excluded)",
    q.basement && "Finished basement · reachable surfaces and floors",
    q.laundry && "Laundry room · appliance exteriors, surfaces and floor",
    q.garage && "Garage · sweep floor, remove cobwebs and wipe reachable surfaces",
  ].filter((item): item is string => !!item);
}

function validPreview(q: Preview, code?: string) {
  const amount = q.promo_amount_cents;
  const inRange = (n: number, max: number, min = 0) => Number.isInteger(n) && n >= min && n <= max;
  return q && SERVICE_ZIPS.has(q.zip) && inRange(q.amount_cents, 300000, 10000) &&
    inRange(q.bedrooms, 5, 1) && inRange(q.full_baths, 5, 1) && inRange(q.half_baths, 2) &&
    inRange(q.windows, 40) && [q.has_promo, q.pets, q.garage, q.basement, q.laundry].every(v => typeof v === "boolean") &&
    Number.isFinite(q.exp) && q.exp > Date.now() &&
    (code ? q.has_promo && amount !== undefined && inRange(amount, q.amount_cents - 1, 10000) : amount === undefined);
}

async function preview(invite: string, code?: string) {
  const { response, data } = await requestJson<{ ok?: boolean; quote?: Preview }>("/api/send-contact-email", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "preview_invite", invite, promo_code: code }),
  }, 15000);
  if (response.status === 400) return null;
  if (!response.ok || !data?.ok || !data.quote || !validPreview(data.quote, code)) throw new Error("preview_unavailable");
  return data.quote;
}

// Never open the public calculator or restore a public draft from an
// invitation. Only a verified price unlocks the visit request form.
export function PrivateQuote({ invite, children }: { invite: string; children: (offer: PrivateOffer) => ReactNode }) {
  const [quote, setQuote] = useState<Preview>();
  const [status, setStatus] = useState<"loading" | "invalid" | "offline" | "ready">("loading");
  const [attempt, setAttempt] = useState(0);
  const [code, setCode] = useState("");
  const [applied, setApplied] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  useLayoutEffect(() => {
    // Keep only a marker on refresh. A reload asks for the original email
    // instead of quoting this home at the public rate.
    if (new URLSearchParams(window.location.hash.slice(1)).has("invite")) {
      window.history.replaceState(window.history.state, "", window.location.pathname + "#invite");
    }
  }, []);
  useEffect(() => {
    let live = true;
    if (!invite || invite.length > 1600) { setStatus("invalid"); return; }
    preview(invite).then(q => {
      if (!live) return;
      if (q) setQuote(q);
      setStatus(q ? "ready" : "invalid");
    }).catch(() => { if (live) setStatus("offline"); });
    return () => { live = false; };
  }, [invite, attempt]);
  useEffect(() => {
    if (!quote) return;
    const timer = window.setTimeout(() => setStatus("invalid"), Math.max(0, quote.exp - Date.now()));
    return () => window.clearTimeout(timer);
  }, [quote]);

  async function apply(e: React.FormEvent) {
    e.preventDefault();
    const value = code.trim();
    if (!value || !quote || lock.current) return;
    lock.current = true;
    setChecking(true);
    setError("");
    try {
      const verified = await preview(invite, value);
      if (!verified) {
        setError("Check the code in your email. If it still doesn’t work, ask Gatehouse for a new quote.");
        return;
      }
      // Applying a code can only introduce the verified total. A mismatched
      // scope or base price must never silently replace the reviewed one.
      if ((Object.keys(quote) as (keyof Preview)[]).some(k => quote[k] !== verified[k])) {
        setStatus("invalid");
        return;
      }
      setQuote(verified);
      setApplied(value);
      setCode("");
    } catch {
      setError("We couldn’t verify the code. Check your connection and try again.");
    } finally {
      lock.current = false;
      setChecking(false);
    }
  }

  const ready = quote && status === "ready";
  const extras = quote ? privateExtras(quote) : [];
  const final = quote?.has_promo ? quote.promo_amount_cents : quote?.amount_cents;
  return <>
    <SEO title="Your private deep cleaning quote | Gatehouse" description="Review your cleaning details and request a date." noindex />
    <section className="page-shell readable-flow container max-w-6xl pb-3 pt-4 sm:pt-6">
      <h1 className="font-heading text-3xl font-bold text-sage-foreground sm:text-4xl">Your one-time deep clean</h1>
      {status === "loading" && <p className="mt-3" role="status">Checking your private quote…</p>}
      {status === "invalid" && <p className="mt-3" role="alert">This private link is incomplete or expired. Reopen the original link in your email or <a className="underline" href="mailto:hello@gatehousehomecleaning.com">request a fresh quote</a>.</p>}
      {status === "offline" && <div className="mt-3">
        <p role="alert">We couldn’t load your quote. Please check your connection.</p>
        <Button className="mt-3" onClick={() => { setStatus("loading"); setAttempt(n => n + 1); }}>Try again</Button>
      </div>}
      {ready && <div className="mt-3 grid min-w-0 items-start gap-4 rounded-2xl border border-border bg-card p-3 sm:p-5 lg:grid-cols-[minmax(0,1fr)_minmax(19rem,0.58fr)] lg:gap-8 lg:p-7">
        <div className="min-w-0 rounded-xl bg-sage p-4 text-sage-foreground lg:col-start-2 lg:row-start-1">
          <p className="flex flex-wrap justify-between gap-1">Quoted price <strong>{dollars(quote.amount_cents)}</strong></p>
          {quote.has_promo && !applied && <form onSubmit={apply} className="mt-3" autoComplete="off">
            <label className="block text-lg font-semibold" htmlFor="private-code">Promo code</label>
            <p className="mb-2 text-sm" id="code-hint">Apply the code we emailed you to see your total and request a date.</p>
            <div className="flex flex-wrap gap-2">
              <input type="text" id="private-code" className="min-h-12 min-w-0 flex-1 basis-36 rounded-lg border border-input bg-background px-3 text-base" required
                autoComplete="off" spellCheck={false} autoCapitalize="characters" maxLength={31} value={code} disabled={checking}
                aria-describedby="code-hint code-error" aria-invalid={!!error} onChange={e => { setCode(e.target.value); setError(""); }} />
              <Button type="submit" className="min-h-12" disabled={checking || !code.trim()}>{checking ? "Applying…" : "Apply"}</Button>
            </div>
            <p className="mt-2 text-sm text-destructive empty:hidden" id="code-error" role="alert">{error}</p>
          </form>}
          <div role="status" aria-live="polite">
            {applied && final !== undefined && <p className="mt-1 flex flex-wrap justify-between gap-1">Promo applied <strong>−{dollars(quote.amount_cents - final)}</strong></p>}
            {final !== undefined && <p className="mt-2 flex flex-wrap justify-between gap-1 border-t border-sage-foreground/25 pt-2 text-xl font-bold">Your total <span>{dollars(final)}</span></p>}
          </div>
          <p className="mt-2 font-semibold">$0 due today</p>
          <p className="mt-1 text-sm">Save a card with Stripe after your request. Review your private photo report before payment.</p>
        </div>
        <div className="min-w-0 text-base leading-snug">
          <h2 className="font-heading text-xl font-bold">What’s included · ZIP {quote.zip}</h2>
          <p className="mt-2 font-medium">{[count(quote.bedrooms, "bedroom"), count(quote.full_baths, "full bath"), quote.half_baths && count(quote.half_baths, "half bath")].filter(Boolean).join(" · ")}</p>
          <ul className="mt-2 list-disc space-y-1.5 pl-5">
            <li>Kitchen, living room, bedrooms and bathrooms, including surfaces and floors.</li>
            <li>Inside the oven, fridge, microwave and cabinets.</li>
            <li>Baseboards, doors, stairs, reachable ceiling fans and vents, and floors under accessible furniture.</li>
            {extras.map(item => <li key={item}>{item}</li>)}
          </ul>
          <p className="mt-3 text-sm">Need a change? Reply to your quote email before booking.</p>
        </div>
      </div>}
    </section>
    {ready && final !== undefined && (!quote.has_promo || applied) && children({ ...quote, invite, promo_code: applied, extras })}
  </>;
}
