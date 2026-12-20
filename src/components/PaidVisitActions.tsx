import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { googleReviewUrl, paidVisitOptions, publicShareUrl, repeatPreferences, type PaidVisitReport } from "@/lib/repeatVisit";

const reviewUrl = googleReviewUrl(import.meta.env.VITE_GOOGLE_REVIEW_URL);

export function PaidVisitActions({ report }: { report: PaidVisitReport }) {
  const navigate = useNavigate();
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  if (!paidVisitOptions(report)) return null;
  const nativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  async function share() {
    setCopy("idle");
    if (nativeShare) {
      try { await navigator.share({ title: "Gatehouse Home Cleaning", url: publicShareUrl }); }
      catch (error) {
        // Dismissing the share sheet must never write to the clipboard.
        if ((error as { name?: string } | null)?.name !== "AbortError") setCopy("manual");
      }
      return;
    }
    try { await navigator.clipboard.writeText(publicShareUrl); setCopy("copied"); }
    catch { setCopy("manual"); }
  }

  return <section aria-label="After your visit" className="mt-5 border-t border-border pt-4 text-left">
    <Button type="button" variant="outline" className="w-full min-h-12 sm:w-auto"
      onClick={() => navigate("/quote", { state: { repeatVisit: repeatPreferences(report) } })}>
      Plan another cleaning
    </Button>
    <p className="mt-2 text-sm text-muted-foreground">Review today’s price and request a new date. Nothing is booked yet.</p>
    <div className="mt-1 flex flex-wrap items-center gap-x-5 text-sm font-semibold">
      <button type="button" className="min-h-11 underline underline-offset-4" onClick={() => void share()}>
        {nativeShare ? "Share Gatehouse" : "Copy Gatehouse link"}
      </button>
      {reviewUrl && <a className="inline-flex min-h-11 items-center underline underline-offset-4"
        href={reviewUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Review us on Google</a>}
    </div>
    {copy === "copied" && <p role="status" className="text-sm">Public website link copied. Your report stays private.</p>}
    {copy === "manual" && <label className="block text-sm">Copy this public link
      <input className="mt-1 min-h-11 w-full rounded-md border bg-background px-2" readOnly value={publicShareUrl}
        onFocus={e => e.currentTarget.select()} />
    </label>}
  </section>;
}
