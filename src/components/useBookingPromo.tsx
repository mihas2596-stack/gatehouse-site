import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MIN_QUOTE_CENTS } from "@/config/privateQuote";
import { requestJson } from "@/lib/requestJson";

type Applied = { code: string; cents: number; expires: number; scope: string };
type Preview = { ok?: boolean; amount_cents: number; expires_at: number; errors?: { promo_code?: string } };


// Keep the code out of URLs, analytics, receipts and saved drafts. A reload
// remembers only that a discount was expected, so full price needs a choice.
export function useBookingPromo(original: number | null, scope: string, resume: boolean, required = false) {
  const retry = required ? "We couldn’t verify the code. Try again or contact Gatehouse."
    : "We couldn’t verify the code. Try again or remove it to keep the regular price.";
  const [input, setInput] = useState("");
  const [restored, setRestored] = useState(resume);
  const [checked, setChecked] = useState<Applied>();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const active = original !== null;
  const entered = active && (restored || !!input.trim());
  const applied = active && checked?.scope === scope ? checked : undefined;
  const blocked = active && (checking || ((entered || required) && !applied));

  useEffect(() => {
    if (!applied) return;
    const timer = window.setTimeout(() => {
      setChecked(undefined);
      setError("This code expired. Ask Gatehouse for a new code.");
    }, Math.max(0, applied.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [applied]);

  function change(value: string) {
    setInput(value);
    setRestored(false);
    setChecked(undefined);
    setError("");
  }
  async function apply() {
    const code = input.trim();
    if (!code || original === null || lock.current) return;
    lock.current = true;
    setChecking(true);
    setError("");
    try {
      const { response, data } = await requestJson<Preview>("/api/send-contact-email", {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview_promo", promo_code: code, price_cents: original }),
      }, 15000);
      if (!response.ok || !data?.ok || !Number.isInteger(data.amount_cents) ||
          data.amount_cents < MIN_QUOTE_CENTS || data.amount_cents >= original ||
          !Number.isSafeInteger(data.expires_at) || data.expires_at <= Date.now()) {
        setError(data?.errors?.promo_code || retry);
        return;
      }
      setChecked({ code, cents: data.amount_cents, expires: data.expires_at, scope });
    } catch {
      setError(retry);
    } finally {
      lock.current = false;
      setChecking(false);
    }
  }

  const message = error || (restored && required ? "Re-enter your code to confirm your price." : restored ? "Re-enter your code or remove it to keep the regular price."
    : checked && !applied ? "Your cleaning details changed. Apply the code again to check your total." : "");
  const field = active && <div>
    {!applied && <>
      <label htmlFor="visit-promo" className="mb-1 block text-base font-semibold">
        Promo code {required ? "*" : <span className="font-normal text-muted-foreground">(optional)</span>}
      </label>
      <div className="flex gap-2">
        <input id="visit-promo" className="scroll-mt-28 min-h-11 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-base"
          value={input} aria-required={required} onChange={e => change(e.target.value)} disabled={checking}
          autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={32}
          aria-invalid={!!error} aria-describedby={message ? "promo-message" : undefined}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void apply(); } }} />
        <Button type="button" variant="outline" className="min-h-11" disabled={checking || !input.trim()}
          onClick={apply}>{checking ? "Checking…" : "Apply"}</Button>
      </div>
      {message && <p role="alert" id="promo-message" className="mt-1 text-sm text-destructive">{message}</p>}
    </>}
    {entered && !checking && (!required || applied) && <div className="flex flex-wrap items-center justify-between gap-x-2">
      {applied && <p role="status" className="text-base font-semibold text-sage-foreground">Promo applied · ${((original - applied.cents) / 100).toFixed(2)} off</p>}
      <button type="button" className="min-h-11 text-sm font-medium text-primary underline" onClick={() => change("")}>{required ? "Change code" : "Remove code"}</button>
    </div>}
  </div>;
  return { field, applied, entered, blocked, invalidate: (reason: string) => { setChecked(undefined); setError(reason); } };
}
