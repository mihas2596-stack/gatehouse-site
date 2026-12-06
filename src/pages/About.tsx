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
      {/* HERO */}
      <section className="pt-12 pb-8 bg-warm-gradient">
        <div className="container text-center max-w-3xl">
          <p className="font-script text-xl text-golden mb-2">Our Story</p>
          <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-4">
            Meet Nick, <span className="text-gradient-gold">Owner of Gatehouse</span>
          </h1>
          <p className="text-lg text-foreground/80 max-w-2xl mx-auto">
            I manage Gatehouse and coordinate your visit with independent cleaning professionals in North Atlanta. You can reach me directly with questions about your request.
          </p>
          <p className="text-base text-foreground/80 max-w-2xl mx-auto mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-2">
            <a href="mailto:hello@gatehousehomecleaning.com" className="inline-flex min-h-[44px] items-center font-semibold text-primary underline break-all">hello@gatehousehomecleaning.com</a>
            <a href="tel:+17705258599" aria-label="Call Gatehouse Home Cleaning (770) 525-8599" className="inline-flex min-h-[44px] items-center font-semibold text-primary underline whitespace-nowrap">(770) 525-8599</a>
          </p>
          <div className="mt-6 hidden md:block">
            <Button variant="hero" size="lg" asChild>
              <Link to="/quote" data-main-cta>See My Price</Link>
            </Button>
          </div>
        </div>
      </section>

      {/* OWNER INTRO */}
      <section className="pt-6 pb-16">
        <div className="container">
          <div className="grid md:grid-cols-2 gap-8 items-center">
            <div className="aspect-[4/5] overflow-hidden rounded-2xl max-w-sm w-full max-h-[360px] md:max-h-none mx-auto md:mx-0">
              <img
                src={nikFounder}
                alt="Nick, founder of Gatehouse Home Cleaning"
                className="w-full h-full object-cover object-top"
              />
            </div>
            <p className="md:hidden text-center text-sm text-muted-foreground mt-2">Nick — Owner</p>
            <div>
              <p className="mb-6 text-lg leading-relaxed text-foreground">
                I coordinate your visit. We’ll email you to confirm your date, arrival window, and who’s coming.
              </p>
              <h2 className="font-heading text-2xl md:text-[34px] font-bold mb-6">
                Why every other week
              </h2>
              <p className="text-foreground/80 leading-relaxed">
                Every-other-week cleaning helps keep dust and grime from building up between visits. You can also book a one-time clean.
              </p>
            </div>
          </div>

        </div>
      </section>

      {/* MANIFESTO */}
      <section className="pt-16 pb-8 bg-warm-gradient">
        <div className="container max-w-5xl">
          <div className="text-center mb-10 max-w-2xl mx-auto">
            <p className="font-script text-xl text-golden mb-2">How We're Different</p>
            <h2 className="font-heading text-2xl md:text-[34px] font-bold mb-4">
              Know What to Expect Before Your Visit
            </h2>
            <p className="text-foreground/80 leading-relaxed">
              Clear price online before you book, a photo report after every clean, and every date confirmed with you. Cancellation rules are listed in our FAQ and Terms.
            </p>
            <div id="customer-reviews" className="mt-8 scroll-mt-24">
              <h3 className="font-heading text-xl font-bold">Customer reviews and photos</h3>
              <p className="mt-2 leading-relaxed text-foreground/80">
                We haven’t published any customer reviews here yet. You can see a bedroom we cleaned and explore a sample of the report you’ll get after your visit.
              </p>
              <div className="flex flex-wrap justify-center gap-x-6">
                <Link to="/#work-photo" className="inline-flex min-h-[44px] items-center font-semibold text-primary underline">See the bedroom photo</Link>
                <Link to="/#sample-report" className="inline-flex min-h-[44px] items-center font-semibold text-primary underline">View a sample photo report</Link>
              </div>
              <p className="mt-2 leading-relaxed text-foreground/80">Your private report photos are never published without your separate written permission.</p>
            </div>
          </div>

        </div>
      </section>

      {/* FAQ link */}
      <section className="pt-4 pb-10">
        <div className="container text-center max-w-2xl">
          <p className="text-foreground/80 text-base">
            Have questions? <Link to="/faq" className="text-primary font-semibold underline hover:no-underline">See our FAQ</Link>.
          </p>
        </div>
      </section>

      {/* CTA */}
      <section className="py-16 bg-peach-gradient">
        <div className="container text-center max-w-2xl">
          <h2 className="font-heading text-3xl font-bold mb-4">Ready to start?</h2>
          <p className="text-foreground/80 text-lg mb-8">
            See your price online and request your first visit.
          </p>
          <Button variant="hero" size="xl" asChild>
            <Link to="/quote" data-main-cta>See My Price</Link>
          </Button>
        </div>
      </section>
    </div>
  );
};

export default About;
