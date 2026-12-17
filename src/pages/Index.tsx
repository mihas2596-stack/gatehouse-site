import { useEffect, useRef, useState } from "react";
import { Helmet } from "react-helmet-async";
import { Link } from "react-router-dom";
import SEO from "@/components/SEO";
import { Button } from "@/components/ui/button";
import ReportShowcase from "@/components/ReportShowcase";
import heroImage from "@/assets/hero-real-bedroom.webp";

import { CITIES } from "@/config/cities";

const cities = CITIES.map((c) => c.name);

const howItWorks = [
  {
    n: "01",
    title: "See your price",
    text: "Tell us about your home and choose a cleaning.",
  },
  {
    n: "02",
    title: "Request your visit",
    text: "We’ll email you to confirm your date, arrival window and who’s coming.",
  },
  {
    n: "03",
    title: "Review your clean",
    text: "Get a private photo report and checklist after the visit. You can approve the report to pay.",
  },
];

const Index = () => {
  const [sampleOpen, setSampleOpen] = useState(false);
  const sampleLinkRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const syncSampleLink = () => setSampleOpen(window.location.hash === "#sample-report");
    syncSampleLink();
    window.addEventListener("hashchange", syncSampleLink);
    return () => window.removeEventListener("hashchange", syncSampleLink);
  }, []);
  // Tell the floating action to stand down while the sample is open:
  // its checklist otherwise scrolls underneath the pill.
  useEffect(() => {
    document.body.dataset.sampleOpen = sampleOpen ? "true" : "false";
    return () => { delete document.body.dataset.sampleOpen; };
  }, [sampleOpen]);
  const closeSample = () => {
    setSampleOpen(false);
    if (window.location.hash === "#sample-report") {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
    sampleLinkRef.current?.focus();
  };
  return (
  <div className="bg-background">
    <SEO
      title="House Cleaning in North Atlanta | Gatehouse"
      description="One-time, recurring and deep house cleaning in Sugar Hill, Suwanee, Buford, Duluth, Johns Creek, Alpharetta and Roswell. See your price online."
      url="https://gatehousehomecleaning.com/"
    />
    <Helmet>
      <script type="application/ld+json">{JSON.stringify({
        "@context": "https://schema.org",
        "@type": "Organization",
        "@id": "https://www.gatehousehomecleaning.com/#business",
        name: "Gatehouse Home Cleaning",
        url: "https://www.gatehousehomecleaning.com/",
        image: "https://www.gatehousehomecleaning.com/og-image.png",
        email: "hello@gatehousehomecleaning.com",
        areaServed: cities.map((name) => ({
          "@type": "City",
          name,
          containedInPlace: { "@type": "State", name: "Georgia" },
        })),
      })}</script>
    </Helmet>

    {/* 1. HERO — one headline, one sentence, one action. */}
    <section className="hero-section border-b border-border/60 bg-background pt-6 pb-7 md:py-10 lg:py-14">
      <div className="container max-w-[1320px]">
        <div className="grid grid-cols-1 items-center gap-8 md:grid-cols-[0.9fr_1.1fr] md:gap-10 lg:gap-14">
          <div className="text-center md:text-left">
            <p className="mb-3 text-sm font-semibold tracking-wide text-primary">HOUSE CLEANING IN NORTH ATLANTA</p>
            <h1 className="hero-h1 font-heading text-[34px] font-extrabold leading-[1.18] text-sage-foreground md:text-[44px] lg:text-[60px]">
              A cleaner home.<br />More time for you.
            </h1>
            <p className="mt-4 max-w-md mx-auto md:mx-0 text-lg leading-relaxed text-foreground">
              One-time, recurring, and deep cleaning. Review your private photo report before you pay.
            </p>
            <Button asChild variant="hero" size="lg" className="mt-5 min-h-12 w-full rounded-full px-8 sm:w-auto">
              <Link to="/quote" data-main-cta>See My Price</Link>
            </Button>
            <p className="mt-2 text-sm text-muted-foreground">No email or card needed to see your price.</p>
            <a ref={sampleLinkRef} href="#sample-report" aria-expanded={sampleOpen} aria-controls="home-sample-report" onClick={() => setSampleOpen(true)} className="mt-2 inline-flex min-h-[44px] items-center font-semibold text-primary underline">See a sample photo report</a>
          </div>
          <figure id="work-photo" className="scroll-mt-24">
            <img
              src={heroImage}
              alt="Freshly cleaned bedroom — real photo from a Gatehouse clean"
              loading="eager"
              className="aspect-[16/10] w-full rounded-2xl object-cover object-[center_35%] shadow-warm"
            />
            <figcaption className="sr-only">A bedroom after a Gatehouse cleaning.</figcaption>
          </figure>
        </div>
      </div>
    </section>

    {/* 2. HOW IT WORKS — three numbered steps, sample on demand, pay memo. */}
    <section className="border-b border-border/60 bg-[hsl(var(--surface-alt))] py-10 sm:py-12 lg:py-14" aria-labelledby="how-it-works">
      <div className="container">
        <div className="mx-auto max-w-5xl lg:grid lg:grid-cols-2 lg:grid-rows-[auto_1fr_auto] lg:items-start lg:gap-x-14">
          <h2 id="how-it-works" className="mb-5 font-heading text-[1.875rem] font-bold leading-tight text-sage-foreground sm:mb-6 sm:text-[2.125rem] lg:text-[2.25rem]">How it works</h2>
          <ol className="flex flex-col gap-5 lg:col-start-1 lg:row-start-2">
            {howItWorks.map(({ n, title, text }) => (
              <li key={n} className="flex items-start gap-3">
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary font-heading text-base font-bold text-primary-foreground"
                  aria-hidden="true"
                >
                  {n}
                </span>
                <div className="min-w-0">
                  <p className="font-heading text-[1.375rem] font-bold leading-tight text-sage-foreground lg:text-[1.5rem]">{title}</p>
                  <p className="mt-1 max-w-[60ch] text-base leading-normal text-foreground sm:text-lg">{text}</p>
                </div>
              </li>
            ))}
          </ol>
          {/* 3. WHEN YOU PAY — always visible, no manual-only implication. */}
          <section id="when-you-pay" aria-labelledby="when-you-pay-heading" className="mt-6 scroll-mt-24 rounded-2xl border border-border bg-card p-4 sm:p-6 lg:col-start-2 lg:row-start-1 lg:row-span-2 lg:mt-0">
            <h3 id="when-you-pay-heading" className="font-heading !text-[1.625rem] font-bold leading-tight text-sage-foreground sm:!text-[1.875rem] lg:!text-[2rem]">When you pay</h3>
            <p className="mt-3 text-lg leading-normal text-sage-foreground"><strong>Save your card at booking — you pay $0 today.</strong></p>
            <p className="mt-3 max-w-[60ch] text-base leading-relaxed text-foreground sm:text-lg">
              See your photo report before payment. Approve to pay, or report an issue.{" "}
              <br />
              You have 24 hours to review your report. If you haven't approved it or reported an issue, we'll charge your card at the next scheduled billing time after that window.
            </p>
          </section>
          <div id="sample-report" className="mt-3 scroll-mt-24 lg:col-span-2">
            <div className="flex flex-wrap items-center gap-x-4">
              {sampleOpen && (
                <Button variant="outline" size="sm" className="min-h-[48px] rounded-full px-5 text-[1.125rem]" onClick={closeSample}>
                  Hide sample report
                </Button>
              )}
              <Link to="/whats-included" className="inline-flex min-h-[48px] items-center font-semibold text-primary underline">
                See what&rsquo;s included
              </Link>
              <Link to="/faq" className="inline-flex min-h-12 items-center font-semibold text-primary underline">Read the FAQ</Link>
            </div>
            <div id="home-sample-report" className="mt-6" hidden={!sampleOpen}>
              {sampleOpen && (
                <>
                  <ReportShowcase />
                  <div className="mt-4 text-center">
                    <Button variant="outline" size="sm" className="min-h-[48px] rounded-full px-5 text-[1.125rem]" onClick={closeSample}>
                      Close sample report
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>

    <section className="pt-6 pb-3 md:pt-9">
      <div className="container text-center">
        <Button asChild variant="hero" size="lg" className="w-full rounded-full px-8 sm:w-auto">
          <Link to="/quote" data-main-cta>See My Price</Link>
        </Button>
      </div>
    </section>

    {/* Compact areas line — the cities stay on the homepage as one
        quiet line under the final CTA, not a standalone section. */}
    <p id="areas" className="scroll-mt-16 mx-auto max-w-2xl px-4 pb-6 text-center text-base text-muted-foreground">
      Serving {cities.join(", ")}.
      <Link to="/areas" className="ml-2 inline-flex min-h-[44px] items-center font-semibold text-primary underline">
        Check our service area
      </Link>
    </p>
  </div>
  );
};

export default Index;
