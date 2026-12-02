const atlantaClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});

function atlantaTime(iso?: string | null) {
  if (!iso) return null;
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return null;
  return <strong><time dateTime={iso}>{atlantaClock.format(timestamp)}</time> (Atlanta time)</strong>;
}

export function ReportTiming({ issueDeadline, damageDeadline, billingDeadline }: {
  issueDeadline?: string | null;
  damageDeadline?: string | null;
  billingDeadline?: string | null;
}) {
  const missedCleaning = atlantaTime(issueDeadline);
  const propertyDamage = atlantaTime(damageDeadline);
  const billing = atlantaTime(billingDeadline);
  if (!missedCleaning && !propertyDamage && !billing) return null;
  return (
    <div className="my-3 space-y-2 text-sm">
      {missedCleaning && <p>Report any missed cleaning by {missedCleaning}.</p>}
      {propertyDamage && <p>Report property damage by {propertyDamage}.</p>}
      {billing && (
        <p>
          If you haven’t approved or reported an issue, your card can be charged at the next scheduled billing time
          {billingDeadline === issueDeadline ? " after that deadline." : <> after {billing}.</>}
        </p>
      )}
    </div>
  );
}
