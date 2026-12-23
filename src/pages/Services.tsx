import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import SEO from "@/components/SEO";
import { PRICES, ADDONS , fmtPrice, globalTestCutActive, scaleTestPrice} from "@/config/calculator";

type ServiceCard = {
  startingPrice: number;
  title: string;
  link: string;
  desc: string;
};

const mainService: ServiceCard = {
  startingPrice: PRICES.recurring.S,
  title: "Every other week",
  link: "/quote?service=recurring",
  desc: "Standard cleaning every two weeks. We confirm the date, arrival window and cleaner for each visit.",
};

const alsoAvailable: ServiceCard[] = [
  {
    startingPrice: PRICES.deep.S, title: "Deep clean", link: "/quote?service=deep",
    desc: "For a lived-in home. Includes the insides of the oven, fridge, cabinets and drawers.",
  },
  {
    startingPrice: PRICES.standardOnetime.S,
    title: "One-time clean",
    link: "/quote?service=standard&frequency=onetime",
    desc: "Standard cleaning for a single visit. Includes dusting, floors, kitchen and bathrooms.",
  },
  {
    startingPrice: PRICES.moveinout.S,
    title: "Move‑in / Move‑out",
    link: "/quote?service=moveinout",
    desc: "For an empty home. Includes the insides of the oven, fridge, microwave, cabinets and drawers.",
  },
];

const Services = () => {
  // Owner test sessions (a verified tp1 token on the quote page sets this
  // flag for the tab) scale these cells to match the quote — so one
  // regime never shows two different prices for the same add-on.
  // Synchronous at render, NOT useEffect: the prerendered HTML must show
  // the same prices as the live page. A client-only flag starts false
  // during prerender, so the served page showed real prices while the
  // live page showed test prices (audit B1). sessionStorage is absent
  // during prerender — the try/catch falls back to the global window.
  const testPricing = (() => {
    try { return sessionStorage.getItem("gh_test_pricing") === "1" || globalTestCutActive(); } catch { return globalTestCutActive(); }
  })();
  const disp = (n: number): number => (testPricing ? scaleTestPrice(n) : n);
  return (
    <div className="page-shell">
      <SEO
        title="House Cleaning Services | Gatehouse Home Cleaning"
        description="Every-other-week house cleaning, plus one-time, deep and move-in or move-out cleans in North Atlanta. Prices online."
        url="https://gatehousehomecleaning.com/services"
      />
      {/* Hero */}
      <section className="pt-6 md:pt-10">
        <div className="container text-center max-w-3xl">
          <h1 className="font-heading text-3xl font-bold leading-tight md:text-[44px]">
            Choose your cleaning service
          </h1>
          <p id="service-pricing" className="mx-auto mt-3 max-w-[56ch] text-pretty text-base leading-normal">
            Starting prices cover up to 2 bedrooms and 2 full bathrooms. Your exact price depends on room counts and optional extras.
          </p>
          <Link to="/whats-included" className="my-1 inline-flex min-h-11 items-center font-semibold text-primary underline underline-offset-4">See the room-by-room checklist</Link>
        </div>
      </section>

      {testPricing && (
        <div className="container">
          <p className="mt-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 text-center">
            Test booking: prices on this page are reduced for a payment test.
          </p>
        </div>
      )}

      <section className="pt-2 pb-7">
        <div className="container grid max-w-5xl grid-cols-1 gap-4 md:grid-cols-2 md:gap-5">
          {[alsoAvailable[1], mainService, alsoAvailable[0], alsoAvailable[2]].map(service => (
            <article key={service.title} aria-describedby="service-pricing" className="flex flex-col rounded-2xl border border-border bg-card p-4 sm:p-6">
              <h2 className="font-heading text-2xl font-bold">{service.title}</h2>
              <p className="mt-1 font-semibold text-sage-foreground">
                {testPricing && <span className="mr-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold uppercase tracking-wide text-amber-900">Test price</span>}
                From {fmtPrice(disp(service.startingPrice))} per visit
              </p>
              <p className="mt-2 mb-4 text-base leading-normal">{service.desc}</p>
              <Button asChild variant="hero" size="lg" className="mt-auto rounded-full">
                <Link to={service.link} data-main-cta>See My Price<span className="sr-only"> for {service.title}</span></Link>
              </Button>
            </article>
          ))}
        </div>
      </section>

      <div className="container max-w-3xl">
        <p className="text-center text-base text-muted-foreground">
          Count bedrooms and full bathrooms separately. Your price is set by the larger of your two counts: up to 2 is Small, 3 is Medium, 4–5 is Large.
          Half bathrooms don’t change your price. For 6 or more bedrooms or full bathrooms, <a href="mailto:hello@gatehousehomecleaning.com" className="font-semibold text-primary underline">email us</a> for a custom quote.
        </p>
      </div>

      {/* Comparison — factual differences only, prices from the same config
          the quote form and the server charge by. One data source renders
          the desktop table and the mobile cards, so they can never drift. */}
      <section className="pt-8 pb-4 md:py-8 bg-background"><details open className="container max-w-4xl"><summary className="min-h-[48px] cursor-pointer text-lg font-semibold text-primary underline">Compare services and add-ons</summary>
        <div>
          <h2 className="mb-2 font-heading text-2xl font-bold">What’s the difference?</h2>
          <p className="mb-5 text-base leading-normal">
            Standard cleaning is available once or every other week. Choose deep cleaning for a lived-in home or move-in and move-out cleaning for an empty one.
          </p>
          <div className="hidden overflow-x-auto rounded-xl border border-border md:block">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="bg-card">
                  <th scope="col" className="p-4 font-semibold">Service details</th>
                  <th scope="col" className="p-4 font-heading font-bold">Standard</th>
                  <th scope="col" className="p-4 font-heading font-bold">Deep clean</th>
                  <th scope="col" className="p-4 font-heading font-bold">Move‑in / Move‑out</th>
                </tr>
              </thead>
              <tbody className="[&_td]:p-4 [&_th]:p-4 [&_tr]:border-t [&_tr]:border-border align-top">
                {comparisonRows(disp).map((row) => (
                  <tr key={row.label}>
                    <th scope="row" className="font-semibold">{row.label}</th>
                    <td>{row.standard}</td>
                    <td>{row.deep}</td>
                    <td>{row.move}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="md:hidden space-y-4">
            {comparisonCards(disp).map((card) => (
              <div key={card.title} className="rounded-xl border border-border bg-card p-4">
                <h3 className="mb-2 font-heading text-xl font-bold">{card.title}</h3>
                <dl className="divide-y divide-border text-sm">
                  {card.rows.map((r, rowIndex) => (
                    <div key={r.label} className={rowIndex === card.rows.length - 1
                      ? "grid gap-2 pt-3"
                      : "grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-x-3 py-2"}>
                      <dt className="text-muted-foreground">{r.label}</dt>
                      <dd className={rowIndex === card.rows.length - 1 ? "space-y-1 font-semibold" : "font-semibold text-right"}>{r.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm leading-relaxed text-muted-foreground">
            Deep and move-in/out prices already include the oven, fridge and cabinet interiors — they are never charged twice.
          </p>
        </div>
      </details>
      </section>

    </div>
  );
};

type ComparisonRow = { label: string; standard: React.ReactNode; deep: React.ReactNode; move: React.ReactNode };

const comparisonRows = (disp: (n: number) => number): ComparisonRow[] => [
  { label: "Best for", standard: "Regular upkeep of a lived-in home", deep: "A more detailed reset", move: "An empty home, moving in or out" },
  { label: "Home state", standard: "Lived-in home", deep: "Lived-in home", move: "Empty home — nothing left inside" },
  { label: "Room-by-room checklist", standard: "Included", deep: "Included", move: "Included" },
  { label: "Inside oven", standard: <>Add-on +{fmtPrice(disp(ADDONS.insideOven.price))} per visit</>, deep: "Included", move: "Included" },
  { label: "Inside fridge", standard: <>Add-on +{fmtPrice(disp(ADDONS.insideFridge.price))} per visit</>, deep: "Included", move: "Included" },
  { label: "Inside cabinets & drawers", standard: <>Add-on +{fmtPrice(disp(ADDONS.insideCabinets.price))} per visit</>, deep: "Included", move: "Included — every cabinet & drawer" },
  { label: "Interior windows", standard: <>Add-on +{fmtPrice(disp(ADDONS.interiorWindow.price))} per window</>, deep: <>Add-on +{fmtPrice(disp(ADDONS.interiorWindow.price))} per window</>, move: <>Add-on +{fmtPrice(disp(ADDONS.interiorWindow.price))} per window</> },
  {
    label: "Price — small / medium / large",
    standard: (
      <>
        <span className="block">small — {fmtPrice(disp(PRICES.standardOnetime.S))} one-time</span>
        <span className="block">medium — {fmtPrice(disp(PRICES.standardOnetime.M))} one-time</span>
        <span className="block">large — {fmtPrice(disp(PRICES.standardOnetime.L))} one-time</span>
        <span className="block">small — {fmtPrice(disp(PRICES.recurring.S))} every other week</span>
        <span className="block">medium — {fmtPrice(disp(PRICES.recurring.M))} every other week</span>
        <span className="block">large — {fmtPrice(disp(PRICES.recurring.L))} every other week</span>
      </>
    ),
    deep: <><span className="tabular-nums">{fmtPrice(disp(PRICES.deep.S))} / {fmtPrice(disp(PRICES.deep.M))} / {fmtPrice(disp(PRICES.deep.L))}</span> per visit</>,
    move: <><span className="tabular-nums">{fmtPrice(disp(PRICES.moveinout.S))} / {fmtPrice(disp(PRICES.moveinout.M))} / {fmtPrice(disp(PRICES.moveinout.L))}</span> per visit</>,
  },
];

const comparisonCards = (disp: (n: number) => number) => {
  const rows = comparisonRows(disp);
  const titles = ["Standard", "Deep clean", "Move‑in / Move‑out"] as const;
  const keys = ["standard", "deep", "move"] as const;
  return titles.map((title, i) => ({
    title,
    rows: rows.map((r) => ({ label: r.label, value: r[keys[i]] })),
  }));
};

export default Services;
