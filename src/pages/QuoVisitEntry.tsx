import { useEffect, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";

function RedeemVisit({ token }: { token: string }) {
  const valid = /^[A-Za-z0-9_-]{22}$/.test(token);
  const [bt, setBt] = useState("");
  const [error, setError] = useState<"expired" | "offline" | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    setError(null);
    async function openVisit() {
      try {
        const res = await fetch("/api/visit?quo_link=1", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }), cache: "no-store", signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.status === 410) { setError("expired"); return; }
        if (!res.ok) throw new Error("unavailable");
        const json = await res.json();
        if (typeof json.bt !== "string" || !json.bt) throw new Error("unavailable");
        if (controller.signal.aborted) return;
        try { sessionStorage.setItem("gh_visit_bt", json.bt); } catch { /* Router state also works when storage is disabled. */ }
        setBt(json.bt);
      } catch { if (!controller.signal.aborted) setError("offline"); }
    }
    void openVisit();
    return () => controller.abort();
  }, [token, valid, attempt]);
  if (bt) return <Navigate to="/visit" replace state={{ smsBookingToken: bt }} />;
  return <section className="container max-w-lg py-16" aria-live="polite">
    <h1 className="font-serif text-3xl">Your visit</h1>
    {!valid || error === "expired" ? <p className="mt-4">This private link is no longer available. Open your booking email or contact <a className="underline" href="mailto:hello@gatehousehomecleaning.com">Gatehouse support</a>.</p>
      : error === "offline" ? <><p className="my-4">We couldn't open your visit. Check your connection and try again.</p><Button onClick={() => setAttempt(n => n + 1)}>Try again</Button></>
      : <p className="mt-4">Opening your visit…</p>}
  </section>;
}

export default function QuoVisitEntry() {
  const { hash } = useLocation();
  // An invalid or expired SMS link must never fall back to another visit in this tab.
  return <RedeemVisit key={hash} token={hash.slice(1)} />;
}
