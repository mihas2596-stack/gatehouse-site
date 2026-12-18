import { Mail, Phone } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import SEO from "@/components/SEO";
import nikFounder from "@/assets/nik-founder.jpeg";

const About = () => {
  return (
    <div className="page-shell">
      <SEO
        title="About Gatehouse Home Cleaning"
        description="Meet Nick, owner of Gatehouse Home Cleaning. Residential cleaning in North Atlanta, with a clear checklist and photo report before payment."
        url="https://gatehousehomecleaning.com/about"
      />
      <section className="bg-warm-gradient py-6 md:py-12">
        <div className="container mx-auto grid max-w-5xl grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-4 md:grid-cols-[minmax(0,1fr)_2fr] md:gap-x-10">
          <img
            src={nikFounder}
            alt="Nick, founder of Gatehouse Home Cleaning"
            width={300}
            height={300}
            className="h-20 w-20 rounded-full object-cover object-top ring-1 ring-border sm:h-28 sm:w-28 md:row-span-3 md:h-auto md:w-full md:aspect-[4/5] md:rounded-2xl"
          />
          <h1 className="font-heading text-3xl font-bold leading-tight text-sage-foreground md:self-end md:text-[44px]">
            Meet Nick
            <span className="mt-1 block font-body text-base font-medium text-primary md:text-lg">Owner of Gatehouse Home Cleaning</span>
          </h1>
          <div className="col-span-2 text-base leading-relaxed text-foreground md:col-span-1 md:text-lg">
            <p>I work with independent cleaning professionals in North Atlanta. I coordinate your visit and make sure you know who’s coming and when.</p>
            <p className="mt-2">Questions about your home or your cleaning? You can reach me directly.</p>
            <p className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-base font-semibold text-primary underline-offset-4">
              <a href="tel:+17705258599" aria-label="Call Gatehouse Home Cleaning (770) 525-8599" className="inline-flex min-h-[44px] items-center gap-2 underline">
                <Phone className="h-4 w-4" aria-hidden="true" />(770) 525-8599
              </a>
              <a href="mailto:hello@gatehousehomecleaning.com" className="inline-flex min-h-[44px] min-w-0 items-center gap-2 underline max-[359px]:text-sm">
                <Mail className="h-4 w-4 shrink-0 max-[359px]:hidden" aria-hidden="true" /><span className="[overflow-wrap:anywhere]">hello@gatehousehomecleaning.com</span>
              </a>
            </p>
          </div>
          <div className="hidden md:block md:col-span-1 md:self-start">
            <Button variant="hero" size="lg" asChild className="w-full rounded-full sm:w-auto">
              <Link to="/quote" data-main-cta>See My Price</Link>
            </Button>
          </div>
        </div>
      </section>

      <section className="container mx-auto max-w-5xl py-8 md:py-12">
        <div className="grid gap-7 md:grid-cols-2 md:gap-10">
          <div>
            <h2 className="font-heading text-2xl font-bold">Before your visit</h2>
            <p className="mt-3 leading-relaxed">See your price online and request a date. We’ll email you to confirm your visit, arrival window and cleaner. You can cancel for free before cleaning starts.</p>
            <h3 className="mt-5 font-heading text-xl font-bold">Why every other week?</h3>
            <p className="mt-2 leading-relaxed">Regular cleaning helps keep dust and grime from building up. You can also book a one-time clean.</p>
            <Link to="/faq" className="mt-1 inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">See our FAQ</Link>
          </div>
          <div id="customer-reviews" className="scroll-mt-24">
            <h2 className="font-heading text-2xl font-bold">After your visit</h2>
            <p className="mt-3 leading-relaxed">You’ll get a private photo report and a checklist for each room. We never publish your report photos without your separate written permission.</p>
            <h3 className="mt-5 font-heading text-xl font-bold">Customer reviews and photos</h3>
            <p className="mt-2 leading-relaxed">We haven’t published any customer reviews here yet. You can see a bedroom we cleaned and try a sample report.</p>
            <div className="mt-1 flex flex-wrap gap-x-5">
              <Link to="/#work-photo" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">See the bedroom photo</Link>
              <Link to="/#sample-report" className="inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">View a sample photo report</Link>
            </div>
          </div>
        </div>
      </section>

      <div className="container mb-8 text-center">
        <Button variant="hero" size="lg" asChild className="w-full rounded-full sm:w-auto">
          <Link to="/quote" data-main-cta>See My Price</Link>
        </Button>
      </div>
    </div>
  );
};

export default About;
