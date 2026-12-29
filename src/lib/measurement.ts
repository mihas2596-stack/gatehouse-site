type FunnelEvent = "gh_visit_confirmed_view" | "gh_report_view" | "gh_payment_success_view" | "gh_issue_status_view" | "gh_page_view" | "gh_home_view" | "gh_quote_start" | "gh_price_view" | "gh_booking_start" | "gh_quote_review" | "gh_lead_submit" | "gh_card_saved" | "gh_contact_submit" | "gh_form_error";
type EventDetails = {
  page_path?: string;
  form_type?: "home" | "quote" | "custom_quote" | "contact";
  service_type?: string;
  frequency?: string;
  error_stage?: "validation" | "delivery";
};
type MeasurementWindow = Window & {
  ghMeasurementOff?: boolean;
  gtag?: (command: "get", target: string, field: string, done: (value: unknown) => void) => void;
  Termly?: { getConsentState?: () => { analytics?: boolean } };
  dataLayer?: Record<string, unknown>[];
};

function analyticsAllowed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const target = window as MeasurementWindow;
    return !target.ghMeasurementOff && !window.location.hash.startsWith("#invite")
      && !new URLSearchParams(window.location.search).has("tp")
      && target.Termly?.getConsentState?.().analytics === true;
  }
  catch { return false; }
}

// Campaign labels only; no query strings, click identifiers or customer data.
// The landing UTMs live in memory for SPA navigation AND in sessionStorage,
// so they survive the Stripe redirect: the app reloads on the return URL,
// which carries no UTMs, and the stored labels are read back instead. A
// fresh UTM in the URL always wins over the stored one. No cookies are added.
const CAMPAIGN_STORAGE_KEY = "gh_campaign";
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content"] as const;
const UTM_VALUE = /^[a-zA-Z0-9._-]{1,80}$/;

function readStoredCampaign(): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(CAMPAIGN_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const key of UTM_KEYS) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === "string" && UTM_VALUE.test(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

let tagged = false;
const landingCampaign: Record<string, string> = {};
if (typeof window !== "undefined") {
  const query = new URLSearchParams(window.location.search);
  tagged = UTM_KEYS.some(key => query.has(key));
  for (const key of UTM_KEYS) {
    const value = query.get(key);
    if (value && UTM_VALUE.test(value)) landingCampaign[key] = value;
  }
}

export function campaignAttribution(): Record<string, string> {
  if (!analyticsAllowed()) return {};
  if (!tagged) return readStoredCampaign();
  try { sessionStorage.setItem(CAMPAIGN_STORAGE_KEY, JSON.stringify(landingCampaign)); } catch { /* memory only */ }
  return { ...landingCampaign };
}

// These are GTM integration events, not proof that a GA4/Ads tag is configured.
// Never pass names, email, phone, address, ZIP, notes, or quote values here.
// The oncePer value is hashed before it is used as a dedup key, so a raw
// value (a request id, or a booking-link token) is never stored and never
// enters the event payload. The dedup set itself is persisted in
// sessionStorage, so a reload (the Stripe return) does not re-fire an
// event the same tab already sent — one event per booking.
const EMITTED_STORAGE_KEY = "gh_funnel_emitted";

function hashOncePer(value: string): string {
  // cyrb53 — deterministic and synchronous; good enough for a dedup key.
  let h1 = 0xdeadbeef ^ value.length;
  let h2 = 0x41c6ce57 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
}

const emitted = new Set<string>();
let restored = false;
function restoreEmitted() {
  if (restored) return;
  restored = true;
  try {
    const raw = window.sessionStorage.getItem(EMITTED_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) for (const key of parsed) if (typeof key === "string") emitted.add(key);
    }
  } catch { /* unreadable store — dedup restarts empty for this tab */ }
}

function persistEmitted(): void {
  try { window.sessionStorage.setItem(EMITTED_STORAGE_KEY, JSON.stringify([...emitted])); } catch { /* ignore */ }
}

export function trackFunnel(event: FunnelEvent, details: EventDetails = {}, oncePer?: string): boolean {
  if (!analyticsAllowed()) return false;
  restoreEmitted();
  const dedupeKey = oncePer ? `${event}:${hashOncePer(oncePer)}` : undefined;
  if (dedupeKey && emitted.has(dedupeKey)) return false;
  try {
    const target = window as MeasurementWindow;
    target.dataLayer ??= [];
    target.dataLayer.push({ event, ...campaignAttribution(), ...details });
  } catch {
    // A broken tag must not interrupt checkout or consume the retry key.
    return false;
  }
  if (dedupeKey) { emitted.add(dedupeKey); persistEmitted(); }
  return true;
}

// The Stripe return boots a private shell with no GTM, CMP or third-party
// code. Hand off only opted-in Google identifiers, once, for this tab and
// booking. No booking, Stripe or customer identifier goes to Analytics.
const HANDOFF = "gh_card_measurement";
const PERMISSION = "gh_card_consent";
const ttl = 30 * 60 * 1000;
const googleIds = /^\d{1,10}\.[1-9]\d{8,10}\|[1-9]\d{8,10}$/;
const liveSession = (url: string) => /^https:\/\/checkout\.stripe\.com\/c\/pay\/(cs_live_[a-zA-Z0-9_]+)(?:[?#]|$)/.exec(url)?.[1];

export function clearDeniedMeasurement() {
  try {
    if ((window as MeasurementWindow).Termly?.getConsentState?.().analytics !== false) return;
    emitted.clear();
    if (sessionStorage.getItem(CAMPAIGN_STORAGE_KEY)) tagged = false;
    for (const key of [HANDOFF, CAMPAIGN_STORAGE_KEY, EMITTED_STORAGE_KEY]) sessionStorage.removeItem(key);
    localStorage.removeItem(PERMISSION); // invalidate handoffs in other tabs as well
  } catch { /* unavailable consent/storage is not a reason to block checkout */ }
}

// Start alongside Checkout Session creation, never wait for a tracker.
export function prepareCardMeasurement(bt: string): (checkoutUrl: string) => void {
  const skip = () => {};
  if (!bt || !analyticsAllowed()) return skip;
  let client: unknown, session: unknown;
  try {
    const gtag = (window as MeasurementWindow).gtag;
    if (!gtag) return skip;
    gtag("get", "G-MCVGYRQZWG", "client_id", value => { client = value; });
    gtag("get", "G-MCVGYRQZWG", "session_id", value => { session = value; });
  } catch { return skip; }
  return url => {
    try {
      sessionStorage.removeItem(HANDOFF);
      const checkout = liveSession(url);
      if (!checkout || !analyticsAllowed()) return;
      const ids = String(client) + "|" + String(session);
      if (!googleIds.test(ids)) return;
      const consent = localStorage.getItem(PERMISSION) || String(Date.now());
      localStorage.setItem(PERMISSION, consent);
      sessionStorage.setItem(HANDOFF, JSON.stringify({ booking: hashOncePer(bt), checkout: hashOncePer(checkout), ids, consent, expires: Date.now() + ttl }));
    } catch { /* fail closed */ }
  };
}

function pendingMeasurement(bt: string) {
  if (!bt) return;
  const raw = sessionStorage.getItem(HANDOFF);
  if (!raw) return;
  const item = JSON.parse(raw) as { booking: string; checkout: string; ids: string; consent: string; expires: number };
  if (item.booking !== hashOncePer(bt)) return;
  const target = window as MeasurementWindow;
  if (target.ghMeasurementOff || sessionStorage.getItem("gh_qa_tab") || (target.Termly && !analyticsAllowed())
    || !item.consent || item.consent !== localStorage.getItem(PERMISSION)
    || !Number.isFinite(item.expires) || item.expires <= Date.now() || item.expires > Date.now() + ttl
    || !googleIds.test(item.ids)) {
    sessionStorage.removeItem(HANDOFF);
    return;
  }
  return item;
}

// A cancelled Checkout can be retried from the private page. Only rebind
// an existing permission for the same booking, without extending its life.
export function retryCardMeasurement(bt: string, url: string) {
  try {
    const checkout = liveSession(url);
    const item = pendingMeasurement(bt);
    if (item && checkout) sessionStorage.setItem(HANDOFF, JSON.stringify({ ...item, checkout: hashOncePer(checkout) }));
  } catch { /* optional */ }
}

export function cardMeasurementHeaders(bt: string, session: string): Record<string, string> {
  if (!session.startsWith("cs_live_")) return {};
  try {
    const item = pendingMeasurement(bt);
    if (item?.checkout === hashOncePer(session)) return { "x-gh-measurement": item.ids };
  } catch { /* optional */ }
  return {};
}

// A pending setup or failed lookup has not recorded a saved card.
export function finishCardMeasurement(bt: string, session: string) {
  try {
    if (pendingMeasurement(bt)?.checkout === hashOncePer(session)) sessionStorage.removeItem(HANDOFF);
  } catch { /* optional */ }
}
