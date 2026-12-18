import { ISSUE_CONFIRMATION, ISSUE_STEPS } from "@/config/reclean";

export default function PaymentSummary({ showCard = false, compact = false }: { showCard?: boolean; compact?: boolean }) {
  if (compact) {
    return (
      <section aria-labelledby="quote-payment-heading" className="rounded-xl border border-border bg-card p-4 text-left sm:p-6">
        <h2 id="quote-payment-heading" className="font-heading text-3xl font-bold text-sage-foreground max-md:[&&]:!text-3xl md:text-4xl">When you pay</h2>
        <div className="mt-4 rounded-lg bg-sage/15 p-4 sm:p-5">
          <p className="text-sm font-bold uppercase tracking-wide text-muted-foreground">At booking</p>
          <p className="text-2xl font-bold text-sage-foreground">$0 charged today</p>
          <p className="mt-2 text-[1.125rem] leading-relaxed sm:text-[1.25rem]">
            Save your card with Stripe for this visit. Only Stripe handles your full card number.
          </p>
        </div>
        <dl className="mt-5 divide-y divide-border text-[1.125rem] leading-relaxed sm:text-[1.25rem]">
          <div className="pb-4">
            <dt className="font-bold">After cleaning</dt>
            <dd className="mt-1">
              You have 24 hours to review your photo report after we send it. Select <strong>Approve &amp; pay</strong> to pay.
              If you don’t approve or report an issue, we’ll charge your card at the <strong>next scheduled billing time</strong> after your 24-hour review window.
            </dd>
          </div>
          <div className="pt-4">
            <dt className="font-bold">If something was missed</dt>
            <dd className="mt-1">
              Open <strong>Report an issue</strong> and send your message within those 24 hours.
              {ISSUE_CONFIRMATION} After that, payment requires your approval.
            </dd>
          </div>
        </dl>
      </section>
    );
  }

  return <section aria-label="How payment works" className="rounded-xl border border-border bg-card p-5 sm:p-6 text-left">
    <h3 className="font-heading text-2xl font-bold">{showCard ? "Save your card. Pay after cleaning." : "When you pay"}</h3>
    <dl className="mt-5 space-y-5 text-lg leading-relaxed">
      {showCard && <div><dt className="font-semibold">Today: $0</dt><dd className="mt-1 text-base">Save a card for this visit through Stripe, so you won’t need to enter it after cleaning. Gatehouse never sees or stores your full card number.</dd></div>}
      <div><dt className="font-semibold">Review, then pay</dt><dd className="mt-1 text-base">After cleaning, we send your photo report. Choose “Approve &amp; pay” to charge your card.</dd></div>
      <div><dt className="font-semibold">24 hours to review</dt><dd className="mt-1 text-base">You have 24 hours to review your report after we send it. If you haven't approved it or reported an issue, we'll charge your card at the next scheduled billing time after that window.</dd></div>
      <div><dt className="font-semibold">Something missed?</dt><dd className="mt-1 text-base">{ISSUE_STEPS} Do this within those 24 hours. {ISSUE_CONFIRMATION} After that, payment requires your approval.</dd></div>
    </dl>
  </section>;
}
