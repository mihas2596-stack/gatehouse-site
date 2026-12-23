import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { MAX_QUOTE_CENTS, MIN_QUOTE_CENTS } from "@/config/privateQuote";
import { requestJson } from "@/lib/requestJson";

type Promo = { promo_code: string; amount_cents: number; expires_at: number };
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function OwnerPromoCode({ headers }: { headers: () => HeadersInit }) {
  const [promo, setPromo] = useState<Promo | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copy, setCopy] = useState<"pending" | "copied" | "manual" | null>(null);
  const lock = useRef(false);

  useEffect(() => {
    if (!promo) return;
    const timer = window.setTimeout(() => {
      setPromo(null);
      setCopy(null);
      setError("This code expired. Enter a price to create a new one.");
    }, Math.max(0, promo.expires_at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [promo]);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (lock.current || promo) return;
    const price = String(new FormData(e.currentTarget).get("promo_total")).trim().replace(",", ".");
    const cents = Math.round(Number(price) * 100);
    if (!/^\d+(\.\d{1,2})?$/.test(price) || cents < MIN_QUOTE_CENTS || cents > MAX_QUOTE_CENTS) {
      setError("Enter a final price from $0.50 to $999,999.99, with up to two decimal places.");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const { response, data } = await requestJson<Promo & { ok: boolean }>("/api/owner", {
        method: "POST", headers: headers(), cache: "no-store",
        body: JSON.stringify({ action: "create_promo", amount_cents: cents }),
      }, 15000);
      if (response.status === 401) {
        setError("Sign in again to create a code.");
      } else if (!response.ok || !data?.ok || data.amount_cents !== cents ||
        typeof data.promo_code !== "string" || !/^[A-HJ-NP-Z2-9]{16}$/.test(data.promo_code) ||
        !Number.isFinite(data.expires_at) || data.expires_at <= Date.now()) {
        setError("Couldn’t verify the code. Please try again.");
      } else {
        setPromo(data);
      }
    } catch {
      setError("Couldn’t get a code. Check your connection and try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function copyCode() {
    if (!promo || promo.expires_at <= Date.now() || copy === "pending") return;
    setCopy("pending");
    try {
      await navigator.clipboard.writeText(promo.promo_code);
      setCopy("copied");
    } catch {
      setCopy("manual");
    }
  }

  return (
    <section aria-labelledby="owner-promo-title" className="mb-3 rounded-xl border border-border bg-card p-3 text-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3">
        <h2 id="owner-promo-title" className="text-base font-bold">Promo code</h2>
        <p id="owner-promo-terms" className="text-muted-foreground">One use · 72 hours · First visit only</p>
      </div>
      {promo ? <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="status" className="min-w-0">
            <p>Final price <strong>{dollars.format(promo.amount_cents / 100)}</strong></p>
            <code className="select-all break-all text-base font-semibold">{promo.promo_code}</code>
          </div>
          <Button type="button" className="px-3" disabled={copy === "pending"} onClick={copyCode}>Copy code</Button>
        </div>
        {copy === "copied" && <p role="status">Code copied.</p>}
        {copy === "manual" && <p role="alert">Select the code above and copy it manually.</p>}
        <p className="mt-2">Share privately. The first person to book with this code gets this price.</p>
        <button type="button" className="min-h-11 font-semibold text-primary underline" disabled={copy === "pending"}
          onClick={() => { setPromo(null); setCopy(null); }}>New code</button>
      </> : <form onSubmit={create} autoComplete="off">
        <div className="flex items-end gap-2">
          <label className="min-w-0 flex-1 font-medium sm:flex sm:items-center sm:gap-3">
            <span className="shrink-0">Final price ($)</span>
            <input name="promo_total" inputMode="decimal" required disabled={busy} aria-describedby="owner-promo-terms"
              onChange={() => setError("")} className="mt-1 block min-h-11 w-full min-w-0 rounded-lg border bg-background px-3 text-base sm:mt-0" />
          </label>
          <Button className="shrink-0 px-3" type="submit" disabled={busy}>{busy ? "Creating…" : "Create code"}</Button>
        </div>
        {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
      </form>}
    </section>
  );
}
