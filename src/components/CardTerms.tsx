type CardTermsProps = {
  confirmed?: boolean;
  blocked?: boolean;
  standalone?: boolean;
};

export default function CardTerms({ confirmed, blocked, standalone }: CardTermsProps) {
  return (
    <section id="card-terms" aria-label="How payment works" className="mb-3 rounded-xl bg-sage/15 p-4 text-left text-base leading-snug">
      {/* Refer to the content, not the region's accessible name. */}
      <div id="card-terms-text" className="space-y-2">
        {blocked ? (
          <p role="status">
            <strong>$0 to save a card.</strong> Automatic payment is blocked for this visit because an issue was reported.
            Updating your card does not restart it. You choose when to approve your report and pay.
          </p>
        ) : standalone ? (
          <p><strong>$0 charged today.</strong> Saving a card doesn’t request or confirm a cleaning.</p>
        ) : (
          <>
            <p><strong>$0 charged today.</strong> {confirmed ? "Your visit is already confirmed." : "Saving a card doesn’t confirm your visit."}</p>
            <p>
              After cleaning, we send your photo report. You have <strong>24 hours</strong> from then to{" "}
              <strong>approve and pay</strong> or <strong>report an issue</strong> to stop automatic payment.
            </p>
            <p>If you do neither, we’ll charge your card at the next scheduled billing time after those 24 hours.</p>
          </>
        )}
      </div>
    </section>
  );
}
