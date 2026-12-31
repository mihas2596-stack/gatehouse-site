import { requestJson } from "@/lib/requestJson";
import { priceWithFrequency } from "@/lib/bookingFrequency";
import { pendingVisitUpdate } from "@/lib/pending-visit";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckCircle, CreditCard, AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import ChooseNewVisitDate from "@/components/ChooseNewVisitDate";
import CardTerms from "@/components/CardTerms";
import SEO from "@/components/SEO";
import { formatDateLong, formatArrivalWindow } from "@/lib/utils";
import { cardMeasurementHeaders, finishCardMeasurement, retryCardMeasurement, trackFunnel } from "@/lib/measurement";
import { resolveLinkToken } from "@/lib/tokenStrip";

type SavedCardOption = { id: string; brand: string; last4: string; exp_month?: number; exp_year?: number };
type BookingSummary = {
  request_received?: string; first?: string; recurring?: string; service?: string; first_service?: string; date?: string; frequency?: string | null;
  has_card?: string; card_confirmed?: string; card_brand?: string; card_last4?: string;
  arrival_preference?: string; work?: string;
  booking_confirmed?: string; confirmed_date?: string; confirmed_window?: string;
  visit_state?: string; auto_charge_blocked?: string; confirm_by?: string;
  cards?: SavedCardOption[];
};
type Status = "loading" | "ready" | "saved" | "pending" | "failed" | "unknown" | "cancelled";

// New responses carry an explicit classification. Older cached responses
// still need actual visit evidence; a signed standalone setup token is not a lead.
const isCleaningBooking = (booking?: BookingSummary | null): boolean => {
  if (!booking || booking.request_received === "0") return false;
  return booking.request_received === "1" || Boolean(booking.service || booking.date || booking.first
    || booking.confirmed_date || booking.booking_confirmed === "1");
};

const fmtMoney = (v?: string): string => {
  const n = v ? parseFloat(v.replace(/[^0-9.]/g, "")) : NaN;
  if (!Number.isFinite(n)) return v ? `$${v}` : "";
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
};

export default function SaveCard() {
  const [params] = useSearchParams();
  const [setupAttempt] = useState(() => globalThis.crypto?.randomUUID?.());
  // One-time link token: resolved from the URL once, then stripped from
  // the address bar so it never reaches analytics (see tokenStrip.ts).
  const [bt] = useState<string>(() => resolveLinkToken("bt", "gh_visit_bt", params.toString()));
  const sessionId = params.get("session_id") ?? "";
  const returning = params.get("saved") === "1";
  const [status, setStatus] = useState<Status>(bt || returning ? "loading" : "ready");
  const [booking, setBooking] = useState<BookingSummary | null>(null);
  const [entry, setEntry] = useState(params.get("mode") === "change");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedCard, setSelectedCard] = useState("");
  const statusRequest = useRef(0);
  const load = useCallback(async () => {
    const request = ++statusRequest.current;
    if (!bt && !returning) { setStatus("ready"); return; }
    if (returning && !sessionId) { setStatus("unknown"); return; }
    setStatus("loading");
    try {
      const { response, data } = await requestJson<{ ok?: boolean; error?: string; booking?: BookingSummary; verified?: boolean; status?: string }>(`/api/card-status?${new URLSearchParams({ ...(bt ? { bt } : {}), ...(sessionId ? { session_id: sessionId } : {}) })}`, returning ? { headers: cardMeasurementHeaders(bt, sessionId) } : {});
      if (request !== statusRequest.current) return;
      if (response.status === 409 && data?.error === "visit_cancelled") {
        setStatus("cancelled");
        return;
      }
      if (response.ok === false || data.ok === false || (bt && !data.booking)) throw new Error("unknown");
      setBooking(data.booking ?? null);
      if (returning) {
        if (data.verified && data.status === "saved") {
          setStatus("saved"); setEntry(false);
          finishCardMeasurement(bt, sessionId);
          if (bt && sessionId.startsWith("cs_live_") && isCleaningBooking(data.booking)) trackFunnel("gh_card_saved", { form_type: "quote" }, bt);
        }
        else setStatus(data.status === "pending" ? "pending" : data.status === "failed" ? "failed" : "unknown");
      } else setStatus("ready");
    } catch { if (request === statusRequest.current) setStatus("unknown"); }
  }, [bt, sessionId, returning]);
  useEffect(() => {
    void load();
    return () => { statusRequest.current += 1; };
  }, [load]);

  const confirm = async () => {
    if (busy || !bt) return;
    setBusy(true); setError("");
    try {
      const { response: r, data } = await requestJson<{ ok?: boolean; error?: string; card_brand?: string; card_last4?: string }>("/api/card-status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bt, action: "confirm_card", ...(selectedCard ? { payment_method_id: selectedCard } : {}) }) });
      if (r.status === 409 && data?.error === "visit_cancelled") {
        setStatus("cancelled");
        return;
      }
      if (r.ok === false || !data.ok) {
        // The chosen card disappeared between the list and the
        // confirm (deleted, or moved): re-read the list and say so.
        if (data?.error === "card_unavailable") {
          setError("This card is no longer available. Choose another card or add a new one.");
          setSelectedCard("");
          await load();
          return;
        }
        throw new Error("not saved");
      }
      setBooking((b) => ({ ...b, card_confirmed: "1", ...(data.card_brand ? { card_brand: data.card_brand } : {}), ...(data.card_last4 ? { card_last4: data.card_last4 } : {}) }));
      setStatus("saved");
      if (isCleaningBooking(booking)) trackFunnel("gh_card_saved", { form_type: "quote" }, bt);
    } catch { setError("We couldn't confirm your card choice. Please try again."); }
    finally { setBusy(false); }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (busy) return;
    const fields: Record<string, string> = {};
    if (!bt) {
      if (name.trim().length < 2) fields.name = "Enter your name.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) fields.email = "Enter a valid email, like name@example.com.";
    }
    setErrors(fields); if (Object.keys(fields).length) return;
    setBusy(true); setError("");
    try {
      const { response: r, data } = await requestJson<{ ok?: boolean; error?: string; url?: string }>("/api/create-checkout-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bt ? { bt, request_id: setupAttempt } : { name: name.trim(), email: email.trim() }) });
      if (r.status === 409 && data?.error === "visit_cancelled") {
        setStatus("cancelled");
        setBusy(false);
        return;
      }
      if (!r.ok || !data.ok || typeof data.url !== "string") throw new Error("checkout");
      if (bt) retryCardMeasurement(bt, data.url);
      window.location.href = data.url;
    } catch { setError("We couldn't open Stripe's secure page. Please try again."); setBusy(false); }
  };
  const cancelled = status === "cancelled" || booking?.visit_state === "cancelled";
  const hasCard = booking?.has_card === "1";
  const chosen = booking?.card_confirmed === "1" || status === "saved";
  const confirmed = booking?.booking_confirmed === "1";
  const blocked = booking?.auto_charge_blocked === "1";
  const unknown = status === "unknown" || status === "pending" || status === "failed";
  const choice = status === "ready" && hasCard && !chosen && !entry;
  const done = !entry && (status === "saved" || (hasCard && chosen)) && !unknown;
  const hasVisit = Boolean(bt && isCleaningBooking(booking));
  const cardTerms = <CardTerms confirmed={confirmed} blocked={blocked} standalone={!hasVisit} />;
  const awaitingConfirmation = done && hasVisit && !confirmed;
  const showForm = !cancelled && !unknown && status !== "loading" && !done && (!hasCard || entry);
  const visitLink = `/visit?bt=${encodeURIComponent(bt)}`;
  // Item 6: never render "Card" without digits — an unidentified saved
  // card is not a choice, it is the ambiguous state.
  const brand = booking?.card_brand?.replace(/\b\w/g, (c) => c.toUpperCase()) || "";
  const cardIdentified = Boolean(brand && booking?.card_last4);
  const cardOptions = booking?.cards ?? [];
  const needsNewCardEntry = choice && !cardIdentified && cardOptions.length === 0;
  const cardLabel = cardIdentified ? `${brand} ending in ••••${booking?.card_last4}` : "";
  return (
    <div className="page-shell readable-flow min-h-[80vh] bg-background">
      <SEO url="https://www.gatehousehomecleaning.com/save-card" title="Choose Your Card — $0 Today | Gatehouse Home Cleaning" description="Choose a card for your visit through Stripe. No charge for saving or updating your card." noindex />
      <div className="container max-w-xl py-10 pb-24 text-center md:pb-12">
        {status === "loading" ? <>
          <Loader2 className="mx-auto mb-6 h-12 w-12 animate-spin" aria-hidden="true" />
          <h1 className="font-heading text-3xl font-bold">Checking your card…</h1>
          <p className="mt-4">Please wait while we check the status of this visit.</p>
        </> : cancelled ? <>
          <h1 className="font-heading text-3xl font-bold">This visit is cancelled</h1>
          <p className="my-6">You don't need to save a card for this visit.</p>
          <Button asChild variant="outline"><Link to={visitLink}>Your visit</Link></Button>
        </> : unknown ? <>
          <AlertTriangle className="mx-auto mb-6 h-12 w-12" aria-hidden="true" />
          {status === "failed" ? <>
            <h1 className="font-heading text-3xl font-bold">Card not saved</h1>
            <p className="my-6">You can try again on Stripe. Saving a card is free.</p>
            <Button variant="hero" size="lg" onClick={() => {
              setEntry(hasCard);
              setStatus("ready");
              setError("");
            }}>Try card entry again</Button>
          </> : <>
            <h1 className="font-heading text-3xl font-bold">{status === "pending" ? "Checking your card" : "Couldn't verify card"}</h1>
            <p className="my-6">{status === "pending" ? "Stripe is still processing your card setup. Check again in a moment." : "Check again before re-entering your card. If this link no longer works, open the latest email from Gatehouse or contact us for a new link."}</p>
            <Button variant="hero" size="lg" onClick={() => void load()}>Check again</Button>
          </>}
          <p className="mt-6"><a className="underline" href="mailto:hello@gatehousehomecleaning.com">Email Gatehouse for help</a></p>
          {hasVisit && <p className="mt-6"><Link className="underline" to={visitLink}>Your visit</Link></p>}
        </> : done && bt && booking?.visit_state === "date_declined" ? (
          <ChooseNewVisitDate bookingToken={bt} />
        ) : <>
          {done ? <CheckCircle className="mx-auto mb-6 h-12 w-12 text-sage-foreground" aria-hidden="true" /> : <CreditCard className="mx-auto mb-6 h-12 w-12 text-sage-foreground" aria-hidden="true" />}
          <h1 className="font-heading text-3xl font-bold mb-4">{choice ? (hasVisit ? "Choose a card for this visit" : "Choose a card") : awaitingConfirmation ? "Cleaning request received" : done ? "Card saved" : hasVisit ? "Save a card for this visit" : "Save a card"}</h1>
          {done && (
            <p className="mt-2 mb-4 text-base font-semibold text-foreground">
              Card saved. $0 charged today.
            </p>
          )}
          {done && !awaitingConfirmation && (
            <p className="mt-2 mb-4 text-base font-semibold text-foreground">
              Card: saved ✓ · Visit: {!hasVisit ? "not requested yet" : `confirmed for ${formatDateLong(booking?.confirmed_date)}`}
            </p>
          )}
          {awaitingConfirmation ? (
            <p className="mb-6 text-lg leading-relaxed"><strong>No action needed right now.</strong> Your visit isn’t confirmed yet. {pendingVisitUpdate(booking?.confirm_by)} Open Your visit to check the status or cancel your request.</p>
          ) : done ? (
            <p className="text-lg mb-6">{!hasVisit ? "Your payment method is saved. To request a cleaning, choose your service and date below." : `Your cleaning is confirmed for ${formatDateLong(booking?.confirmed_date)}${booking?.confirmed_window ? ` · ${formatArrivalWindow(booking.confirmed_window)}` : ""}.`}</p>
          ) : choice && hasVisit && (
            <p className="mb-4">We’ll use a saved card for this visit only if you choose it.</p>
          )}
          {done && hasVisit && <Button asChild variant="hero" size="lg" className="mb-6 w-full"><Link to={visitLink}>Your visit</Link></Button>}
          {booking && (hasVisit || hasCard) && <dl className="rounded-xl border border-border bg-card p-4 text-left space-y-2 mb-4">
            {booking.service && <div><dt className="font-semibold">Service</dt><dd>{booking.service}</dd></div>}
            {(booking.confirmed_date || booking.date) && <div><dt className="font-semibold">{confirmed ? "Confirmed date" : "Requested date"}</dt><dd>{formatDateLong(booking.confirmed_date || booking.date)}</dd></div>}
            {!confirmed && booking.arrival_preference && <div><dt className="font-semibold">Arrival preference (not confirmed)</dt><dd>{booking.arrival_preference}</dd></div>}
            {booking.work && <div><dt className="font-semibold">Rooms and selected work</dt><dd>{booking.work}</dd></div>}
            {booking.first && <div><dt className="font-semibold">This visit</dt><dd>{priceWithFrequency(fmtMoney(booking.first), booking.frequency)}</dd></div>}
            {hasCard && <div><dt className="font-semibold">Card on file</dt><dd>{cardIdentified ? cardLabel : "Couldn't identify"}</dd></div>}
            {done && <div><dt className="font-semibold">Due today</dt><dd>$0</dd></div>}
          </dl>}
          {blocked && done && cardTerms}
          {error && <p role="alert" className="mb-4 rounded-lg bg-destructive/10 p-4">{error}</p>}
          {/* Item 6: the saved-card choice. An identified card is
              confirmed by one tap; several unidentified cards are a
              radio list with no preselection; no identifiable card at
              all is the safe "add a card" fallback — never a blind
              confirm of an unknown card. The payment block stands
              above the button in both scenarios. */}
          {choice && !cardIdentified && cardOptions.length > 0 && (
            <div className="mb-3 text-left" role="radiogroup" aria-label="Choose a card for this visit">
              {cardOptions.map((c) => {
                const label = `${c.brand ? c.brand.replace(/\b\w/g, (ch) => ch.toUpperCase()) : "Card"} ending in ••••${c.last4}`;
                return (
                  <label key={c.id} className="mb-2 flex min-h-[48px] cursor-pointer items-center gap-3 rounded-xl border border-border bg-card p-3">
                    <input type="radio" name="saved-card" value={c.id} checked={selectedCard === c.id} onChange={() => setSelectedCard(c.id)} className="h-5 w-5 accent-primary" />
                    <span className="text-base font-semibold">{label}</span>
                    {typeof c.exp_month === "number" && typeof c.exp_year === "number" && (
                      <span className="text-sm text-muted-foreground">Expires {String(c.exp_month).padStart(2, "0")}/{c.exp_year}</span>
                    )}
                  </label>
                );
              })}
            </div>
          )}
          {choice && cardTerms}
          {choice && cardIdentified && <Button variant="hero" size="lg" className="w-full mb-3" disabled={busy} aria-describedby="card-terms-text" onClick={() => void confirm()}>{busy ? "Confirming…" : `Use ${cardLabel} for this booking`}</Button>}
          {choice && !cardIdentified && cardOptions.length > 0 && <Button variant="hero" size="lg" className="w-full mb-3" disabled={busy || !selectedCard} aria-describedby="card-terms-text" onClick={() => void confirm()}>{busy ? "Confirming…" : "Use selected card"}</Button>}
          {needsNewCardEntry && (
            <>
              <p className="mb-4 text-base">We couldn&rsquo;t identify a saved card for this visit. Add a card to continue.</p>
              <Button variant="hero" size="lg" className="w-full mb-3" onClick={() => setEntry(true)}>Add a card</Button>
            </>
          )}
          {hasCard && !entry && !needsNewCardEntry && <Button variant={done ? "link" : "outline"} size="lg" className={done ? "underline" : "w-full mb-4"} onClick={() => setEntry(true)}>Add a different card</Button>}
          {showForm && <>
            {params.get("canceled") === "1" && <p className="mb-6" role="status">Card entry was cancelled. You can try again when you're ready.</p>}
            <form onSubmit={submit} className="text-left space-y-4" noValidate>
              {!bt && <>
                <div><label className="block font-medium mb-1" htmlFor="sc-name">Full name</label><input className="w-full rounded-lg border p-3 text-base" id="sc-name" value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} aria-invalid={!!errors.name} aria-describedby={errors.name ? "sc-name-error" : undefined} />{errors.name && <p id="sc-name-error" className="text-destructive">{errors.name}</p>}</div>
                <div><label className="block font-medium mb-1" htmlFor="sc-email">Email</label><input className="w-full rounded-lg border p-3 text-base" id="sc-email" type="email" value={email} autoComplete="email" onChange={(e) => setEmail(e.target.value)} aria-invalid={!!errors.email} aria-describedby={errors.email ? "sc-email-error" : undefined} />{errors.email && <p id="sc-email-error" className="text-destructive">{errors.email}</p>}</div>
              </>}
              {cardTerms}
              <Button type="submit" aria-describedby="card-terms-text" variant="hero" size="lg" className="w-full" disabled={busy}>{busy ? "Opening Stripe's secure page…" : "Add card"}</Button>
              <p className="text-base text-muted-foreground text-center">You'll enter your card securely on Stripe. No Link account is required.</p>
            </form>
          </>}
          {done && !hasVisit && <Button asChild variant="hero" size="lg"><Link to="/quote">See price & request a cleaning</Link></Button>}
          {hasVisit && !done && <p className="mt-6"><Link to={visitLink} className="underline font-semibold">Your visit</Link></p>}
        </>}
      </div>
    </div>
  );
}
