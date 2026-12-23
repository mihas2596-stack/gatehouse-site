import { CheckCircle2, Plus, X } from "lucide-react";
import { Link } from "react-router-dom";
import SEO from "@/components/SEO";
import { Button } from "@/components/ui/button";
import { CHECKLIST, NOT_INCLUDED } from "@/config/checklist";
import { ADDONS, fmtPrice, globalTestCutActive, scaleTestPrice } from "@/config/calculator";
import { useState } from "react";

const addons = [
  { ...ADDONS.insideOven, unit: "per visit" },
  { ...ADDONS.insideFridge, unit: "per visit" },
  { ...ADDONS.interiorWindow, unit: "per window" },
  { ...ADDONS.insideCabinets, unit: "per visit" },
  { ...ADDONS.pets, unit: "per visit" },
];

// Tasks that are NOT part of a standard visit: they apply on deep cleans
// or as add-ons. They stay in the shared CHECKLIST config (tests assert
// they are there), but on this page they must not sit inside an "included"
// list — they get their own separated note under the room card instead.
const ADDON_TASK_LABELS = new Set([
  "Inside oven cleaned (deep clean, or as an add-on)",
  "Inside fridge cleaned (deep clean, or as an add-on)",
  "Inside cabinets cleaned (deep clean, or as an add-on)",
]);

const WhatsIncluded = () => {
  // Same test regime as /services: one regime, one price, clearly labeled.
  // Synchronous at render, NOT useEffect — see Services.tsx (audit B1):
  // the prerendered HTML must show the same prices as the live page.
  const testPricing = (() => {
    try { return sessionStorage.getItem("gh_test_pricing") === "1" || globalTestCutActive(); } catch { return globalTestCutActive(); }
  })();
  const disp = (n: number): number => (testPricing ? scaleTestPrice(n) : n);
  // Mobile shows the first 3 tasks per room; the rest open on tap.
  // Desktop shows the full list (no toggle needed at that width).
  const [openRooms, setOpenRooms] = useState<Record<string, boolean>>({});
  const toggleRoom = (room: string) => setOpenRooms((prev) => ({ ...prev, [room]: !prev[room] }));
  return (
  <div className="page-shell">
    <SEO
      title="What's Included in a House Cleaning | Gatehouse"
      description="Room-by-room task list for every visit, the add-ons you can pick, and what we do not do."
      url="https://gatehousehomecleaning.com/whats-included"
    />

    <section className="bg-warm-gradient py-12 md:py-16">
      <div className="container max-w-3xl text-center">
        <p className="font-script text-xl text-golden mb-2">The full list</p>
        <h1 className="font-heading text-3xl md:text-[44px] font-bold mb-3">
          What's Included in a Standard Visit
        </h1>
        <p className="text-foreground text-lg md:hidden">
          Everything below is included in a standard visit. Add-ons are listed separately.
        </p>
        <p className="hidden text-foreground text-lg md:block">
          Everything in the room lists below is included in a standard visit. Add-ons are listed separately with their prices. Deep and move-in/out cleans already include oven, fridge and cabinet interiors; these are not charged twice.
        </p>
        <div className="mt-6 hidden md:block">
          <Button variant="hero" size="lg" asChild>
            <Link to="/quote" data-main-cta>See My Price</Link>
          </Button>
        </div>
      </div>
    </section>

    {testPricing && (
      <div className="container">
        <p className="mt-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 text-center">
          Test booking: prices on this page are reduced for a payment test.
        </p>
      </div>
    )}

    <section className="py-12 md:py-16">
      <div className="container max-w-5xl">
        <nav aria-label="Rooms" className="flex flex-wrap gap-2 mb-8">
          {CHECKLIST.map(({ room }) => (
            <a
              key={room}
              href={`#room-${room.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
              className="inline-flex min-h-[44px] items-center rounded-full border border-border bg-card px-3 py-1.5 text-sm font-medium"
            >
              {room}
            </a>
          ))}
          <a href="#addons" className="inline-flex min-h-[44px] items-center rounded-full border border-border bg-card px-3 py-1.5 text-sm font-medium">Add-ons</a>
          <a href="#not-included" className="inline-flex min-h-[44px] items-center rounded-full border border-border bg-card px-3 py-1.5 text-sm font-medium">Not included</a>
        </nav>
        <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
          {CHECKLIST.map(({ room, tasks }) => {
            const id = `room-${room.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
            const open = openRooms[room] === true;
            const addonTasks = tasks.filter((t) => ADDON_TASK_LABELS.has(t));
            const includedTasks = tasks.filter((t) => !ADDON_TASK_LABELS.has(t));
            return (
              <div key={room} id={id} className="rounded-2xl bg-card p-6 shadow-warm scroll-mt-24">
                <h2 className="mb-4 font-heading text-xl font-bold text-sage-foreground">{room}</h2>
                <ul className="space-y-2">
                  {includedTasks.map((task, i) => (
                    <li
                      key={task}
                      className={`${i >= 3 && !open ? "hidden md:flex" : "flex"} items-start gap-2 text-base leading-relaxed text-foreground`}
                    >
                      <CheckCircle2 className="mt-1 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                      <span>{task}</span>
                    </li>
                  ))}
                </ul>
                {addonTasks.length > 0 && (
                  <div className="mt-4 border-t border-border pt-3">
                    <p className="text-sm font-semibold text-foreground">Available as add-ons</p>
                    <ul className="mt-2 space-y-2">
                      {addonTasks.map((task) => (
                        <li key={task} className="flex items-start gap-2 text-base leading-relaxed text-muted-foreground">
                          <Plus className="mt-1 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                          <span>{task}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-sm text-muted-foreground">
                      <a href="#addons" className="font-semibold text-primary underline">See add-on prices</a> — deep and move-in/out cleans already include these.
                    </p>
                  </div>
                )}
                {includedTasks.length > 3 && (
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggleRoom(room)}
                    className="md:hidden mt-3 min-h-[44px] text-sm font-semibold text-primary underline"
                  >
                    {open ? "Show fewer tasks" : `Show all ${includedTasks.length} tasks`}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-10 grid grid-cols-1 gap-8 md:grid-cols-2">
          <div id="addons" className="rounded-2xl bg-card p-6 shadow-warm scroll-mt-24">
            <h2 className="mb-4 font-heading text-xl font-bold text-sage-foreground">Add-ons (fixed price)</h2>
            <ul className="space-y-2">
              {addons.map(({ label, price, unit }) => (
                <li key={label} className="flex items-center justify-between gap-4 text-base text-foreground">
                  <span>{label}</span>
                  <span className="font-semibold text-primary">+{fmtPrice(disp(price))} {unit}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm text-muted-foreground">
              Oven, fridge and cabinet interiors are already included in deep and move-in/out cleans — never charged twice. Cabinet cleaning includes drawers.
            </p>
          </div>
          <div id="not-included" className="rounded-2xl bg-card p-6 shadow-warm scroll-mt-24">
            <h2 className="mb-4 font-heading text-xl font-bold text-sage-foreground">Not included</h2>
            <ul className="space-y-2">
              {NOT_INCLUDED.map((item) => (
                <li key={item} className="flex items-start gap-2 text-base text-foreground">
                  <X className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="mt-10 text-center">
          <Button asChild variant="hero" size="lg" className="rounded-full px-8">
            <Link to="/quote" data-main-cta>See My Price</Link>
          </Button>
        </div>
      </div>
    </section>
  </div>
  );
};

export default WhatsIncluded;
