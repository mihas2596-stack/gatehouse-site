import { useEffect, useRef, useState } from "react";
import { Helmet } from "react-helmet-async";
import { Link } from "react-router-dom";
import SEO from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { ArrowDownRight, Images } from "lucide-react";
import ReportShowcase from "@/components/ReportShowcase";
import AskNick, { OwnerContactLinks } from "@/components/AskNick";
import ownerPortrait from "@/assets/nik-founder.jpeg";
import { publishedPhotos } from "@/config/workPhotos";

const example = publishedPhotos[0];

import { CITIES } from "@/config/cities";

const cities = CITIES.map((c) => c.name);

const howItWorks = [
  {
    n: "01",
    title: "See your price",
    text: "Enter your ZIP code and room counts. For 6+ bedrooms or 6+ full baths, we’ll email you a custom quote.",
  },
  {
    n: "02",
    title: "Request a date",
    text: "Choose a date and save a card with Stripe. Your visit is pending until we confirm your date, arrival window and cleaner by email.",
  },
  {
    n: "03",
    title: "Check the results",
    text: "Get a private photo report and checklist after the visit. Review each room and tell us if we missed anything.",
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
  const samplePanelRef = useRef<HTMLDivElement>(null);
  // Anchor navigation can happen before the demo has been mounted.
  useEffect(() => {
    if (!sampleOpen) return;
    const frame = requestAnimationFrame(() => {
      samplePanelRef.current?.focus({ preventScroll: true });
      samplePanelRef.current?.scrollIntoView?.({ block: "start", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [sampleOpen]);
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

    <section className="hero-section border-b border-border/60 bg-background pt-5 pb-6 md:py-10 lg:py-12">
      <div className="container grid max-w-[1280px] items-center gap-5 md:grid-cols-[0.94fr_1.06fr] md:gap-8 lg:gap-14">
        <div className="text-center md:text-left">
          <p className="mb-2 text-sm font-semibold tracking-wide text-primary md:mb-3">HOUSE CLEANING IN NORTH ATLANTA</p>
          <h1 className="hero-h1 font-heading text-[34px] font-bold leading-[1.12] tracking-[-0.02em] text-sage-foreground md:text-[clamp(2.5rem,4.9vw,4rem)]">
            A cleaner home.{" "}
            <span className="block">See the results</span>{" "}
            <em className="block font-medium">before you pay.</em>
          </h1>
          <p className="mx-auto mt-3 max-w-md text-balance text-lg leading-relaxed text-foreground md:mx-0 md:mt-5">
            One-time, recurring, and deep cleaning. Review your private photo report room by room.
          </p>
          <div className="mt-4 flex flex-col items-center md:mt-6 md:items-start">
            <Button asChild variant="hero" size="lg" className="min-h-12 w-full rounded-full px-8 md:w-auto">
              <Link to="/quote" data-main-cta aria-describedby="price-hint">See My Price</Link>
            </Button>
            <p id="price-hint" className="mt-2 w-full text-sm text-muted-foreground">No email or card needed to get started.</p>
            <AskNick />
            <details className="mt-1 w-full max-w-md text-left text-sm leading-relaxed">
              <summary className="cursor-pointer py-3 text-center font-semibold text-sage-foreground underline underline-offset-4 md:text-left">Who comes to my home?</summary>
              <p>Nick, the owner, coordinates your cleaning. Check your private visit page for the name of your assigned cleaner or team.</p>
              <p className="mt-2">Stripe handles card details. Only share door codes on your private visit page. Keep the link private.</p>
              <a className="inline-flex min-h-11 items-center font-semibold underline" href="mailto:hello@gatehousehomecleaning.com">Email Nick directly</a>
            </details>
          </div>
        </div>
        <figure id="work-photo" className="mx-auto w-full max-w-lg scroll-mt-24 rounded-2xl bg-card shadow-warm ring-1 ring-border/70 md:max-w-none">
          <div className="relative">
            <img
              src={example.src}
              alt={example.alt}
              width={1120} height={840}
              loading="eager"
              className="aspect-[16/9] h-auto w-full rounded-t-2xl object-cover object-center md:aspect-[5/4] lg:aspect-[16/10]"
            />
            <span className="absolute bottom-3 left-3 rounded-md bg-background/95 px-2 py-1 text-xs font-medium text-sage-foreground">After cleaning · {example.caption}</span>
          </div>
          <figcaption className="flex flex-wrap items-center justify-between gap-x-2 px-3 py-1.5 min-[370px]:px-4 md:px-5 lg:px-6">
            <Link to="/gallery" className="inline-flex min-h-11 items-center gap-1.5 rounded text-sm font-semibold text-sage-foreground underline underline-offset-4 lg:text-base">
              <Images className="hidden size-[18px] min-[360px]:block" aria-hidden="true" />
              Our Work
            </Link>
            <a ref={sampleLinkRef} href="#sample-report" aria-label="See a sample photo report" aria-expanded={sampleOpen} aria-controls="home-sample-report"
              onClick={() => setSampleOpen(true)}
              className="inline-flex min-h-11 items-center gap-1 rounded text-sm font-semibold text-primary underline underline-offset-4 focus-visible:outline-offset-4 lg:text-base">
              Sample photo report
              <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
            </a>
          </figcaption>
        </figure>
      </div>
    </section>

    <div id="sample-report">
      <div id="home-sample-report" ref={samplePanelRef} hidden={!sampleOpen} tabIndex={-1}
        role="region" aria-label="Sample photo report" className="outline-none">
        {sampleOpen && <ReportShowcase onClose={closeSample} />}
      </div>
    </div>

    <section className="border-b border-border/60 bg-[hsl(var(--surface-alt))] py-7 sm:py-9 lg:py-12" aria-labelledby="how-it-works">
      <div className="container">
        <div className="mx-auto max-w-5xl md:grid md:grid-cols-2 md:grid-rows-[auto_auto_1fr] md:items-start md:gap-x-7 lg:gap-x-14">
          <h2 id="how-it-works" className="mb-5 font-heading text-[1.875rem] font-bold leading-tight text-sage-foreground sm:mb-6 sm:text-[2.125rem] lg:text-[2.25rem]">How it works</h2>
          <ol className="flex flex-col gap-4 md:col-start-1 md:row-start-2 lg:gap-5">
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
                  <p className="mt-1 max-w-[60ch] text-base leading-normal text-foreground lg:text-lg">{text}</p>
                </div>
              </li>
            ))}
          </ol>
          {/* 3. WHEN YOU PAY — always visible, no manual-only implication. */}
          <section id="when-you-pay" aria-labelledby="when-you-pay-heading" className="mt-4 scroll-mt-24 rounded-2xl border border-border bg-card px-4 pt-4 pb-2 sm:px-5 sm:pt-5 md:col-start-2 md:row-start-1 md:row-span-3 md:mt-0 lg:px-6 lg:pt-6 lg:pb-3">
            <h3 id="when-you-pay-heading" className="font-heading !text-[1.625rem] font-bold leading-tight text-sage-foreground sm:!text-[1.875rem] lg:!text-[2rem]">When you pay</h3>
            <p className="mt-3 text-base leading-normal text-sage-foreground lg:text-lg"><strong>Save your card at booking — you pay $0 today.</strong></p>
            <p className="mt-3 max-w-[60ch] text-base leading-normal text-foreground lg:text-lg">
              You have <strong>24 hours</strong> after we send your photo report to review it. Approve to pay, or report a problem to stop automatic payment for that visit. If you do neither, we’ll charge your card at the next scheduled billing time after that window.
            </p>
            <Link to="/faq#reclean" className="mt-1 inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">How free re-cleans work</Link>
          </section>
          <div className="mt-2 flex flex-wrap items-center gap-x-5 md:col-start-1 md:row-start-3">
            <Link to="/whats-included" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">See what&rsquo;s included</Link>
            <Link to="/faq" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">Read the FAQ</Link>
          </div>
        </div>
      </div>
    </section>

    <section aria-labelledby="meet-nick" className="hidden border-b border-border/60 bg-card nav:block">
      <div className="container mx-auto grid max-w-5xl grid-cols-[auto_minmax(0,1fr)_20rem] items-center gap-6 py-6">
        <img
          src={ownerPortrait}
          alt="Nick, owner of Gatehouse Home Cleaning"
          width={96}
          height={96}
          loading="lazy"
          className="size-24 rounded-full object-cover object-top ring-1 ring-border"
        />
        <div>
          <h2 id="meet-nick" className="font-heading text-3xl font-bold leading-tight text-sage-foreground">
            Hi, I’m Nick<span className="mt-0.5 block font-body text-base font-medium text-muted-foreground">Owner of Gatehouse</span>
          </h2>
          <p className="mt-2 text-base text-foreground">
            I coordinate your visit with your cleaner. If you have any questions, text or email me directly.
          </p>
          <Link to="/about" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">About Gatehouse</Link>
        </div>
        <OwnerContactLinks />
      </div>
    </section>

    <section className="py-5 md:py-7 xl:pt-8 xl:pb-6">
      <div className="container flex flex-col items-center justify-center gap-y-1 text-center md:flex-row md:gap-x-10 xl:flex-col xl:gap-y-3">
        <Button asChild variant="hero" size="lg" className="w-full rounded-full px-8 md:w-auto">
          <Link to="/quote" data-main-cta>See My Price</Link>
        </Button>
        <p id="areas" className="max-w-2xl scroll-mt-16 text-base text-muted-foreground xl:px-4">
          <span className="hidden xl:inline">Serving {cities.join(", ")}.{" "}</span>
          <Link to="/areas" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4 xl:ml-2">
            Check our service area
          </Link>
        </p>
      </div>
    </section>
  </div>
  );
};

export default Index;
