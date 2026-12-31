import { arrivalChoices, arrivalLabels, arrivalLabel, type ArrivalChoice } from "@/lib/arrivalPreference";
import { AgreedExtras } from "@/components/AgreedExtras";
import { agreedExtras, selectedExtras, type AgreedExtra } from "@/config/deepAreas";
import { useBookingPromo } from "@/components/useBookingPromo";
import { PrivateQuote, type PrivateOffer, type QuoteCardStep } from "@/components/PrivateQuote";
import type { RepeatVisit } from "@/lib/repeatVisit";
import { priorityNames, readPriority, visitPriorities, type VisitPriority } from "../../api/_visit_priority";
import { RECLEAN_TERMS_VERSION } from "@/config/reclean";
import { requestJson } from "@/lib/requestJson";
import { CANCELLATION_POLICY_SUMMARY } from "@/config/cancellation";
import { QUOTE_SMS, QUO_QUOTE_SMS } from "@/lib/smsDisclosure";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, useNavigate, useLocation, Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import CardTerms from "@/components/CardTerms";
import SEO from "@/components/SEO";
import { PENDING_VISIT_EMAIL } from "@/lib/pending-visit";
import { SubmittedQuote, type QuoteReceipt } from "@/components/SubmittedQuote";
import { campaignAttribution, trackFunnel } from "@/lib/measurement";
import { Home, Search, Package } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  calcPrice,
  kitchenAlternative,
  globalTestCutActive,
  priceBreakdown,
  scaleTestPrice,
  testCapApplied,
  tierFor,
  ADDONS,
  ADDONS_INCLUDED_IN,
  MAX_INTERIOR_WINDOWS,
  BEDROOM_CHOICES,
  FULL_BATH_CHOICES,
  HALF_BATH_CHOICES,
  FREQUENCY_OPTIONS,
  FREQUENCY_LABEL,
  SERVICE_OPTIONS,
  SERVICE_LABEL_CALC,
  type CalcServiceKey,
  type FrequencyKey,
  type PriceBreakdown,
} from "@/config/calculator";

import { SERVICE_ZIPS, earliestServiceDate, validServiceDate } from "@/config/service-area";
import { PHOTO_RETENTION_SUMMARY, PHOTO_PUBLICATION_PERMISSION } from "@/config/photo-privacy";

const resolveService = (param: string | null): CalcServiceKey => {
  const p = (param ?? "").toLowerCase();
  if (p.includes("move")) return "moveinout";
  if (p.includes("deep")) return "deep";
  return "standard";
};

// Exact consent wording, stored with every booking request.
const TERMS_CONSENT_TEXT =
  "I agree to the Terms, including binding arbitration (Section 16), and acknowledge the Privacy Policy.";
const PHOTO_CONSENT_MAIN =
  "I agree to photos of the cleaned rooms for my private cleaning report.";
const PHOTO_CONSENT_SUB = `${PHOTO_RETENTION_SUMMARY} ${PHOTO_PUBLICATION_PERMISSION} Before your visit, mark any rooms you don't want photographed on your visit page.`;
const PHOTO_CONSENT_TEXT = `${PHOTO_CONSENT_MAIN} ${PHOTO_CONSENT_SUB}`;

type QuoteDraft = {
  visitPriority?: VisitPriority;
  savedAt: number;
  zip: string;
  bedrooms: number;
  fullBaths: number;
  halfBaths: number;
  frequency: FrequencyKey;
  service: CalcServiceKey;
  addons: {
    insideOven: boolean;
    insideFridge: boolean;
    insideCabinets: boolean;
    interiorWindows: number;
    pets: boolean;
  };
  // Old three-step drafts can resume on the combined details screen.
  step?: 1 | 2 | 3;
  promoExpected?: boolean;
  agreedExtras?: AgreedExtra[];
  emailEntry?: boolean;
  contact?: {
    name: string;
    email: string;
    phone: string;
    address: string;
    date: string;
    arrival?: ArrivalChoice;
    city: string;
    state: string;
    apt: string;
  };
};

const QUOTE_DRAFT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

// MB-28: the State field serves Georgia only. Accept the full name
// ("Georgia", any case) and normalize it to "GA" so typing the honest
// name never fails validation.
const normalizeStateInput = (v: string): string =>
  v.trim().toUpperCase() === "GEORGIA" ? "GA" : v;

function readQuoteDraft(key: string | null): Partial<QuoteDraft> {
  if (!key) return {};
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    const draft: Partial<QuoteDraft> = JSON.parse(raw);
    const age = Date.now() - (draft.savedAt ?? 0);
    if (age >= 0 && age < QUOTE_DRAFT_MAX_AGE_MS) return draft;
    sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled or the draft may be unreadable. */ }
  return {};
}

declare let initialGatehouseInvite: string | undefined;
const Quote = () => {
  const location = useLocation();
  const fragment = new URLSearchParams(location.hash.slice(1));
  const fromInvite = fragment.has("invite");
  const [initialToken] = useState(() => fromInvite && typeof initialGatehouseInvite === "string" ? initialGatehouseInvite : "");
  useEffect(() => {
    if (initialToken) initialGatehouseInvite = "";
  }, [initialToken]);
  const receipt = location.state?.quoteReceipt as QuoteReceipt | undefined;
  const draftKey = useMemo(() => {
    const params = new URLSearchParams(location.search);
    if (fromInvite || params.has("tp")) return null;
    if (!location.state?.repeatVisit && !params.has("service") && !params.has("frequency") && !params.has("city")) return "gh_quote_draft_v1";
    if (location.state?.quoteDraftKey) return location.state.quoteDraftKey as string;
    // A new click on the same ad must not overwrite an earlier history
    // entry's manual choices. The marker survives Back and page reloads.
    const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `gh_quote_draft_v1:entry:${id}`;
  }, [location.key, location.search, location.state, fromInvite]);
  const formKey = draftKey === "gh_quote_draft_v1" ? location.search : draftKey ?? location.search;
  if (fromInvite) {
    return <PrivateQuote key={location.key} invite={fragment.get("invite") || initialToken}>
      {(offer, card) => <QuoteForm draftKey={null} offer={offer} card={card} />}
    </PrivateQuote>;
  }
  return receipt ? <SubmittedQuote receipt={receipt} /> : <QuoteForm key={formKey} draftKey={draftKey} />;
};

const QuoteForm = ({ draftKey, offer, card }: { draftKey: string | null; offer?: PrivateOffer; card?: QuoteCardStep }) => {
  const collectDetails = !!card && !card.active;
  const waitingForCode = card?.active && !offer?.promo_amount_cents;
  const location = useLocation();
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const initialService = resolveService(params.get("service"));
  // A fresh ordinary quote is one-time. Keep explicit recurring campaigns
  // and the existing Services link; saved/manual choices still win below.
  const initialFrequency: FrequencyKey = params.get("frequency") === "every2weeks" ||
    (params.get("frequency") !== "onetime" && params.get("service")?.toLowerCase() === "recurring")
    ? "every2weeks" : "onetime";
  const repeatVisit = location.state?.repeatVisit as RepeatVisit | undefined;
  const selectedService = !!repeatVisit || params.has("service") || params.has("frequency") || params.has("city");
  // The URL initializes a new ad visit; its own draft wins on Back/reload.
  const [draft] = useState<Partial<QuoteDraft>>(() =>
    offer ? {
      service: "deep", frequency: "onetime", zip: offer.zip, bedrooms: offer.bedrooms, fullBaths: offer.full_baths, halfBaths: offer.half_baths,
      addons: { insideOven: true, insideFridge: true, insideCabinets: true, interiorWindows: offer.windows, pets: offer.pets },
    } : selectedService && !location.state?.quoteDraftKey ? repeatVisit ?? {} : { ...repeatVisit, ...readQuoteDraft(draftKey) }
  );
  useEffect(() => {
    if (draftKey && selectedService && !location.state?.quoteDraftKey) {
      navigate(location.pathname + location.search + location.hash, { replace: true, state: { ...location.state, quoteDraftKey: draftKey } });
    }
  }, [draftKey, selectedService, location, navigate]);
  const [bedrooms, setBedrooms] = useState<number>(draft.bedrooms ?? 3);
  const [fullBaths, setFullBaths] = useState<number>(draft.fullBaths ?? 2);
  const [halfBaths, setHalfBaths] = useState<number>(draft.halfBaths ?? 0);
  const [frequency, setFrequency] = useState<FrequencyKey>(draft.frequency ?? initialFrequency);
  const [service, setService] = useState<CalcServiceKey>(draft.service ?? initialService);
  const [zip, setZip] = useState(draft.zip ?? "");
  // Owner price-test mode: a signed `tp` token in the URL switches this
  // quote to reduced test prices — but ONLY after the server verifies the
  // token (signature + expiry). An unverified token never scales prices,
  // so ordinary visitors can never see test prices by guessing a parameter.
  const testToken = offer ? "" : params.get("tp") ?? "";
  const [testTokenOk, setTestTokenOk] = useState(false);
  const [testTokenChecked, setTestTokenChecked] = useState(testToken === "");
  useEffect(() => {
    if (!testToken) return;
    let cancelled = false;
    requestJson(`/api/owner-auth?token=${encodeURIComponent(testToken)}`)
      .then(({ data }) => data)
      .then((d) => { if (!cancelled) { setTestTokenOk(d?.ok === true); setTestTokenChecked(true); } })
      .catch(() => { if (!cancelled) setTestTokenChecked(true); });
    return () => { cancelled = true; };
  }, [testToken]);
  useEffect(() => {
    if (offer) return;
    try {
      if (testTokenOk) sessionStorage.setItem("gh_test_pricing", "1");
      else sessionStorage.removeItem("gh_test_pricing");
    } catch { /* private mode */ }
  }, [testTokenOk, offer]);
  // Owner order 2026-10-24: during the 48h global test window every
  // visitor sees test prices, token or not.
  const globalCut = !offer && globalTestCutActive();
  const testMode = (testToken !== "" && testTokenOk) || globalCut;
  const dispPrice = (n: number): number => (testMode ? scaleTestPrice(n) : n);
  // Money display: whole dollars stay "$224", cents always show two
  // decimals ("$1.50", never "$1.5").
  const fmt$ = (n: number): string => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
  // US-style date for summaries ("November 7, 2026"). Noon avoids TZ shifts.
  const fmtDate = (iso: string): string => {
    const d = new Date(`${iso}T12:00:00`);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  };
  const [visitPriority, setVisitPriority] = useState(() => readPriority(draft.visitPriority));
  const [insideOven, setInsideOven] = useState(draft.addons?.insideOven ?? false);
  const [insideFridge, setInsideFridge] = useState(draft.addons?.insideFridge ?? false);
  const [insideCabinets, setInsideCabinets] = useState(draft.addons?.insideCabinets ?? false);
  const [windowCount, setInteriorWindows] = useState(draft.addons?.interiorWindows ?? 0);
  const [pets, setPets] = useState(draft.addons?.pets ?? false);
  const [entryByEmail, setEntryByEmail] = useState(draft.emailEntry === true);
  const [extraChoices, setExtraChoices] = useState(() => selectedExtras(draft.agreedExtras));
  const publicQuote = !offer && !testToken && !testMode;
  const tier = tierFor(bedrooms, fullBaths);
  const canChooseAreas = publicQuote && service === "deep" && tier !== null;
  const selected = canChooseAreas ? extraChoices : [];
  const areaNames = selected.map(key => agreedExtras[key].name);
  const emailEntry = canChooseAreas && entryByEmail;
  const requirePromo = selected.length > 0 || emailEntry;
  const allWindows = selected.includes("all_windows");
  const interiorWindows = allWindows ? 0 : windowCount;
  const changeExtra = (key: AgreedExtra, checked: boolean) => {
    setExtraChoices(prev => checked ? selectedExtras([...prev, key]) : prev.filter(k => k !== key));
  };

  const addons = useMemo(
    () => ({ insideOven, insideFridge, insideCabinets, interiorWindows, pets }),
    [insideOven, insideFridge, insideCabinets, interiorWindows, pets]
  );

  const [removedExtras, setRemovedExtras] = useState<{ label: string; selection: typeof addons } | null>(null);
  const resetPaidExtras = () => {
    setRemovedExtras(extrasSummary ? { label: extrasSummary, selection: addons } : null);
    setInsideOven(false);
    setInsideFridge(false);
    setInsideCabinets(false);
    setInteriorWindows(0);
    setPets(false);
  };
  const pickService = (next: CalcServiceKey) => {
    if (service !== "standard" && next === "standard" && frequency === "every2weeks") resetPaidExtras();
    if (service !== next && next !== "standard") setRemovedExtras(null);
    setService(next);
  };
  const pickFrequency = (next: FrequencyKey) => {
    if (frequency === "onetime" && next === "every2weeks") resetPaidExtras();
    if (next === "onetime" && removedExtras && (insideOven || insideFridge || insideCabinets || interiorWindows || pets)) setRemovedExtras(null);
    setFrequency(next);
  };

  // Frequency only applies to a standard clean.
  const isRecurring = service === "standard" && frequency === "every2weeks";

  // UNIFIED PRICE BREAKDOWN — the single source of truth for every price
  // shown on this page AND sent with the booking request. One first-visit
  // total, one recurring total, add-ons included in both (except add-ons
  // already covered by a deep clean). Replaces the scattered memos that
  // showed contradictory numbers at the same time.
  const breakdown = useMemo<PriceBreakdown | null>(
    () =>
      service === "standard"
        ? priceBreakdown({
            bedrooms,
            fullBaths,
            frequency,
            addons,
            testScale: testMode,
          })
        : null,
    [service, bedrooms, fullBaths, frequency, addons, testMode]
  );
  // Deep and move-in/out are one-time by nature.
  const oneTimeTotal = useMemo(
    () =>
      service === "deep" || service === "moveinout"
        ? calcPrice({ bedrooms, fullBaths, service, frequency: "onetime", addons, testScale: testMode })
        : null,
    [service, bedrooms, fullBaths, addons, testMode]
  );

  // Test-price cap notice (ChatGPT audit #1): true when the $1.50 test
  // cap actually lowered a total. The raw totals are recomputed with the
  // test scale off, so the notice appears only when the cap changed the
  // number the client sees — never on ordinary prices.
  const capApplied = useMemo(() => {
    if (!testMode) return false;
    if (service === "standard") {
      const raw = priceBreakdown({ bedrooms, fullBaths, frequency, addons, testScale: false });
      return raw !== null && (testCapApplied(raw.first_total) || testCapApplied(raw.recurring_total));
    }
    if (service === "deep" || service === "moveinout") {
      const raw = calcPrice({ bedrooms, fullBaths, service, frequency: "onetime", addons, testScale: false });
      return raw !== null && testCapApplied(raw);
    }
    return false;
  }, [testMode, service, bedrooms, fullBaths, frequency, addons]);

  // The headline first-visit price used for the booking request.
  const regularPrice = offer ? (offer.promo_amount_cents ?? offer.amount_cents) / 100 : service === "standard" ? breakdown?.first_total ?? null : oneTimeTotal;

  const originalCents = publicQuote && regularPrice !== null ? Math.round(regularPrice * 100) : null;
  const promo = useBookingPromo(originalCents,
    JSON.stringify([originalCents, zip, bedrooms, fullBaths, halfBaths, service, isRecurring, addons, selected]),
    draft.promoExpected === true, requirePromo);
  const mainPrice = promo.applied ? promo.applied.cents / 100 : regularPrice;
  const saveWithRequest = !!card?.active || !!promo.applied;

  // ZIP eligibility: empty = neutral; 5 digits and not in set = out of area.
  const zipEntered = zip.length === 5;
  const zipPartial = zip.length > 0 && zip.length < 5;
  const zipInArea = zipEntered && SERVICE_ZIPS.has(zip);
  const zipOutOfArea = zipEntered && !SERVICE_ZIPS.has(zip);
  // A valid in-area ZIP is the gate. Large homes (tier null: 6+ bedrooms or
  // 6+ full bathrooms) have no table price, but the request still goes
  // through — as a custom-quote request, not a ZIP error.
  const isLargeHome = tier === null;
  const canProceed = zipInArea;
  const showPrice = zipInArea && tier !== null;
  const alternative = !offer && !requirePromo && !promo.entered && showPrice ? kitchenAlternative({ bedrooms, fullBaths, service, frequency, addons, testScale: testMode }) : null;
  const pricePanel = useRef<HTMLDivElement>(null);
  const switchPackage = () => {
    if (!alternative) return;
    // A prior recurring selection must not become active when leaving Deep.
    setFrequency("onetime");
    setRemovedExtras(null);
    setInsideOven(alternative.extras.insideOven);
    setInsideFridge(alternative.extras.insideFridge);
    setInsideCabinets(alternative.extras.insideCabinets);
    setService(alternative.service);
    requestAnimationFrame(() => pricePanel.current?.focus({ preventScroll: true }));
  };

  // ---- Booking request form ----
  const { toast } = useToast();
  const [booking, setBooking] = useState({
    name: draft.contact?.name ?? "",
    email: draft.contact?.email ?? "",
    phone: draft.contact?.phone ?? "",
    address: draft.contact?.address ?? "",
    date: draft.contact?.date ?? "",
    arrival: arrivalChoices.find(key => key === draft.contact?.arrival) ?? "flexible" as ArrivalChoice,
    website: "",
    termsConsent: false,
    photoConsent: false,
    city: draft.contact?.city ?? "",
    state: normalizeStateInput(draft.contact?.state ?? "GA"),
    apt: draft.contact?.apt ?? "",
  });
  const [bookingErrors, setBookingErrors] = useState<Record<string, string>>({});
  // Step-1 validation errors: shown inline (never silent) when Continue is
  // pressed with a missing or invalid ZIP.
  const [step1ZipError, setStep1ZipError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [showOptionalPhone, setShowOptionalPhone] = useState(false);
  // A number supplied for optional texts may never become a phone contact
  // when the user goes back and changes the service or home size.
  const [textMobile, setTextMobile] = useState("");
  const contactPhone = emailEntry ? textMobile : booking.phone;
  const [smsConsent, setSmsConsent] = useState(false);
  const [smsExpanded, setSmsExpanded] = useState(false);
  // Only priced visit requests support service texts. A custom quote is email-only.
  const showSmsChoice = !offer && !isLargeHome && (!emailEntry || !!import.meta.env.VITE_QUO_QUOTE_ACTIVE);
  const sendPhone = !offer && (!emailEntry || (showSmsChoice && smsConsent));
  const smsDisclosure = import.meta.env.VITE_QUO_QUOTE_ACTIVE ? QUO_QUOTE_SMS : QUOTE_SMS;
  useEffect(() => {
    if (!showSmsChoice) { setSmsConsent(false); setSmsExpanded(false); }
  }, [showSmsChoice]);
  useEffect(() => {
    setTextMobile("");
    setSmsConsent(false);
    setSmsExpanded(false);
  }, [emailEntry]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitLock = useRef(false);
  const rejectedInput = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!isSubmitting && rejectedInput.current) {
      rejectedInput.current.scrollIntoView?.({ block: "center" });
      rejectedInput.current.focus();
      rejectedInput.current = null;
    }
  }, [isSubmitting]);
  const savedDetails = SERVICE_ZIPS.has(draft.zip ?? "") && (draft.step === 2 || draft.step === 3);
  const step: 1 | 2 = offer ? 2 : zipInArea && (location.state?.quoteStep ?? (savedDetails ? 2 : 1)) === 2 ? 2 : 1;
  const quoteUrl = location.pathname + location.search + location.hash;

  const priceAmount = useRef<HTMLDivElement>(null);
  const priceSeen = useRef(false);
  const formStarted = useRef(false);
  // A computed price below the fold isn’t a viewed price. Re-evaluate the
  // visible amount on consent, without replaying actions made before it.
  useEffect(() => {
    const amount = priceAmount.current;
    if (!amount || !publicQuote || step !== 1 || !showPrice || priceSeen.current) return;
    let visible = false;
    const report = () => {
      if (visible && !document.hidden && !priceSeen.current) {
        priceSeen.current = trackFunnel("gh_price_view", { form_type: "quote" });
      }
    };
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
      report();
    }, { threshold: 0.5 });
    observer.observe(amount);
    document.addEventListener("gh-consent", report);
    document.addEventListener("visibilitychange", report);
    return () => {
      visible = false;
      observer.disconnect();
      document.removeEventListener("gh-consent", report);
      document.removeEventListener("visibilitychange", report);
    };
  }, [publicQuote, step, showPrice]);

  const backToPrice = () => {
    if (location.state?.fromPrice && window.history.state?.idx > 0) navigate(-1);
    else navigate(quoteUrl, { replace: true, state: { ...location.state, quoteStep: 1 } });
  };

  // Draft save (moved below the step-2 state it reads): the draft covers
  // the whole form (steps 1 and 2) so a reload restores everything the
  // visitor typed. Consent checkboxes and prices stay out: consent is
  // re-given, prices recalculate.
  useEffect(() => {
    if (!draftKey) return;
    const current: QuoteDraft = {
      savedAt: Date.now(),
      zip, bedrooms, fullBaths, halfBaths, frequency, service, addons, visitPriority,
      step,
      ...(promo.entered ? { promoExpected: true } : {}),
      ...(entryByEmail ? { emailEntry: true } : {}),
      ...(extraChoices.length ? { agreedExtras: extraChoices } : {}),
      contact: {
        name: booking.name, email: booking.email, phone: emailEntry ? "" : booking.phone,
        address: booking.address, date: booking.date, arrival: booking.arrival, city: booking.city, state: booking.state, apt: booking.apt,
      },
    };
    try {
      sessionStorage.setItem(draftKey, JSON.stringify(current));
    } catch { /* A browser that blocks storage can still request a visit. */ }
  }, [draftKey, zip, bedrooms, fullBaths, halfBaths, frequency, service, addons, visitPriority, step, booking, promo.entered, extraChoices, entryByEmail, emailEntry]);
  // Extras start collapsed so the price form stays short; the summary
  // line always shows what is selected, even while collapsed.
  const [extrasOpen, setExtrasOpen] = useState(false);
  const includedAddons = ADDONS_INCLUDED_IN[service];
  const extrasSummary = offer ? offer.extras.join(", ") : [
    insideOven && !includedAddons.includes("insideOven") && "Inside oven",
    insideFridge && !includedAddons.includes("insideFridge") && "Inside fridge",
    insideCabinets && !includedAddons.includes("insideCabinets") && "Inside cabinets",
    ...areaNames,
    pets && "Pets",
    interiorWindows > 0 && `${interiorWindows} window${interiorWindows > 1 ? "s" : ""}`,
  ].filter(Boolean).join(", ");
  const firstStepRender = useRef(true);
  // Land at the top of the new step with focus on its heading. The
  // old code scrolled BEFORE React re-rendered (smooth scroll plus
  // Safari scroll anchoring left the user at the bottom of the new
  // step); scrolling after render, instantly, fixes it for every
  // transition, including Back/Edit buttons that only setStep.
  useEffect(() => {
    if (firstStepRender.current) { firstStepRender.current = false; return; }
    const heading = document.getElementById(`quote-step-${step}-heading`);
    heading?.scrollIntoView?.({ behavior: "auto", block: "start" });
    heading?.focus();
  }, [step]);
  const requestRef = useRef<{ id: string; time: string } | null>(null);
  // An edited quote represents a new intent; unchanged delivery retries reuse its ID.
  useEffect(() => {
    requestRef.current = null;
    setSubmitError("");
  }, [bedrooms, fullBaths, halfBaths, frequency, service, zip, addons, promo.applied, promo.entered, extraChoices, entryByEmail, emailEntry]);
  const refs = {
    name: useRef<HTMLInputElement>(null),
    email: useRef<HTMLInputElement>(null),
    phone: useRef<HTMLInputElement>(null),
    address: useRef<HTMLInputElement>(null),
    city: useRef<HTMLInputElement>(null),
    state: useRef<HTMLInputElement>(null),
    date: useRef<HTMLInputElement>(null),
    termsConsent: useRef<HTMLInputElement>(null),
    photoConsent: useRef<HTMLInputElement>(null),
  };
  // The first requestable date is tomorrow in Atlanta.
  const minDate = earliestServiceDate();
  const dateAvailable = validServiceDate(booking.date) && booking.date >= minDate;

  const handleBookingChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>
  ) => {
    requestRef.current = null;
    setSubmitError("");
    const t = e.target as HTMLInputElement;
    if (t.name === "phone") setSmsConsent(false);
    if (t.id === "b-mobile") {
      setTextMobile(t.value);
    } else if (t.type === "checkbox") {
      setBooking((p) => ({ ...p, [t.name]: t.checked }));
    } else if (t.name === "state") {
      // MB-28: "Georgia" becomes "GA" as soon as it is fully typed.
      setBooking((p) => ({ ...p, state: normalizeStateInput(t.value) }));
    } else {
      setBooking((p) => ({ ...p, [t.name]: t.value }));
    }
    setBookingErrors((p) => ({ ...p, [t.name]: "" }));
  };

  const fieldError = (field: "name" | "email" | "phone" | "address" | "city" | "state" | "date", value: string) => {
    if (field === "name") return value.trim().length < 1 ? "Enter your name." : "";
    if (field === "email")
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? "" : "Enter a valid email, like name@example.com.";
    if (field === "address") return value.trim().length < 5 ? "Enter your street address." : "";
    if (field === "city") return value.trim().length < 2 ? "Enter your city." : "";
    if (field === "state") {
      if (!value.trim()) return "Enter your state.";
      const normalized = value.trim().toUpperCase();
      return normalized === "GA" || normalized === "GEORGIA" ? "" : "We currently serve Georgia only — please enter GA.";
    }
    if (field === "date") {
      if (!validServiceDate(value) || value < minDate) return `Choose a valid date on or after ${fmtDate(minDate)}.`;
      return "";
    }
    if (!sendPhone || (isLargeHome && !value.trim())) return "";
    const digits = value.replace(/\D/g, "");
    return digits.length === 10 || (digits.length === 11 && digits.startsWith("1")) ? "" : "Enter a 10-digit US phone number.";
  };

  const handleBookingBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const name = e.target.name as "name" | "email" | "phone" | "address" | "city" | "state" | "date";
    if (!(["name", "email", "phone", "address", "city", "state", "date"] as string[]).includes(name)) return;
    setBookingErrors((p) => ({ ...p, [name]: fieldError(name, e.target.value) }));
  };

  const validateBooking = () => {
    const errs: Record<string, string> = {};
    (["date", "name", "email", "phone", "address", "city", "state"] as const).forEach((f) => {
      const msg = fieldError(f, f === "phone" ? contactPhone : booking[f]);
      if (msg) errs[f] = msg;
    });
    if (collectDetails) return errs;
    if (!booking.photoConsent) errs.photoConsent = "Please agree to photos for your private report.";
    if (!booking.termsConsent) errs.termsConsent = "Please agree to the Terms of Service and Privacy Policy.";
    return errs;
  };

  const goToStep2 = () => {
    if (!canProceed) {
      if (!zipEntered) setStep1ZipError(zip.length === 0 ? "Enter your ZIP code to see your price." : "Enter a 5-digit ZIP code, e.g. 30518.");
      document.getElementById("q-zip")?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      document.getElementById("q-zip")?.focus();
      toast({
        title: "Enter a ZIP in our service area",
        description: "We serve Sugar Hill, Suwanee, Buford, Duluth, Johns Creek, Alpharetta and Roswell.",
        variant: "destructive",
        // Validation toast: auto-dismiss so it never sits on the footer links.
        duration: 6000,
      });
      return;
    }
    // Give Back and Forward distinct price and details entries. Mark the
    // original entry so a newer saved draft cannot change its step.
    const priceState = { ...location.state, quoteStep: 1 };
    navigate(quoteUrl, { replace: true, state: priceState });
    navigate(quoteUrl, { state: { ...priceState, quoteStep: 2, fromPrice: true } });
    if (publicQuote) trackFunnel("gh_quote_review", { form_type: isLargeHome ? "custom_quote" : "quote" });
  };
  const priceSummaryText = isLargeHome
    ? "Custom quote — we confirm your price with you before confirming your visit, and before anything is charged"
    : service === "standard" && breakdown
      ? isRecurring
        ? `First visit ${fmt$(mainPrice)}, then ${fmt$(breakdown.recurring_total)} per visit, every other week`
        : `One-time: ${fmt$(mainPrice)}`
      : mainPrice !== null
        ? `${fmt$(mainPrice)} one-time`
        : "";
  const reviewPrice = isLargeHome
    ? "Custom quote before confirmation"
    : isRecurring && breakdown && mainPrice === breakdown.recurring_total
      ? `${fmt$(mainPrice)} per visit, every other week`
      : priceSummaryText;
  const canSubmit = canProceed && !isSubmitting && testTokenChecked && !promo.blocked;
  // Full address for the booking: street, unit, city, state, ZIP.
  const fullAddress = useMemo(() => {
    const street = booking.address.trim();
    const aptPart = booking.apt.trim() ? `, ${booking.apt.trim()}` : "";
    const cityPart = booking.city.trim();
    const stateZip = `${booking.state.trim()} ${zip}`.trim();
    return [street + aptPart, cityPart, stateZip].filter(Boolean).join(", ");
  }, [booking.address, booking.apt, booking.city, booking.state, zip]);
  const serviceAndFrequency = `${SERVICE_LABEL_CALC[service]} · ${isRecurring ? FREQUENCY_LABEL.every2weeks : FREQUENCY_LABEL.onetime}`;
  const homeSummary = `${bedrooms} bedroom${bedrooms === 1 ? "" : "s"} · ${fullBaths} full bathroom${fullBaths === 1 ? "" : "s"}${halfBaths > 0 ? ` · ${halfBaths} half bathroom${halfBaths === 1 ? "" : "s"}` : ""}`;

  const editDetails = () => {
    card?.show(false);
    setBooking(b => ({ ...b, photoConsent: false, termsConsent: false }));
    setSubmitError("");
    setBookingErrors({});
  };
  const handleBookingSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLock.current || promo.blocked) return;
    if (promo.applied && promo.applied.expires <= Date.now()) {
      promo.invalidate("This code expired. Ask Gatehouse for a new code.");
      return;
    }
    if (offer && (offer.exp <= Date.now() || (!collectDetails && offer.has_promo && (!offer.promo_code || !offer.promo_amount_cents)))) {
      setSubmitError("Reopen your private link or ask Gatehouse for a new quote.");
      return;
    }
    if (!canProceed) {
      toast({
        title: "Enter a ZIP in our service area",
        description: "We serve Sugar Hill, Suwanee, Buford, Duluth, Johns Creek, Alpharetta and Roswell.",
        variant: "destructive",
        // Validation toast: auto-dismiss so it never sits on the footer links.
        duration: 6000,
      });
      return;
    }
    const errs = validateBooking();
    setBookingErrors(errs);
    if (Object.keys(errs).length) {
      if (publicQuote) trackFunnel("gh_form_error", { form_type: isLargeHome ? "custom_quote" : "quote", error_stage: "validation" });
      // A stale submit error from an earlier attempt must not linger
      // next to the inline error shown for this attempt.
      setSubmitError(Object.values(errs)[0]);
      for (const field of Object.keys(errs) as Array<keyof typeof refs>) {
        const input = refs[field].current;
        if (errs[field] && input) {
          input.scrollIntoView?.({ block: "center" });
          input.focus();
          return;
        }
      }
      return;
    }
    if (collectDetails) {
      setSubmitError("");
      card?.show(true);
      return;
    }
    submitLock.current = true;
    setIsSubmitting(true);
    try {
      const included = ADDONS_INCLUDED_IN[service];
      const addonList = offer ? extrasSummary : [
        insideOven && !included.includes("insideOven") ? ADDONS.insideOven.label : "",
        insideFridge && !included.includes("insideFridge") ? ADDONS.insideFridge.label : "",
        insideCabinets && !included.includes("insideCabinets") ? ADDONS.insideCabinets.label : "",
        interiorWindows > 0 ? `${interiorWindows} interior windows` : "",
        pets ? ADDONS.pets.label : "",
        ...areaNames,
      ].filter(Boolean).join(", ");
      const summary = [
        `${bedrooms} BR`,
        `${fullBaths} full BA`,
        ...(halfBaths > 0 ? [`${halfBaths} half BA`] : []),
        !offer && tier ? `Tier ${tier}` : "",
        SERVICE_LABEL_CALC[service],
        service === "standard" ? FREQUENCY_LABEL[frequency] : "One-time",
        `Street address: ${fullAddress}`,
        zip ? `ZIP ${zip}` : "",
        promo.applied
          ? `Promo applied · ${priceSummaryText}`
          : offer && mainPrice !== null
          ? `Agreed total ${fmt$(mainPrice)} (one visit)`
          : isLargeHome
          ? "Custom quote requested — home has 6+ bedrooms or 6+ full bathrooms, no table price"
          : isRecurring && breakdown
            ? `First visit ${fmt$(breakdown.first_total)}, then ${fmt$(breakdown.recurring_total)} per visit, every other week`
          : breakdown
            ? `Total ${fmt$(breakdown.first_total)} (one visit)`
            : `Price ${fmt$(mainPrice)} per visit`,
        addonList ? `Add-ons (${isRecurring ? "every visit" : "this visit"}): ${addonList}` : "",
      ].filter(Boolean).join(" · ");
      // Idempotency: one request_id per booking attempt, kept in
      // sessionStorage so a retry — even after a page reload — reuses it and
      // the server reproduces the same booking instead of a duplicate. The id
      // rotates when the booking content changes or after a successful send.
      // The server binds all retries of a private quote to its signed ID.
      // Keep invitation details out of the ordinary draft and retry cache.
      if (offer && !requestRef.current) requestRef.current = { id: crypto.randomUUID(), time: new Date().toISOString() };
      if (!requestRef.current) {
        let id: string | null = null;
        try {
          // An SMS preference is not a new booking, including after a lost response.
          const intent = JSON.stringify([
            booking.name.trim(), booking.email.trim().toLowerCase(), sendPhone ? contactPhone.replace(/\D/g, "") : "",
            ...(emailEntry ? [true] : []),
            fullAddress, booking.date, service, bedrooms, fullBaths, halfBaths, isRecurring, addons,
            ...(selected.length ? [selected] : []),
            ...(promo.applied ? [promo.applied.code.toUpperCase().replace(/[\s-]/g, "")] : []),
          ]);
          // Store only a digest, never a second copy of the contact details.
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(intent));
          const sig = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
          if (sessionStorage.getItem("gh_request_sig") === sig) id = sessionStorage.getItem("gh_request_id");
          if (!id) {
            id = crypto.randomUUID();
            sessionStorage.setItem("gh_request_id", id);
            sessionStorage.setItem("gh_request_sig", sig);
          }
        } catch { id = crypto.randomUUID(); }
        requestRef.current = { id, time: new Date().toISOString() };
      }
      const consentRecord = [
        "Consent record",
        `Timestamp: ${requestRef.current.time}`,
        `terms_consent: ${booking.termsConsent} — "${TERMS_CONSENT_TEXT}"`,
        `photo_consent: ${booking.photoConsent} — "${PHOTO_CONSENT_TEXT}"`,
      ].join("\n");
      const payload = {
        request_id: requestRef.current.id,
        website: booking.website,
        name: booking.name.trim(),
        ...(offer ? { invite: offer.invite, promo_code: offer.promo_code } : sendPhone ? { phone: contactPhone.trim() } : {}),
        ...(emailEntry ? { email_entry: true } : {}),
        ...(promo.applied ? { promo_code: promo.applied.code } : {}),
        ...(selected.length ? { agreed_extras: selected } : {}),
        email: booking.email.trim(),
        service: SERVICE_LABEL_CALC[service],
        date: booking.date,
        arrival_preference: booking.arrival,
        message: `${summary}\n\n${consentRecord}`,
        consent_record: consentRecord,
        bedrooms: String(bedrooms),
        bathrooms: String(fullBaths),
        full_baths: String(fullBaths),
        half_baths: String(halfBaths),
        zip: zip || "",
        address: fullAddress,
        city: booking.city.trim(),
        state: booking.state.trim(),
        apt: booking.apt.trim(),
        reviewed_price_cents: mainPrice === null ? undefined : Math.round(mainPrice * 100),
        price: String(mainPrice ?? ""),
        // Server recomputes the exact breakdown from these — the browser
        // price is never trusted for the signed booking token.
        frequency: isRecurring ? "every2weeks" : "onetime",
        service_key: service,
        ...(!isLargeHome && visitPriority ? { visit_priority: visitPriority } : {}),
        addons: { insideOven, insideFridge, insideCabinets, interiorWindows, pets },
        recurring: isRecurring && breakdown ? String(breakdown.recurring_total) : "",
        test_token: testMode ? testToken : undefined,
        test_price_window: globalCut,
        source: "quote",
        attribution: publicQuote ? campaignAttribution() : undefined,
        terms_consent: booking.termsConsent,
        terms_version: RECLEAN_TERMS_VERSION,
        photo_consent: booking.photoConsent,
        sms_consent: offer ? undefined : showSmsChoice && smsConsent,
        sms_version: showSmsChoice ? smsDisclosure.version : undefined,
      };
      setSubmitError("");
      const { response: res, data } = await requestJson<{ ok?: boolean; customerEmailSent?: boolean; duplicate?: boolean; arrival_preference?: ArrivalChoice; created?: boolean; test_traffic?: boolean; booking_id?: string; needs_custom_quote?: boolean; errors?: Record<string, string>; bt?: string; server_first?: string; server_recurring?: string }>("/api/send-contact-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        if (data?.errors) {
          const fieldErrs: Record<string, string> = {};
          const other: string[] = [];
          for (const [k, v] of Object.entries(data.errors)) {
            const key = k === "terms_consent" ? "termsConsent" : k === "photo_consent" ? "photoConsent" : k;
            if (key in refs) fieldErrs[key] = v;
            else other.push(v);
          }
          if (promo.applied && data.errors.promo_code && res.status < 500) promo.invalidate(data.errors.promo_code);
          if (card?.active && Object.keys(fieldErrs).some(field => field !== "photoConsent" && field !== "termsConsent")) editDetails();
          if (publicQuote) trackFunnel("gh_form_error", { form_type: isLargeHome ? "custom_quote" : "quote", error_stage: "validation" });
          setBookingErrors((p) => ({ ...p, ...fieldErrs }));
          // The promo control already shows the server error. Avoid a second alert after the button.
          const promoOnly = promo.applied && data.errors.promo_code && res.status < 500 && Object.keys(data.errors).length === 1;
          setSubmitError(promoOnly ? "" : [...Object.values(fieldErrs), ...other].join(" ") || "Please review your details and try again.");
          if (promoOnly) requestAnimationFrame(() => document.getElementById("visit-promo")?.focus());
          const first = Object.keys(fieldErrs)[0] as keyof typeof refs | undefined;
          if (first) rejectedInput.current = refs[first].current;
          return;
        }
        throw new Error("Booking request failed");
      }
      if (!data?.ok) throw new Error("Booking request failed");
      // Booking accepted: the next booking in this tab gets a fresh request_id.
      if (!offer) {
        try {
          sessionStorage.removeItem("gh_request_id");
          sessionStorage.removeItem("gh_request_sig");
          if (draftKey) sessionStorage.removeItem(draftKey);
        } catch { /* Storage may be disabled. */ }
      }
      requestRef.current = null;
      if (publicQuote && data.created === true && !data.duplicate && !data.test_traffic) {
        trackFunnel("gh_lead_submit", { form_type: data.needs_custom_quote || isLargeHome ? "custom_quote" : "quote", service_type: service, frequency: isRecurring ? "every2weeks" : "onetime" }, payload.request_id);
      }
      // Recap shown on /thank-you: price, date, arrival window, current
      // status and response time. Never a "confirmed" promise — the date is
      // a request until Gatehouse confirms availability by email.
      // N23: the server returns its verified totals — when they differ
      // from what this tab showed, the recap, the plan and the card step
      // use the server values, and /thank-you says the price changed.
      const serverFirst = typeof data.server_first === "string" ? parseFloat(data.server_first) : NaN;
      const serverRecurring = typeof data.server_recurring === "string" ? parseFloat(data.server_recurring) : NaN;
      const effFirst = Number.isFinite(serverFirst) ? serverFirst : mainPrice;
      const effRecurring = Number.isFinite(serverRecurring)
        ? serverRecurring
        : isRecurring && breakdown ? breakdown.recurring_total : null;
      const serverPriceChanged = Number.isFinite(serverFirst) && mainPrice !== null && serverFirst !== mainPrice;
      if ((offer || promo.applied) && !data.duplicate && (data.needs_custom_quote || !data.bt ||
          !Number.isFinite(serverFirst) || serverPriceChanged ||
          (isRecurring && serverRecurring !== breakdown?.recurring_total))) {
        setSubmitError(offer ? "We couldn’t verify the quoted total for the card step. Reply to your quote email so we can check your request."
          : "We couldn’t verify your promo price. Check your request email or contact Gatehouse before saving a card.");
        return;
      }
      const recapPrice =
        service === "standard" && breakdown
          ? isRecurring
            ? effFirst === effRecurring
              ? `${fmt$(effRecurring ?? breakdown.recurring_total)} per visit, every other week`
              : `First visit ${fmt$(effFirst ?? breakdown.first_total)}, then ${fmt$(effRecurring ?? breakdown.recurring_total)} per visit, every other week`
            : `One-time: ${fmt$(effFirst ?? breakdown.first_total)}`
          : effFirst !== null
            ? `${fmt$(effFirst)} one-time`
            : "";
      const submission: QuoteReceipt["submission"] = {
        submitted: true,
        ...(!publicQuote || data.test_traffic ? { excludeMeasurement: true } : {}),
        kind: data.duplicate ? "duplicate" : data.needs_custom_quote ? "custom" : "booking",
        customerEmailSent: data.customerEmailSent,
        bt: data.duplicate || data.needs_custom_quote ? undefined : data.bt,
        recap: {
          price: recapPrice,
          ...(offer?.promo_amount_cents && !data.duplicate ? { originalCents: offer.amount_cents } : {}),
          ...(promo.applied && !data.duplicate ? { originalCents } : {}),
          email: booking.email.trim(),
          date: booking.date,
          ...(data.arrival_preference ? { window: arrivalLabel(data.arrival_preference) } : {}),
          status: "Request received — not confirmed yet",
          response: PENDING_VISIT_EMAIL,
        },
        // Structured plan for the merged finish step on /thank-you:
        // amounts come from the same breakdown the server re-derives, so
        // the summary, the consent and the future charge cannot diverge.
        // N23: effFirst/effRecurring are the server totals when the
        // server returned them — the card step never prices from a
        // stale browser tab.
        plan: {
          service: SERVICE_LABEL_CALC[service],
          frequency: isRecurring ? "every2weeks" : "onetime",
          first: effFirst,
          recurring: effRecurring,
        },
        serverPriceChanged,
      };
      // Back from the card step returns to the accepted request, whose
      // pinned price and details must never be resubmitted as a new visit.
      const quoteReceipt: QuoteReceipt = {
        details: {
          extras: extrasSummary, home: homeSummary, address: fullAddress, contact: [booking.name, booking.email, sendPhone && contactPhone.trim()].filter(Boolean).join(" · "),
          date: fmtDate(booking.date), service: serviceAndFrequency, price: recapPrice || "Custom quote requested",
        },
        submission,
      };
      navigate(offer ? location.pathname : location.pathname + location.search, { replace: true, state: { quoteReceipt } });
      navigate("/thank-you", { state: { ...submission, justSubmitted: true, ...((promo.applied || (card?.active && offer?.promo_amount_cents)) && !data.duplicate ? { autostartCard: true } : {}) } });
    } catch (err) {
      console.error("Quote booking error");
      if (publicQuote) trackFunnel("gh_form_error", { form_type: isLargeHome ? "custom_quote" : "quote", error_stage: "delivery" });
      setSubmitError("We couldn’t confirm whether your request was received. Try again with the same details — this won’t create a second request. For help, email hello@gatehousehomecleaning.com.");
    } finally {
      submitLock.current = false;
      setIsSubmitting(false);
    }
  };

  const selectClass =
    "w-full px-4 py-3 rounded-lg border border-border bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring";
  const addonNote = isRecurring ? "(every visit)" : "(this visit)";
  // Human-readable add-on summary for the price block, e.g. "Inside oven +$35 (every visit)".
  const priceBlockAddons = offer ? [] : promo.applied && !isRecurring ? (extrasSummary ? [`Included in your total: ${extrasSummary}`] : []) : [
    insideOven && !includedAddons.includes("insideOven") ? `Inside oven +${fmt$(dispPrice(ADDONS.insideOven.price))} ${addonNote}` : "",
    insideFridge && !includedAddons.includes("insideFridge") ? `Inside fridge +${fmt$(dispPrice(ADDONS.insideFridge.price))} ${addonNote}` : "",
    insideCabinets && !includedAddons.includes("insideCabinets") ? `Inside cabinets +${fmt$(dispPrice(ADDONS.insideCabinets.price))} ${addonNote}` : "",
    interiorWindows > 0 ? `${interiorWindows} interior windows +${fmt$(dispPrice(interiorWindows * ADDONS.interiorWindow.price))} ${addonNote}` : "",
    ...areaNames,
    pets ? `Pets +${fmt$(dispPrice(ADDONS.pets.price))} ${addonNote}` : "",
  ].filter(Boolean);
  // Only structured choices. Keep contact information, dates, free text and codes out of the URL.
  const requestScope = [
    "Hi Nick, could you send me a custom quote and a code for this deep cleaning?",
    homeSummary, extrasSummary, emailEntry ? "I’d like to arrange entry by email." : "",
  ].filter(Boolean).join("\n");
  const requestCode = requirePromo && !promo.applied && (
    <div className="mt-2 rounded-xl bg-sage/15 px-4 pb-3 text-left text-base">
      <a className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
        href={"mailto:hello@gatehousehomecleaning.com?subject=Custom%20cleaning%20quote&body=" + encodeURIComponent(requestScope)}>
        No code? Email Nick for a custom quote
      </a>
      <p className="text-sm leading-relaxed">Send the draft or email <span className="break-all">hello@gatehousehomecleaning.com</span> with your selections. Return to this tab to apply your code. This won’t book a visit.</p>
    </div>
  );
  // Shown next to a total only when the test cap lowered it.
  const capNote = capApplied ? (
    <p className="mt-2 text-sm font-medium text-amber-900">
      Test price cap applied. Selected extras are included in the total shown.
    </p>
  ) : null;

  return (
    <div className={offer ? "readable-flow" : "page-shell readable-flow"}>
      {!offer && <SEO
        title="See Your Cleaning Price | Gatehouse"
        description="See your cleaning price online before sharing your contact details, then request a visit."
        url="https://gatehousehomecleaning.com/quote"
      />}
      <section className={`container pb-8 pt-3 sm:pt-6 ${step === 2 ? "max-w-6xl" : "max-w-4xl"}`}>
        <div className="mb-3 sm:mb-4">
          {card?.active ? <div className="mx-auto max-w-xl break-words">
            <p className="font-medium">{fmtDate(booking.date)} · {fullAddress}</p>
            <p>Arrival preference: {arrivalLabel(booking.arrival)}</p>
            <p>{booking.name} · {booking.email}</p>
            <Button variant="link" type="button" disabled={isSubmitting} className="min-h-11 px-0" onClick={editDetails}>Edit visit details</Button>
          </div> : offer ? <>
            <h2 className="font-heading text-2xl font-bold text-sage-foreground">Request your visit</h2>
            <p className="mt-1 text-base">We’ll confirm the date and arrival window by email. On the day of your visit, confirm access on your private visit page or reply by email before your cleaners leave.</p>
          </> : <>
          <div className="flex items-center gap-3 text-sm font-semibold text-muted-foreground">
            <span aria-current="step">Step {step} of 2</span>
            <div className="flex w-20 gap-1" role="progressbar" aria-valuemin={1} aria-valuemax={2}
              aria-valuenow={step} aria-label="Booking progress">
              {[1, 2].map(n => <span key={n} aria-hidden="true"
                className={`h-1.5 flex-1 rounded-full ${n <= step ? "bg-primary" : "bg-border"}`} />)}
            </div>
            {step === 2 && <Button variant="link" type="button" className="ml-auto min-h-11 px-0" disabled={isSubmitting} onClick={backToPrice}>Back to price</Button>}
          </div>
          <h1 id={`quote-step-${step}-heading`} tabIndex={-1} className="mt-1 font-heading text-3xl font-bold text-sage-foreground sm:text-4xl scroll-mt-24 outline-none">
            {step === 1 ? "See your cleaning price" : "Your visit"}
          </h1>
          <p className="mt-1 text-base text-muted-foreground">
            {step === 1 ? "No email or card needed to get started." : isLargeHome ? "Request a custom quote by email. No card needed." : "Request a date. Your visit is pending until we confirm availability by email."}
          </p>
          </>}
        </div>
        <div className="rounded-2xl border border-border bg-card p-3 sm:p-5 md:p-6 lg:p-7">
            {testMode && (
              <p className="mb-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900">
                Test booking: prices on this page are reduced for a payment test.
              </p>
            )}
            {testToken && testTokenChecked && !testTokenOk && !globalCut && (
              <p className="mb-6 rounded-lg border border-border bg-muted px-4 py-3 text-sm text-foreground">
                This test link is invalid or expired — regular prices apply.
              </p>
            )}

            {step === 1 && (<>
            {repeatVisit && (
              <p className="mb-4 rounded-lg border border-border bg-sage/10 p-3 text-sm" role="status">
                {repeatVisit.bedrooms && repeatVisit.service
                  ? "We filled in your previous room counts and cleaning type. Check them and select any extras again."
                  : "Check the room counts and cleaning type. Select any extras again."}
                {" "}Enter your ZIP code to see current pricing.
              </p>
            )}

            <div className="grid grid-cols-2 items-end gap-x-3 gap-y-2 sm:grid-cols-4 sm:gap-x-4">
              <div className="min-w-0">
                <label htmlFor="q-zip" className="block text-sm font-medium mb-1.5">ZIP code<span className="sr-only"> (service area check)</span></label>
                <input
                  id="q-zip"
                  autoComplete="postal-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={5}
                  value={zip}
                  onChange={(e) => {
                    const next = e.target.value.replace(/\D/g, "");
                    if (next !== zip) setBooking(prev => ({ ...prev, city: "" }));
                    setZip(next);
                    setStep1ZipError("");
                  }}
                  placeholder="e.g. 30024"
                  aria-invalid={zipOutOfArea || !!step1ZipError}
                  aria-describedby="zip-msg"
                  className={`w-full px-2 py-2 sm:px-4 sm:py-3 rounded-lg border bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring ${
                    zipOutOfArea ? "border-destructive" : "border-border"
                  }`}
                />
              </div>

              <div className="min-w-0">
                <label htmlFor="q-bed" className="block text-sm font-medium mb-1.5">Bedrooms</label>
                <select id="q-bed" value={bedrooms} onChange={(e) => setBedrooms(Number(e.target.value))} className={`${selectClass} max-sm:px-2 max-sm:py-2`}>
                  {BEDROOM_CHOICES.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </div>

              <p id="zip-msg" className="col-span-full text-sm empty:hidden sm:order-last" role={zipOutOfArea || step1ZipError ? "alert" : undefined}>
                {step1ZipError && <span className="text-destructive">{step1ZipError}</span>}
                {!step1ZipError && zipPartial && <span className="text-muted-foreground">Enter a 5-digit ZIP code, e.g. 30518.</span>}
                {zipInArea && <span className="text-foreground">We clean homes in {zip}.</span>}
                {zipOutOfArea && (
                  <span className="text-destructive">
                    We don't serve this ZIP yet. We serve Sugar Hill, Suwanee, Buford, Duluth, Johns Creek, Alpharetta and Roswell. <a href="mailto:hello@gatehousehomecleaning.com" className="underline">Email us</a> and we’ll let you know when we expand to your area.
                  </span>
                )}
              </p>

              <div className="min-w-0">
                <label htmlFor="q-fullba" className="block text-sm font-medium mb-1.5">Full bathrooms</label>
                <select id="q-fullba" value={fullBaths} aria-describedby="bath-help" onChange={(e) => setFullBaths(Number(e.target.value))} className={`${selectClass} max-sm:px-2 max-sm:py-2`}>
                  {FULL_BATH_CHOICES.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </div>

              <div className="min-w-0">
                <label htmlFor="q-halfba" className="block text-sm font-medium mb-1.5">Half bathrooms</label>
                <select id="q-halfba" value={halfBaths} aria-describedby="bath-help" onChange={(e) => setHalfBaths(Number(e.target.value))} className={`${selectClass} max-sm:px-2 max-sm:py-2`}>
                  {HALF_BATH_CHOICES.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
            </div>
            <p id="bath-help" className="mt-1 text-base leading-snug text-muted-foreground sm:mt-2">
              <span>2½ baths? Pick 2 full and 1 half.</span>{" "}
              <span>Half bathrooms don&apos;t change your price.</span>
            </p>
            <details className="mt-3 rounded-lg border border-border px-3 sm:px-4">
              <summary className="min-h-11 cursor-pointer py-2.5 text-base font-semibold">
                <span>{SERVICE_LABEL_CALC[service]}</span> <span className="ml-2 text-sm font-medium text-primary underline">Change cleaning type</span>
              </summary>
              <div className="grid gap-4 pb-3">
              <div className="md:col-span-2">
                <p id="service-label" className="block text-sm font-medium mb-2">Type of cleaning</p>
                <div role="radiogroup" aria-labelledby="service-label" className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
                  {SERVICE_OPTIONS.map((t) => {
                    const Icon = t.key === "standard" ? Home : t.key === "deep" ? Search : Package;
                    return (
                    <button
                      key={t.key}
                      type="button"
                      role="radio"
                      aria-checked={service === t.key}
                      onClick={() => pickService(t.key)}
                      className={`px-4 py-3 rounded-lg border-2 min-h-[44px] font-semibold transition-all text-left ${
                        service === t.key
                          ? "border-primary bg-peach/40 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:border-primary/40"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <Icon className={`w-4 h-4 shrink-0 ${service === t.key ? "text-primary" : "text-muted-foreground"}`} />
                        <span className="whitespace-nowrap">{t.label}</span>
                      </div>
                      <p className="text-sm font-normal text-muted-foreground mt-1">{t.tagline}</p>
                    </button>
                    );
                  })}
                </div>
              </div>

              <Link to="/whats-included" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center text-primary underline">See the full room-by-room list</Link>
              </div>
            </details>
            {service === "standard" && (
              <fieldset className="mt-3 min-w-0">
                <legend className="mb-1.5 text-base font-semibold sm:mb-2">How often</legend>
                <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] gap-2 sm:grid-cols-2 sm:gap-3">
                  {FREQUENCY_OPTIONS.map(({ key, label }) => (
                    <label
                      key={key}
                      className={`flex cursor-pointer items-center gap-2 rounded-lg border-2 px-2 py-2 min-h-[48px] text-base font-semibold focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 sm:px-4 sm:py-3 ${
                        frequency === key
                          ? "border-primary bg-peach/40 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:border-primary/40"
                      }`}
                    >
                      <input
                        type="radio"
                        name="cleaning-frequency"
                        value={key}
                        checked={frequency === key}
                        onChange={() => pickFrequency(key)}
                        className="h-5 w-5 shrink-0 accent-primary"
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {removedExtras && service === "standard" && (isRecurring || !extrasSummary) && (
              <div className="mt-2 rounded-lg bg-sage/15 p-3 text-sm" role="status">
                {isRecurring ? <>Your one-time add-ons were removed. Choose any add-ons you want on every visit. Previous selection: {removedExtras.label}.</>
                  : !extrasSummary && <>
                    <p>Previous one-time extras: {removedExtras.label}.</p>
                    <button type="button" className="min-h-11 font-semibold underline" onClick={() => {
                      const saved = removedExtras.selection;
                      setInsideOven(saved.insideOven);
                      setInsideFridge(saved.insideFridge);
                      setInsideCabinets(saved.insideCabinets);
                      setInteriorWindows(saved.interiorWindows);
                      setPets(saved.pets);
                      setRemovedExtras(null);
                    }}>Restore one-time extras</button>
                  </>}
              </div>
            )}
            {/* Add-ons — collapsed by default so the price form stays short. */}
            <div className="mt-2">
              <button
                type="button"
                aria-expanded={extrasOpen}
                onClick={() => setExtrasOpen((v) => !v)}
                className="min-h-11 w-full py-2 text-left text-sm font-semibold text-primary"
              >
                <span aria-hidden="true" className="mr-2">{extrasOpen ? "−" : "+"}</span>
                Add extras (optional){canChooseAreas && !extrasSummary && <span className="font-normal"> · Rooms, windows &amp; pets</span>}<span className={extrasSummary ? "font-normal text-foreground" : "sr-only"}> — {extrasSummary || "None selected"}</span>
              </button>
              {extrasOpen && (<div className="flex flex-col gap-3 mt-1">
                {!includedAddons.includes("insideOven") && (
                  <label htmlFor="q-addon-oven" className="flex min-h-[44px] items-center gap-2 py-1 text-sm">
                    <input id="q-addon-oven" type="checkbox" className="h-5 w-5" checked={insideOven} onChange={(e) => setInsideOven(e.target.checked)} />
                    {ADDONS.insideOven.label} (+{fmt$(dispPrice(ADDONS.insideOven.price))}) <span className="text-muted-foreground">{addonNote}</span>
                  </label>
                )}
                {!includedAddons.includes("insideFridge") && (
                  <label htmlFor="q-addon-fridge" className="flex min-h-[44px] items-center gap-2 py-1 text-sm">
                    <input id="q-addon-fridge" type="checkbox" className="h-5 w-5" checked={insideFridge} onChange={(e) => setInsideFridge(e.target.checked)} />
                    {ADDONS.insideFridge.label} (+{fmt$(dispPrice(ADDONS.insideFridge.price))}) <span className="text-muted-foreground">{addonNote}</span>
                  </label>
                )}
                {!includedAddons.includes("insideCabinets") && (
                  <label htmlFor="q-addon-cabinets" className="flex min-h-[44px] items-center gap-2 py-1 text-sm">
                    <input id="q-addon-cabinets" type="checkbox" className="h-5 w-5" checked={insideCabinets} onChange={(e) => setInsideCabinets(e.target.checked)} />
                    {ADDONS.insideCabinets.label} (+{fmt$(dispPrice(ADDONS.insideCabinets.price))}) <span className="text-muted-foreground">{addonNote}</span>
                  </label>
                )}
                <label htmlFor="q-addon-pets" className="flex min-h-[44px] items-center gap-2 py-1 text-sm">
                  <input id="q-addon-pets" type="checkbox" className="h-5 w-5" checked={pets} onChange={(e) => setPets(e.target.checked)} />
                  {ADDONS.pets.label} (+{fmt$(dispPrice(ADDONS.pets.price))}) <span className="text-muted-foreground">{addonNote} — extra pet-hair cleanup</span>
                </label>
                <div className="flex items-center gap-3 text-sm">
                  <label htmlFor="q-windows">
                    {allWindows ? "Window count not needed with all reachable windows selected." : <>
                      {ADDONS.interiorWindow.label} (+{fmt$(dispPrice(ADDONS.interiorWindow.price))} each){" "}
                      <span className="text-muted-foreground">{addonNote}</span>
                    </>}
                  </label>
                  <input
                    id="q-windows"
                    disabled={allWindows}
                    type="number"
                    min={0}
                    max={MAX_INTERIOR_WINDOWS}
                    value={allWindows ? "" : interiorWindows}
                    onChange={(e) =>
                      setInteriorWindows(Math.min(MAX_INTERIOR_WINDOWS, Math.max(0, Math.trunc(Number(e.target.value)) || 0)))
                    }
                    className="w-20 px-3 py-2 rounded-lg border border-border bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
                {canChooseAreas && <AgreedExtras selected={selected} onChange={changeExtra} />}
              </div>)}
            </div>

            {/* Result */}
            {!zipOutOfArea && <div ref={pricePanel} tabIndex={-1} className="mt-1 rounded-xl bg-background p-3 text-center sm:p-5" role="region" aria-label="Your price" aria-live="polite">
              <div className={zipInArea ? "grid items-center gap-2 sm:grid-cols-2 sm:gap-x-6 sm:text-left" : ""}>
                <div>
                  <div ref={priceAmount} className={showPrice && !isRecurring ? "max-sm:grid max-sm:grid-cols-2 max-sm:items-center" : ""}>
                    {!zipInArea ? (
                      <p className="text-base text-foreground">Enter your ZIP code to see your price.</p>
                    ) : tier === null ? (
                      <>
                        <p className="font-heading text-2xl font-bold text-primary">Request a custom quote</p>
                        <p className="text-sm text-muted-foreground mt-2">Homes with 6+ bedrooms or 6+ full bathrooms get a custom quote.</p>
                      </>
                    ) : (
                      <>
                        <p className="col-span-2 mb-1 text-sm text-foreground sm:mb-2">{serviceAndFrequency} · {requirePromo && !promo.applied ? "Before promo code" : "Per visit"}</p>
                        {service !== "standard" ? (
                          // Deep and move-in/out: one total, oven/fridge/cabinets included.
                          <>
                            <p className="font-heading text-3xl sm:text-4xl font-bold text-primary">
                              {fmt$(mainPrice ?? 0)}
                            </p>
                          </>
                        ) : breakdown ? (
                          <div className="flex flex-col items-center gap-1 sm:items-start">
                            {isRecurring ? (
                              <>
                                <p className="font-heading text-2xl font-bold leading-tight text-primary sm:text-[2rem]">
                                  First visit: {fmt$(mainPrice ?? breakdown.first_total)}
                                </p>
                                <p className="text-lg font-semibold text-foreground sm:mt-2 sm:text-xl">
                                  Then {fmt$(breakdown.recurring_total)} per visit
                                </p>
                              </>
                            ) : (
                              <p className="font-heading text-3xl sm:text-4xl font-bold text-primary">
                                {fmt$(mainPrice ?? breakdown.first_total)}
                              </p>
                            )}
                          </div>
                        ) : null}
                      </>
                    )}
                    {showPrice && promo.applied && <p className="text-sm font-semibold">Promo applied to this visit</p>}
                    {showPrice && <p className="mt-1 text-base font-semibold text-sage-foreground">Due today: $0</p>}
                  </div>
                  {/* The cap notice belongs next to a shown capped price
                      only (audit 17.11): before a ZIP is entered — or for
                      an out-of-area ZIP — no price is shown, so the notice
                      must not appear either. */}
                  {showPrice && priceBlockAddons.length > 0 && (
                    <ul aria-label="Selected add-ons" className="mt-2 space-y-1 text-sm text-muted-foreground">
                      {priceBlockAddons.map((item) => <li key={item}>{item}</li>)}
                    </ul>
                  )}

                  {showPrice && capNote}
              {alternative && (
                <div className="mt-3 rounded-xl bg-sage/20 px-3 pt-3 text-left text-sage-foreground">
                  <p className="font-semibold">You could save {fmt$(alternative.saving)}</p>
                  <p className="mt-1 text-sm">
                    {alternative.service === "deep" ? "Deep cleaning" : "Standard with all three extras"} costs {fmt$(alternative.price)} for this visit, including the inside of the oven, fridge and cabinets.
                  </p>
                  <button type="button" onClick={switchPackage} className="min-h-11 text-left font-semibold underline underline-offset-4">
                    {alternative.service === "deep" ? "Switch to Deep Clean" : "Switch to Standard + extras"}
                  </button>
                </div>
              )}

                </div>
                {zipInArea && <div>
                  <Button
                    type="button"
                    variant="hero"
                    size="xl"
                    onClick={goToStep2}
                    className="w-full whitespace-normal px-3"
                  >
                    {isLargeHome ? "Continue to custom quote" : "Choose a date"}
                  </Button>
                  <p className="mt-2 text-center text-sm text-muted-foreground">Earliest date you can request: {typeof window === "undefined" ? "tomorrow" : fmtDate(minDate)}</p>
                </div>}
              </div>
              {showPrice && <p className="mt-3 border-t border-border pt-2 text-sm text-muted-foreground">{requirePromo && !promo.applied ? "Apply your code on the next step to see your total for all agreed work." : <>Your price is locked in when you send your request. Next, enter your address and contact details.{publicQuote && !promo.applied && " You can apply a promo code before saving your card."}</>}</p>}
            </div>}
            {requestCode}
            {isRecurring && <p className="mt-2 text-sm text-muted-foreground">Regular upkeep, arranged with you every other week. We confirm each visit’s date, arrival window and cleaner.</p>}
            {includedAddons.length > 0 && (
              <p className="mt-2 text-sm">Included in your price: inside the oven, fridge, and cabinets.</p>
            )}

            </>)}

             {/* BOOKING REQUEST STEP */}
             <form
              id="booking-request"
              onChangeCapture={e => {
                if (publicQuote && !formStarted.current && (e.target as HTMLInputElement).name !== "website") {
                  formStarted.current = trackFunnel("gh_booking_start", { form_type: isLargeHome ? "custom_quote" : "quote" });
                }
              }}
              onSubmit={handleBookingSubmit}
              noValidate
              className="scroll-mt-24"
            >
              {step === 2 && !waitingForCode && (<fieldset disabled={isSubmitting} className="min-w-0">
              <div className="grid min-w-0 grid-cols-1 items-start gap-y-4 lg:grid-cols-[minmax(0,1fr)_minmax(19rem,0.58fr)] lg:gap-x-10">
              <div className="min-w-0">
              {!card?.active && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-x-5 sm:gap-y-3">
                <div className="text-sm text-muted-foreground sm:col-start-2 sm:row-start-1 sm:self-center">
                  {!isLargeHome && <p className="font-medium text-foreground">After your request, save or choose a card. <strong className="text-sage-foreground">$0 charged today</strong></p>}
                  <p className="mt-1">* Required</p>
                </div>
                <div className="min-w-0 sm:col-start-1 sm:row-start-1">
                  <label htmlFor="b-date" className="block text-sm font-medium mb-1.5">Preferred date *</label>
                  <input
                    id="b-date" name="date" type="date" lang="en-US" min={minDate} ref={refs.date}
                    required maxLength={10} pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}"
                    value={booking.date} onChange={handleBookingChange} onBlur={handleBookingBlur}
                    aria-invalid={!!bookingErrors.date} aria-describedby={bookingErrors.date ? "b-date-error" : undefined}
                    className="block w-full min-w-0 max-w-full box-border px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  {bookingErrors.date && <p id="b-date-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.date}</p>}
                  {dateAvailable && !bookingErrors.date && (
                    <p className="mt-1.5 text-sm text-muted-foreground">Selected date: {fmtDate(booking.date)}</p>
                  )}
                </div>
                <fieldset className="min-w-0 sm:col-span-2">
                  <legend className="text-sm font-medium">Preferred arrival (Atlanta time)</legend>
                  <p className="my-1.5 text-sm text-muted-foreground">This is a preference only. We’ll check availability and confirm by email.</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {arrivalChoices.map(choice => (
                      <label key={choice} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm has-[:checked]:border-primary">
                        <input type="radio" name="arrival" value={choice} checked={booking.arrival === choice}
                          onChange={() => setBooking(previous => ({ ...previous, arrival: choice }))} />
                        {arrivalLabels[choice]}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <h2 className="mt-1 border-t border-border pt-2 font-heading text-xl font-bold sm:col-span-2">Contact details</h2>
                <div className="sm:col-span-2">
                  <label htmlFor="b-name" className="block text-sm font-medium mb-1.5">Your name *</label>
                  <input
                    id="b-name" name="name" type="text" ref={refs.name} required autoComplete="name"
                    value={booking.name} onChange={handleBookingChange} onBlur={handleBookingBlur}
                    aria-required="true"
                    aria-invalid={!!bookingErrors.name}
                    aria-describedby={bookingErrors.name ? "b-name-error" : undefined}
                    placeholder="Your name"
                    className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  {bookingErrors.name && <p id="b-name-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.name}</p>}
                </div>
                <div className={offer ? "sm:col-span-2" : undefined}>
                  <label htmlFor="b-email" className="block text-sm font-medium mb-1.5">Email *</label>
                  <input
                    id="b-email" name="email" type="email" ref={refs.email} required autoComplete="email"
                    value={booking.email} onChange={handleBookingChange} onBlur={handleBookingBlur}
                    aria-required="true"
                    aria-invalid={!!bookingErrors.email}
                    aria-describedby={bookingErrors.email ? "b-email-error" : offer ? "b-email-hint" : undefined}
                    placeholder="you@example.com"
                    className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  {offer && <p className="mt-1.5 text-sm text-muted-foreground" id="b-email-hint">Use the email address that received your private quote.</p>}
                  {bookingErrors.email && <p id="b-email-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.email}</p>}
                </div>
                {canChooseAreas && <div>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 font-medium" htmlFor="b-email-entry">
                    <input id="b-email-entry" type="checkbox" className="size-5 shrink-0 accent-primary"
                      checked={emailEntry} onChange={e => {
                        setEntryByEmail(e.target.checked);
                        setBooking(b => ({...b, phone: ""}));
                        setBookingErrors(prev => ({...prev, phone: ""}));
                      }} />
                    Confirm entry by email instead of a call
                  </label>
                  <p className="pl-8 text-sm text-muted-foreground">{emailEntry ? "On the day of your visit, confirm access on your visit page or by email." : "Already arranged an email-only visit? Choose this and apply your promo code below. No phone number is needed."}</p>
                </div>}
                {!offer && !emailEntry && <div>
                  {isLargeHome && !booking.phone && !bookingErrors.phone && !showOptionalPhone ?
                    <button type="button" className="min-h-11 text-sm font-medium text-primary underline"
                      onClick={() => { setShowOptionalPhone(true); requestAnimationFrame(() => refs.phone.current?.focus()); }}>
                      Add a phone number (optional)
                    </button> : <>
                  <label htmlFor="b-phone" className="block text-sm font-medium mb-1.5">{isLargeHome ? "Phone (optional)" : "Phone *"}</label>
                  <input
                    id="b-phone" name="phone" type="tel" ref={refs.phone} required={!isLargeHome} autoComplete="tel"
                    value={booking.phone} onChange={handleBookingChange} onBlur={handleBookingBlur}
                    aria-required={!isLargeHome}
                    aria-invalid={!!bookingErrors.phone}
                    aria-describedby={bookingErrors.phone ? "b-phone-error" : "b-phone-hint"}
                    placeholder="(404) 555-1234"
                    className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  {bookingErrors.phone && <p id="b-phone-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.phone}</p>}
                  <p id="b-phone-hint" className="mt-1.5 text-sm text-muted-foreground">{isLargeHome ? "We’ll email your custom quote. This form doesn’t sign you up for texts." : "Your cleaner will call to confirm access. Texts are optional."}</p>
                  </>}
                </div>}
                <h2 className="mt-1 border-t border-border pt-2 font-heading text-xl font-bold sm:col-span-2">Your home address</h2>
                <div className="sm:col-span-2">
                  <label htmlFor="b-address" className="block text-sm font-medium mb-1.5">Street address *</label>
                  <input
                    id="b-address" name="address" type="text" ref={refs.address} required autoComplete="address-line1" maxLength={200}
                    value={booking.address} onChange={handleBookingChange} onBlur={handleBookingBlur}
                    aria-invalid={!!bookingErrors.address} aria-describedby={bookingErrors.address ? "b-address-error" : undefined}
                    placeholder="Street and number"
                    className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  {bookingErrors.address && <p id="b-address-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.address}</p>}
                </div>
                <div className="sm:col-span-2 grid grid-cols-[minmax(0,1fr)_5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_6rem_minmax(0,1fr)] sm:gap-5">
                  <div>
                    <label htmlFor="b-city" className="block text-sm font-medium mb-1.5">City *</label>
                    <input
                      id="b-city" name="city" type="text" ref={refs.city} required autoComplete="address-level2"
                      value={booking.city} onChange={handleBookingChange} onBlur={handleBookingBlur}
                      aria-required="true" aria-invalid={!!bookingErrors.city} aria-describedby={bookingErrors.city ? "b-city-error" : undefined}
                      placeholder="Sugar Hill"
                      className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    {bookingErrors.city && <p id="b-city-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.city}</p>}
                  </div>
                  <div>
                    <label htmlFor="b-state" className="block text-sm font-medium mb-1.5">State *</label>
                    <input
                      id="b-state" name="state" type="text" ref={refs.state} required autoComplete="address-level1" maxLength={7}
                      value={booking.state} onChange={handleBookingChange} onBlur={handleBookingBlur}
                      aria-required="true" aria-invalid={!!bookingErrors.state} aria-describedby={bookingErrors.state ? "b-state-error" : undefined}
                      placeholder="GA"
                      className="w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    {bookingErrors.state && <p id="b-state-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.state}</p>}
                  </div>
                  <details className="col-span-2 sm:col-span-1 sm:self-end" open={!!booking.apt || undefined}>
                    <summary className="cursor-pointer py-2 text-sm font-medium text-primary min-h-[44px] underline">Apartment / unit (optional)</summary>
                    <input
                      id="b-apt" name="apt" type="text" autoComplete="address-line2" aria-label="Apartment / unit (optional)"
                      value={booking.apt} onChange={handleBookingChange}
                      placeholder="Apt 4"
                      className="mt-1 w-full px-4 py-3 rounded-lg border border-input bg-background min-h-[44px] focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                  </details>
                </div>
                {!isLargeHome && (
                  <div className="min-w-0 sm:col-span-2">
                    <label htmlFor="b-priority" className="mb-1.5 block text-base font-medium">Where should we double-check? (optional)</label>
                    <select id="b-priority" value={visitPriority ?? ""} onChange={e => setVisitPriority(readPriority(e.target.value))}
                      aria-describedby="priority-hint" className="w-full min-h-12 rounded-lg border border-input bg-background px-3 py-2 text-base focus-visible:ring-2 focus-visible:ring-ring">
                      <option value="">No special preference</option>
                      {visitPriorities.map(key => <option key={key} value={key}>{priorityNames[key]}</option>)}
                    </select>
                    <p id="priority-hint" className="mt-1.5 text-sm text-muted-foreground">Same checklist, same price.</p>
                  </div>
                )}
                <p className="text-sm text-muted-foreground sm:col-span-2">Add entry, parking and pet details on your private visit page after confirmation.</p>
              </div>}
              {!collectDetails && <>
              <h2 className="mt-4 border-t border-border pt-3 font-heading text-xl font-bold mb-2">Your private photo report</h2>
              <p className="mb-3 text-sm">You can exclude rooms from photos on your visit page before cleaning.</p>
              <div className="flex items-start gap-3">
                <input
                  id="b-photo" name="photoConsent" type="checkbox" required ref={refs.photoConsent}
                  checked={booking.photoConsent} onChange={handleBookingChange}
                  aria-required="true" aria-invalid={!!bookingErrors.photoConsent} aria-describedby={bookingErrors.photoConsent ? "b-photo-error" : undefined}
                  className="mt-1 h-5 w-5 rounded border-input text-primary focus:ring-2 focus:ring-ring"
                />
                <label htmlFor="b-photo" className="text-sm text-foreground leading-snug">
                  {PHOTO_CONSENT_MAIN} *

                </label>
              </div>
              <details className="mt-1"><summary className="min-h-11 cursor-pointer py-2 text-base font-semibold text-primary underline underline-offset-4">Photo privacy &amp; rooms to skip</summary><p className="mt-2 text-base leading-relaxed">{PHOTO_CONSENT_SUB}</p></details>
              {bookingErrors.photoConsent && <p id="b-photo-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.photoConsent}</p>}
              <div hidden aria-hidden="true"><label htmlFor="b-website">Leave this empty</label><input id="b-website" name="website" tabIndex={-1} autoComplete="off" value={booking.website} onChange={handleBookingChange} /></div>
              {isLargeHome ? <p className="mt-4 text-base">We’ll email your custom price. You can review it before saving a card or confirming a visit.</p> : !saveWithRequest && (
                <div className="mt-2 border-t border-border pt-3 text-base leading-snug">
                  <h2 className="mb-2 font-heading text-xl font-bold">When you pay</h2>
                  <p>After we send your photo report, you have 24 hours to approve your report or report an issue. If you do neither, your card may be charged at the <strong>next scheduled billing time</strong> after that window. If you report an issue in time, payment requires your approval.</p>
                </div>
              )}
              <p className="mt-2 text-base font-medium leading-snug text-sage-foreground">{CANCELLATION_POLICY_SUMMARY}</p>
              <div className="mt-3 flex items-start gap-3">
                <input
                  id="b-terms" name="termsConsent" type="checkbox" required ref={refs.termsConsent}
                  checked={booking.termsConsent} onChange={handleBookingChange}
                  aria-required="true" aria-invalid={!!bookingErrors.termsConsent} aria-describedby={bookingErrors.termsConsent ? "b-terms-error" : undefined}
                  className="mt-1 h-5 w-5 rounded border-input accent-primary focus:ring-2 focus:ring-ring"
                />
                <label htmlFor="b-terms" className="text-sm text-foreground leading-snug">
                  I agree to the{" "}
                  <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline text-primary">Terms</a>
                  , including binding arbitration (Section 16), and acknowledge the{" "}
                  <a href="/privacy" target="_blank" rel="noopener noreferrer" className="underline text-primary">Privacy Policy</a>. *
                </label>
              </div>
              {bookingErrors.termsConsent && <p id="b-terms-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.termsConsent}</p>}
              <p className="mt-1.5 text-sm text-muted-foreground">Binding arbitration means disputes are resolved outside court. You can opt out within 30 days — see Terms, Section 16.5.</p>
              {showSmsChoice && (
                <section aria-labelledby="sms-heading" className="mt-4 border-y border-border">
                  <h2 id="sms-heading">
                    <button type="button" className="flex w-full min-h-12 items-center justify-between gap-3 py-2 text-left text-base font-semibold"
                      aria-expanded={smsExpanded} aria-controls="booking-text-options" onClick={() => setSmsExpanded(v => !v)}>
                      <span>Text updates <span className="font-normal text-muted-foreground">(optional)</span></span>
                      <span className="shrink-0 text-primary">{smsConsent ? "On" : "Off"} <span aria-hidden="true">{smsExpanded ? "−" : "+"}</span></span>
                    </button>
                  </h2>
                  <div id="booking-text-options" hidden={!smsExpanded} className="pb-3">
                    {!import.meta.env.VITE_QUO_QUOTE_ACTIVE && <p className="mb-2 text-sm">We’ll email you about this request. Text updates aren’t available yet.</p>}
                    {emailEntry && <div className="mb-3">
                      <label htmlFor="b-mobile" className="mb-1.5 block text-sm font-medium">Mobile number for texts</label>
                      <input id="b-mobile" name="phone" type="tel" ref={refs.phone} autoComplete="tel"
                        required={smsConsent} value={textMobile} onChange={handleBookingChange}
                        onBlur={handleBookingBlur} placeholder="(404) 555-1234"
                        aria-invalid={!!bookingErrors.phone} aria-describedby={bookingErrors.phone ? "b-phone-error" : undefined}
                        className="min-h-11 w-full rounded-lg border border-input bg-background px-4 py-3" />
                      {bookingErrors.phone && <p id="b-phone-error" role="alert" className="mt-1 text-sm text-destructive">{bookingErrors.phone}</p>}
                    </div>}
                    <label htmlFor="b-sms" className="flex cursor-pointer items-start gap-3 text-base leading-snug">
                      <input
                        id="b-sms" type="checkbox" autoComplete="off" aria-describedby="b-sms-details"
                        className="mt-0.5 h-5 w-5 shrink-0 rounded border-input accent-primary focus:ring-2 focus:ring-ring"
                        checked={smsConsent} onChange={e => {
                          if (emailEntry && e.target.checked && !/^(1)?[0-9]{10}$/.test(textMobile.replace(/\D/g, ""))) {
                            setBookingErrors(prev => ({...prev, phone: "Enter a US mobile number first, then check the box."}));
                            refs.phone.current?.focus();
                            return;
                          }
                          requestRef.current = null;
                          setSmsConsent(e.target.checked);
                          setSubmitError("");
                        }}
                      />
                      <span>{smsDisclosure.label}</span>
                    </label>
                    <p id="b-sms-details" className="mt-1.5 text-sm leading-relaxed text-muted-foreground sm:pl-8">
                      {smsDisclosure.details}{" "}
                      <a href="/privacy" target="_blank" rel="noopener noreferrer" className="text-primary underline">{smsDisclosure.privacy}</a>
                      {" "}and{" "}
                      <a href="/terms" target="_blank" rel="noopener noreferrer" className="text-primary underline">{smsDisclosure.terms}</a>.
                    </p>
                  </div>
                </section>
              )}
              </>}
              </div>
              <aside aria-labelledby="request-heading" className="min-w-0 rounded-xl border border-border bg-background p-3 sm:p-5 lg:sticky lg:top-28 lg:col-start-2 lg:row-start-1 lg:row-span-2">
                <div className="mb-2">
                  <h2 id="request-heading" className="font-heading text-xl font-bold lg:text-2xl">Your request</h2>
                </div>
                <div className="grid gap-x-5 gap-y-2 sm:grid-cols-[1fr_auto] sm:items-start lg:grid-cols-1">
                  <div className="min-w-0">
                    <p className="text-base font-semibold">{serviceAndFrequency}</p>
                    {!offer && <p className="text-sm">{SERVICE_OPTIONS.find(option => option.key === service)?.tagline}</p>}
                    <p className="text-base leading-snug">{homeSummary} · ZIP {zip}</p>
                    {!isLargeHome && visitPriority && <p className="mt-1">Your priority: <strong>{priorityNames[visitPriority]}</strong></p>}
                    {priceBlockAddons.length > 0 && <ul aria-label="Selected add-ons" className="mt-2 space-y-1 text-base leading-snug">{priceBlockAddons.map((item) => <li key={item}>{item}</li>)}</ul>}
                    <p className="mt-1 text-base leading-snug">Requested date: <strong>{dateAvailable ? fmtDate(booking.date) : <button type="button" className="min-h-11 text-left underline" onClick={() => refs.date.current?.focus()}>Choose an available date above</button>}</strong></p>
                    <p className="mt-1">Arrival preference: {arrivalLabel(booking.arrival)}</p>
                  </div>
                  <div className="border-t border-border pt-2 sm:max-lg:max-w-[15rem] sm:max-lg:border-l sm:max-lg:border-t-0 sm:max-lg:pl-4 sm:max-lg:pt-0">
                    {offer?.promo_amount_cents && <p className="mb-1 text-sm">Quoted {fmt$(offer.amount_cents / 100)} · Promo applied · {fmt$((offer.amount_cents - offer.promo_amount_cents) / 100)} off</p>}
                    {collectDetails && !offer?.promo_amount_cents ? <p className="text-base font-semibold">Apply your promo code on the next screen before you save a card.</p> :
                      <p className={`text-lg leading-snug text-sage-foreground${promo.applied ? " hidden lg:block" : ""}`}><strong>{requirePromo && !promo.applied ? "Before promo:" : "Your price:"}</strong> {reviewPrice}</p>}
                    {capNote}
                  </div>
                </div>
                {promo.field && <div className="mt-3 border-t border-border pt-3">{promo.field}</div>}
              </aside>
              <div className="min-w-0 lg:col-start-1 lg:row-start-2">
                {promo.applied && <p className="mb-3 text-lg font-semibold text-sage-foreground" aria-live="polite">
                  {isRecurring ? reviewPrice : <>Your total: {fmt$(mainPrice)}</>}
                </p>}
                {requirePromo && !promo.applied && <p className="mb-3 text-sm font-medium">{emailEntry ? "Apply your promo code to request a visit without a phone call." : "Apply your code to include these extras, or go back to price to remove them."}</p>}
                {requestCode}
                {saveWithRequest && <CardTerms />}
                <Button variant="hero" size="xl" type="submit" disabled={!canSubmit} aria-describedby={isLargeHome ? undefined : saveWithRequest ? "card-terms-text" : "booking-next-step"} className="h-auto min-h-[48px] w-full whitespace-normal py-3">
                  {isSubmitting
                    ? "Sending..."
                    : !canProceed
                      ? "Enter a ZIP in our service area"
                      : collectDetails ? "Continue to card" : saveWithRequest ? "Send request & save card"
                      : isLargeHome ? "Request my custom quote" : "Send request"}
                </Button>
                {!isLargeHome && <p id="booking-next-step" className="mt-2 text-center text-sm text-foreground">{collectDetails ? "Nothing is sent yet. Review your final price first." : saveWithRequest ? "You’ll continue to Stripe or choose a card on file." : <>Next: save your card with Stripe. $0 charged today. {PENDING_VISIT_EMAIL}</>}</p>}
                <div role="alert" className="mt-4 text-sm text-destructive empty:hidden">{submitError}</div>
              </div>
              </div>
              </fieldset>)}
            </form>
        </div>
      </section>

    </div>
  );
};

export default Quote;
