import { MAX_QUOTE_CENTS, MIN_QUOTE_CENTS } from "@/config/privateQuote";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { SERVICE_ZIPS } from "@/config/service-area";
import { todayInNewYork } from "../../api/_visit_date";

type Auth = { headers: () => HeadersInit };

async function postOwner(headers: Auth["headers"], action: string, data: object) {
  const response = await fetch("/api/owner", {
    method: "POST", headers: headers(), body: JSON.stringify({ action, ...data }),
  });
  const result = await response.json();
  if (response.status === 401) throw new Error("Sign in again before continuing.");
  if (response.status === 409) throw new Error("The visit changed. Check the latest details before trying again.");
  if (!response.ok || !result.ok) throw new Error(action === "create_invite"
    ? "Couldn’t create a link. Check the quote details and try again."
    : "Couldn’t confirm entry. Keep the cleaners on hold and refresh the visit.");
  return result;
}

const input = "block mt-1 min-h-11 w-full min-w-0 rounded-lg border bg-background px-3 text-base";
const extras = [
  ["garage", "Garage sweep, cobweb removal and reachable surfaces"],
  ["basement", "Finished basement"],
  ["laundry", "Laundry room"],
  ["pets", "Pet hair removal"],
] as const;

function readQuote(form: HTMLFormElement) {
  const values = new FormData(form);
  return {
    email: String(values.get("email")).trim(), zip: String(values.get("zip")).trim(),
    amount_cents: Math.round(Number(values.get("amount")) * 100),
    ...(values.has("promo_price") ? { promo_amount_cents: Math.round(Number(values.get("promo_price")) * 100) } : {}),
    bedrooms: Number(values.get("bedrooms")), full_baths: Number(values.get("full_baths")),
    half_baths: Number(values.get("half_baths")), windows: Number(values.get("windows")),
    ...(values.has("all_windows") ? { all_windows: true as const } : {}),
    pets: values.has("pets"), garage: values.has("garage"), basement: values.has("basement"), laundry: values.has("laundry"),
  };
}

export function OwnerQuoteInvite({ headers }: Auth) {
  const [quote, setQuote] = useState<ReturnType<typeof readQuote> | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [allWindows, setAllWindows] = useState(false);
  const [addPromo, setAddPromo] = useState(false);
  const [promoCode, setPromoCode] = useState("");
  const [copy, setCopy] = useState<"copied" | "manual" | "promo" | "manual-promo" | "">("");
  const [formKey, setFormKey] = useState(0);

  function review(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const details = readQuote(e.currentTarget);
    if (!SERVICE_ZIPS.has(details.zip)) {
      setError("Enter a ZIP code in the service area.");
      return;
    }
    if (details.promo_amount_cents !== undefined &&
        (details.promo_amount_cents < MIN_QUOTE_CENTS || details.promo_amount_cents >= details.amount_cents)) {
      setError("The discounted total must be at least $0.50 and less than the regular total.");
      return;
    }
    setError("");
    setQuote(details);
  }

  async function create() {
    if (!quote || busy || url) return;
    setError("");
    setBusy(true);
    try {
      const result = await postOwner(headers, "create_invite", quote);
      if (typeof result.url !== "string" || !result.url) throw new Error("No private link was returned.");
      if (quote.promo_amount_cents !== undefined) {
        if (typeof result.promo_code !== "string" || !result.promo_code.trim()) {
          throw new Error("No code was returned. Check the quote before sharing.");
        }
        setPromoCode(result.promo_code);
      }
      setUrl(result.url);
    } catch (e) {
      setError(e instanceof TypeError ? "Connection lost. No link was sent to the customer." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mb-3 rounded-xl border border-border bg-card px-4 text-sm">
      <summary className="cursor-pointer py-3 font-semibold">
        Custom deep clean · email only
      </summary>
      <form key={formKey} hidden={!!quote} onSubmit={review} className="pb-3" autoComplete="off">
        <p className="mb-3">Enter the full price before discounts. The client must book with the email below. You’ll share the link yourself.</p>
        <label className="block">Customer email
          <input className={input} name="email" type="email" required maxLength={254} />
        </label>
        <div className="my-3 grid grid-cols-2 gap-3">
          <label className="min-w-0">Service ZIP
            <input className={input} name="zip" inputMode="numeric" pattern="[0-9]{5}" required maxLength={5} />
          </label>
          <label className="min-w-0">Total price ($)
            <input className={input} name="amount" type="number" inputMode="decimal" required min={MIN_QUOTE_CENTS / 100} max={MAX_QUOTE_CENTS / 100} step="0.01" />
          </label>
          {([["bedrooms", "Bedrooms", 1, 5], ["full_baths", "Full baths", 1, 5],
            ["half_baths", "Half baths", 0, 2], ["windows", "Interior windows with blinds", 0, 40]] as const).map(([name, label, min, max]) =>
            <label key={name} className="flex min-w-0 flex-col justify-between">{label}
              <input className={input} name={name} disabled={name === "windows" && allWindows} type="number" inputMode="numeric" required min={min} max={max} defaultValue={min === 0 ? 0 : undefined} />
            </label>)}
        </div>
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="size-5 shrink-0" name="all_windows" checked={allWindows} onChange={e => setAllWindows(e.target.checked)} />
          All safely reachable interior windows with blinds and sills (no count)
        </label>
        <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="size-5 shrink-0" checked={addPromo} onChange={e => setAddPromo(e.target.checked)} />
          Include a private promo code
        </label>
        {addPromo && <div className="mb-2 rounded-lg bg-sage/30 p-3">
          <label className="block font-semibold">Final total with code ($)
            <input className={input} name="promo_price" type="number" inputMode="decimal" min={MIN_QUOTE_CENTS / 100} max={MAX_QUOTE_CENTS / 100} step="0.01" required aria-describedby="promo-total-hint" />
          </label>
          <p id="promo-total-hint" className="mt-2">Enter the price the client will pay. We’ll calculate the discount and generate a code when you create the link.</p>
        </div>}
        {extras.map(([name, label]) => <label key={name} className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="size-5 shrink-0" name={name} />{label}
        </label>)}
        <Button type="submit" variant="outline" className="mt-2 w-full">Review quote</Button>
      </form>
      {quote && <div className="space-y-2 pb-3">
        <p className="text-base font-semibold break-words">{quote.email}</p>
        <p>{quote.promo_amount_cents !== undefined ? "Regular total" : "Total"} · ${(quote.amount_cents / 100).toFixed(2)}</p>
        {quote.promo_amount_cents !== undefined && <div className="rounded-lg bg-sage/30 p-3">
          <p>Discount · ${((quote.amount_cents - quote.promo_amount_cents) / 100).toFixed(2)} off</p>
          <p className="text-base font-semibold">With promo code · ${(quote.promo_amount_cents / 100).toFixed(2)} total</p>
        </div>}
        <p>ZIP {quote.zip} · {quote.bedrooms} bedrooms · {quote.full_baths} full baths · {quote.half_baths} half baths</p>
        <p>Deep clean including oven, fridge, cabinets and microwave interiors, reachable fans and vents, baseboards, doors, stairs and floors under accessible furniture.</p>
        <p>{quote.all_windows ? "All safely reachable interior windows with blinds and sills" : `${quote.windows} interior windows with blinds`}</p>
        {extras.map(([name, label]) => quote[name] && <p key={name}>{label}</p>)}
        {url ? <>
          <p>This private link expires in 72 hours. No message has been sent.</p>
          <p className="font-semibold">{promoCode ? "1. Copy and share the link first." : "Copy and share the link before leaving this page."}</p>
          <Button type="button" className="w-full" onClick={async () => {
            try { await navigator.clipboard.writeText(url); setCopy("copied"); }
            catch { setCopy("manual"); }
          }}>Copy private quote link</Button>
          {copy === "copied" && <p role="status">Copied. Send the link privately to the client{promoCode ? " before copying the code" : ""}.</p>}
          {copy === "manual" && <label className="block">Select and copy the link
            <input className={input} readOnly value={url} onFocus={e => e.target.select()} />
          </label>}
          {promoCode && <div className="space-y-2 rounded-lg border p-3">
            <p className="font-semibold">2. Share the code separately.</p>
            <p>Copy it or give it to the client in person. They must apply it before saving a card to lock in the discounted total.</p>
            <p className="break-all font-mono text-base font-semibold">{promoCode}</p>
            <Button type="button" className="w-full" onClick={async () => {
              try { await navigator.clipboard.writeText(promoCode); setCopy("promo"); }
              catch { setCopy("manual-promo"); }
            }}>Copy promo code</Button>
            {copy === "promo" && <p role="status">Promo code copied.</p>}
            {copy === "manual-promo" && <p role="status">Select the code above and copy it manually.</p>}
          </div>}
          <Button type="button" variant="outline" className="w-full" onClick={() => {
            setPromoCode(""); setAllWindows(false); setAddPromo(false); setQuote(null); setUrl(""); setCopy(""); setFormKey(k => k + 1);
          }}>New quote</Button>
        </> : <>
          <p>{quote.promo_amount_cents !== undefined
            ? "Check both prices and the scope. Creating the link also generates your promo code."
            : "Check the full price and scope before creating the link. You’ll send it yourself."}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => { setQuote(null); setError(""); }}>Edit quote</Button>
            <Button type="button" disabled={busy} onClick={create}>{busy ? "Creating…" : "Create private link"}</Button>
          </div>
        </>}
      </div>}
      {error && <p className="pb-3 text-destructive" role="alert">{error}</p>}
    </details>
  );
}

type EntryVisit = {
  client_phone?: string | null;
  id: string; updated_at?: string; visit_date: string | null; window: string | null;
  status: string; visit_confirmed?: boolean; cleaner_id?: string | null;
  cleaner_profile?: { partner?: { id: string } | null } | null;
  checklist: { email_access?: string; started_at?: string | null };
  entry_ready?: boolean; entry_authorized?: boolean;
  entry_confirmed_by?: string | null;
  reclean_status?: string | null; reclean_date?: string | null;
  report_status: string;
  dispatch?: { answer?: string | null; access?: string | null } | null;
};

export function OwnerEmailAccess({ visit, headers, busy, refresh }: Auth & {
  visit: EntryVisit; busy: boolean; refresh: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const reclean = visit.reclean_status === "scheduled";
  const partner = !reclean && visit.cleaner_profile?.partner?.id;
  const today = todayInNewYork(Date.now()) === (reclean ? visit.reclean_date : visit.visit_date);
  const canRecord = today && visit.visit_confirmed && visit.updated_at && visit.entry_ready &&
    (reclean || (visit.status === "confirmed" && visit.cleaner_id && visit.report_status === "none" &&
      !visit.checklist.started_at && visit.dispatch?.answer !== "declined" &&
      visit.dispatch?.access !== "cancel_requested" && visit.dispatch?.access !== "unreachable"));
  const confirmed = canRecord && visit.entry_authorized;
  async function record() {
    if (!canRecord || confirmed || !checked || saving || busy) return;
    setSaving(true);
    setError("");
    try {
      await postOwner(headers, "email_access", { visit_id: visit.id, revision: visit.updated_at });
      setError("Refresh the visit to verify the entry status before dispatch.");
    } catch (e) {
      setError(e instanceof TypeError ? "Connection lost. Refresh the visit before dispatch." : (e as Error).message);
    } finally {
      await refresh();
      setSaving(false);
      setChecked(false);
    }
  }

  return <div className={`mt-3 rounded-lg border p-3 text-sm ${confirmed ? "bg-sage text-sage-foreground" : "bg-amber-50 border-amber-500 text-amber-950"}`}>
    <p className="font-semibold">{visit.client_phone ? "Entry by email · No calls. Number for automated updates only." : "Email only · No phone calls or texts to the client"}</p>
    {confirmed ? <p role="status">Access confirmed for today. {visit.entry_confirmed_by === "client" ? "The client confirmed on the visit page." : "You recorded the client’s email."} Tell {partner ? "both cleaners" : "the cleaner"} directly before departure.</p> : <>
      <p>Keep {partner ? "both cleaners" : "the cleaner"} on hold. {visit.entry_ready ? "On the day of the visit, the client can confirm access on their private visit page. Only record an email if they replied and confirmed today." : "Ask the client to update Home entry on their private visit page. Never request a code by email."}</p>
      {canRecord && <>
        <label className="flex min-h-12 items-center gap-2">
          <input type="checkbox" className="size-5 shrink-0" checked={checked} onChange={e => setChecked(e.target.checked)} />
          The client replied and confirmed access for this visit.
        </label>
        <Button className="mt-2" disabled={!checked || saving || busy} onClick={record}>{saving ? "Saving…" : "Record email confirmation"}</Button>
      </>}
      {error && <p className="mt-2" role="alert">{error}</p>}
    </>}
  </div>;
}
