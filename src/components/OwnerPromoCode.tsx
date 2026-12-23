import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { MAX_QUOTE_CENTS, MIN_QUOTE_CENTS } from "@/config/privateQuote";
import { requestJson } from "@/lib/requestJson";

type Promo = { promo_code: string; amount_cents: number; expires_at: number };
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function OwnerPromoCode({ headers }: { headers: () => HeadersInit }) {
  const [promo, setPromo] = useState<Promo | null>(null);
  const [price, setPrice] = useState("");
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
    const value = price.trim().replace(",", ".");
    const cents = Math.round(Number(value) * 100);
    if (!/^\d+(\.\d{1,2})?$/.test(value) || cents < MIN_QUOTE_CENTS || cents > MAX_QUOTE_CENTS) {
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
        setPrice("");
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
    <Dialog onOpenChange={open => { if (!open && copy !== "pending") setCopy(null); }}>
      <DialogTrigger asChild>
        <Button type="button" className="min-h-11 px-3">Personal discount</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-xl p-4 sm:p-6 [&>button.absolute]:right-1 [&>button.absolute]:top-1 [&>button.absolute]:p-3.5">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-8 leading-snug">Personal discount</DialogTitle>
          <DialogDescription>One use · 72 hours · First visit only</DialogDescription>
        </DialogHeader>
        {promo ? <div className="grid min-w-0 gap-2">
          <div role="status" className="min-w-0">
            <p>Final price <strong>{dollars.format(promo.amount_cents / 100)}</strong></p>
            <code className="mt-2 block select-all break-all rounded-lg border bg-card p-3 text-center text-lg font-semibold">{promo.promo_code}</code>
          </div>
          <p className="text-sm">Share privately. Anyone with the code can use it.</p>
          <Button autoFocus type="button" disabled={copy === "pending"} onClick={copyCode}>Copy code</Button>
          {copy === "copied" && <p role="status" className="text-center text-sm">Code copied.</p>}
          {copy === "manual" && <p role="alert" className="text-sm">Select the code above and copy it manually.</p>}
          <Button variant="link" type="button" disabled={copy === "pending"}
            onClick={() => { setPromo(null); setCopy(null); }}>New code</Button>
        </div> : <form onSubmit={create} autoComplete="off" className="grid min-w-0 gap-3">
          <label className="min-w-0 font-medium">
            Final price ($)
            <input autoFocus name="promo_total" inputMode="decimal" required readOnly={busy} value={price}
              aria-invalid={!!error} aria-describedby={error ? "owner-promo-error" : undefined}
              onChange={e => { setPrice(e.target.value); setError(""); }}
              className="mt-1 block min-h-11 w-full min-w-0 rounded-lg border bg-card px-3 text-base" />
          </label>
          {error && <p id="owner-promo-error" role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={busy}>{busy ? "Generating…" : "Generate code"}</Button>
        </form>}
      </DialogContent>
    </Dialog>
  );
}
