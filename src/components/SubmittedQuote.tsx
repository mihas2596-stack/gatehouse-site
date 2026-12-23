import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import SEO from "@/components/SEO";

export type QuoteReceipt = {
  details: { extras: string; home: string; address: string; contact: string; date: string; service: string; price: string };
  submission: {
    submitted: boolean;
    kind: "booking" | "custom" | "duplicate";
    bt?: string;
    recap: { originalCents?: number; price: string; email: string; date: string; status: string; response: string };
    plan: { service: string; first: number | null; recurring: number | null; frequency?: string };
    customerEmailSent?: boolean;
    serverPriceChanged: boolean;
  };
};

export function SubmittedQuote({ receipt }: { receipt: QuoteReceipt }) {
  const { details, submission } = receipt;
  return (
    <div className="page-shell readable-flow">
      <section className="container max-w-xl py-10">
        <SEO title="Your submitted request | Gatehouse" description="Review your cleaning request." url="https://www.gatehousehomecleaning.com/quote" noindex />
        <h1 className="font-heading text-3xl font-bold">Your submitted request</h1>
        <p className="mt-2">We already have this request. You can return to its status below.</p>
        <dl className="my-6 grid gap-3 rounded-xl border border-border p-5">
          {Object.entries({ Service: details.service, Home: details.home, ...(details.extras ? { Extras: details.extras } : {}), "Requested date": details.date, Address: details.address, Contact: details.contact, "Your price": details.price }).map(([label, value]) => (
            <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd className="font-semibold [overflow-wrap:anywhere]">{value}</dd></div>
          ))}
        </dl>
        <Button asChild variant="hero"><Link to="/thank-you" state={submission}>Return to your request</Link></Button>
        {submission.bt && <Link reloadDocument className="ml-4 inline-flex min-h-[44px] items-center underline" to={`/visit?bt=${encodeURIComponent(submission.bt)}`}>Your visit</Link>}
      </section>
    </div>
  );
}
