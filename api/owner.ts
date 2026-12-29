import { issuePromo, validPromoAmount } from "./_promo.js";
import { jobDispatch } from "./_job_response.js";
import { loadQuoNotices } from "./_quo_owner.js";
import { teamApprovalOnly, roomNeeds, allRoomsSkipped, roomPhotosBlocked, type Checklist } from "./_room_report.js";
import { createInvitation } from "./_invitation.js";
import { accessState, grantAccess, readEntry } from "./_entry_gate.js";
// Owner visit lists, private quote invitations and email access confirmation.
//   GET /api/owner?view=list              → latest visits + photo counts
//   GET /api/owner?view=detail&visit_id=  → one visit: photos (signed URLs),
//                                           checklist, event history
//   GET /api/owner?view=roster            → the cleaner directory
// Auth: ADMIN_TOKEN (Bearer) or an owner session for both GET and POST.

import { dbConfigured, dbConfig, dbSelectStrict, storageSignDownload } from "./_db.js";
import { isOwnerAuth } from "./_owner_auth.js";
import { isAllowedOrigin } from "./_origin.js";
import { freeCancellation } from "../src/config/cancellation.js";
import { cancellationForVisit } from "./visit.js";
import { paymentBasis } from "./_payment_basis.js";
import { activeVisitConfirmation, confirmedDateOf, effectiveVisitDate, autoChargeDeadlineMs } from "./_visit_date.js";
import { isAccessExpired, entryIsSettled, type AccessRow } from "./_visit_access.js";
import { loadClientPhone, normalizeClientPhone } from "./_client_contact.js";
import { photoDownloadTtl, photoPublicationSentAt } from "./_photo_policy.js";
import { loadPhotoPublications } from "./_photo_retention.js";

// O3: a payment failure is current only if no later success supersedes
// it and the visit is not paid. Any historical payment_failed event used
// to light up "Payment failed" forever, even after a successful retry.
type JournalEvent = { id?: number; event: string; detail: Record<string, unknown> | null; created_at: string };
function pendingDateProposal(events: JournalEvent[]): { proposed_pending: boolean; proposed_date: string } {
  const proposal = events.find((event) => event.event === "date_proposed");
  const confirmation = events.find((event) => event.event === "visit_confirmed");
  const pending = Boolean(proposal
    && typeof proposal.detail?.["alt_dates"] !== "string"
    && (!confirmation || confirmation.created_at < proposal.created_at));
  return {
    proposed_pending: pending,
    proposed_date: pending && typeof proposal?.detail?.["date"] === "string" ? proposal.detail["date"] : "",
  };
}
function currentPaymentFailed(events: JournalEvent[], rowStatus: unknown): boolean {
  if (rowStatus === "paid" || rowStatus === "refunded" || rowStatus === "cancelled") return false;
  let failedAt = "";
  let succeededAt = "";
  for (const e of events) {
    if ((e.event === "payment_failed" || e.event === "payment_requires_action") && e.created_at > failedAt) failedAt = e.created_at;
    if (e.event === "payment_succeeded" && e.created_at > succeededAt) succeededAt = e.created_at;
  }
  return Boolean(failedAt && (!succeededAt || succeededAt < failedAt));
}

function cardSavedFromJournal(events: JournalEvent[]): boolean {
  const saved = events.find((event) => event.event === "card_confirmed");
  if (!saved) return false;
  const pm = saved.detail?.["payment_method_id"];
  return !events.some((event) => event.event === "card_removed"
    && event.created_at >= saved.created_at
    && (!pm || event.detail?.["payment_method_id"] === pm));
}

// O5: the opened signal belongs to the CURRENT link issuance, not to the
// whole visit history. A new link does not inherit the old link's open;
// opening is not acceptance of the work. Legacy links carry no issuance,
// so they keep the old latest-open behavior.
function openedAtForIssuance(
  events: { event: string; detail: Record<string, unknown> | null; created_at: string }[],
  issuance: unknown,
): string | null {
  const opens = events
    .filter((e) => e.event === "cleaner_link_opened")
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  if (typeof issuance === "string" && issuance.length > 0) {
    return opens.find((e) => e.detail?.["issuance"] === issuance)?.created_at ?? null;
  }
  return opens[0]?.created_at ?? null;
}

type Req = {
  body?: Record<string, unknown>;
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
};
type Res = {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

const ALLOWED_ORIGINS = [
  "https://gatehousehomecleaning.com",
  "https://www.gatehousehomecleaning.com",
  "http://localhost:8080",
];

type VisitRow = Record<string, unknown> & { id: string } & { checklist?: Checklist | null };


// Annotate a visit row for the owner UI: never leak the token hash, and
// compute the cleaner-link state the panel displays (issued/active,
// expiry, whether the cleaner has opened it).
function annotateVisit(
  v: VisitRow,
  openedAt: string | null,
  entry?: AccessRow | null,
  photos: { room: string; kind: string }[] = [],
): Record<string, unknown> {
  // Strip the token hash AND the v2 issuance metadata: the panel only
  // needs to know whether the link is reusable, never the internals.
  // Also strip the legacy plaintext access_notes column: entry
  // details live only in gh_visit_access (the detail view's `entry`
  // object), and the old column must not keep travelling in
  // list/detail payloads as a second, unencrypted channel.
  const { entry_epoch, entry_phone_epoch, cleaner_token_hash, cleaner_link_version, cleaner_link_issuance, access_notes: _legacyAccessNotes, job_response: _privateReply, ...rest } = v as Record<string, unknown> & {
    cleaner_token_hash?: unknown;
    cleaner_link_version?: unknown;
    cleaner_link_issuance?: unknown;
    access_notes?: unknown;
  };
  const expires = typeof v["cleaner_token_expires"] === "string" ? (v["cleaner_token_expires"] as string) : null;
  const active = Boolean(cleaner_token_hash) && (!expires || Date.parse(expires) > Date.now());
  const deadlineMs = autoChargeDeadlineMs(
    typeof v["report_sent_at"] === "string" ? v["report_sent_at"] : null,
    typeof v["visit_date"] === "string" ? v["visit_date"] : null,
  );
  const gate = accessState(v, entry);
  const work = v.checklist;
  const rooms = work?.rooms ?? [];
  const teamAttention = v.report_status === "draft" && !!(v.cleaner_profile as { partner?: unknown })?.partner &&
    !v.reclean_status && (gate.changedAfterStart || work?.team_photo_review?.length ||
      rooms.some(r => r.result && (r.result !== "complete" || r.items.some(item => !item.done) ||
        roomNeeds(r, photos, typeof v.no_photo_zones === "string" ? v.no_photo_zones : null, rooms.map(room => room.name)))));
  const dispatch = jobDispatch(v);
  if (dispatch?.access === "confirmed" && !gate.confirmed) dispatch.access = null;
  return {
    ...rest,
    ...(teamAttention ? { team_attention: true } : {}),
    dispatch,
    entry_ready: gate.ready, entry_authorized: gate.confirmed,
    entry_confirmed_by: gate.source, entry_changed_after_start: gate.changedAfterStart,
    ...(v.checklist ? { checklist: { ...(v.checklist as Checklist), email_access: undefined, email_access_source: undefined, delivery: undefined, previous_report: undefined } } : {}),
    cleaner_concern_open: (v.checklist as Checklist | null)?.concerns?.some((c) => !c.decision) ?? false,
    cleaner_link_issued: Boolean(cleaner_token_hash),
    cleaner_link_active: active,
    cleaner_link_expires: expires,
    cleaner_link_opened_at: openedAt,
    // Reusable = v2 deterministic link: the owner can re-fetch the exact
    // same URL after a refresh. Legacy random links are not reusable —
    // the panel offers an explicit upgrade instead of silently replacing.
    cleaner_link_reusable: Boolean(cleaner_token_hash) && cleaner_link_version === "v2" && typeof cleaner_link_issuance === "string" && cleaner_link_issuance.length > 0,
    // Both list and detail need the same deadline after a refresh.
    auto_charge_deadline: deadlineMs === null || teamApprovalOnly(work) ? null : new Date(deadlineMs).toISOString(),
  };
}

// L5: the list pages (offset + next_offset), but the owner never
// learned the TOTAL — a page of 100 with no total hides whether more
// visits exist at all. PostgREST count=exact returns the total in the
// Content-Range header without fetching the rows. Best-effort: an
// unreadable count is null, never a failed list.
async function countVisits(): Promise<number | null> {
  const cfg = dbConfig();
  if (!cfg) return null;
  try {
    const r = await fetch(`${cfg.url}/rest/v1/gh_visits?select=id&limit=0`, {
      headers: {
        ["api" + "key"]: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        Prefer: "count=exact",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const range = typeof r.headers?.get === "function" ? r.headers.get("content-range") : null;
    const m = range ? /\/(\d+)\s*$/.exec(range) : null;
    return m ? parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

// MB-19: aux signals are read in pages, not one capped page — a
// single 500-row page silently dropped the oldest visits' badges
// (open issues, payment-failed, card) once it filled up. Pages of
// 500 until a short page; a hard 10000-row safety cap stops a
// runaway loop and is reported as truncated instead of silently
// dropping rows. Any failed page fails the list with a 502 (MB-06):
// a badge missing because the DB errored must never read as "fine".
const AUX_PAGE_SIZE = 500;
const AUX_MAX_ROWS = 10000;
async function dbSelectPaged<T>(
  table: string,
  query: string,
): Promise<{ ok: boolean; rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  let offset = 0;
  for (;;) {
    const res = await dbSelectStrict<T>(table, `${query}&offset=${offset}&limit=${AUX_PAGE_SIZE}`);
    if (!res.ok) return { ok: false, rows: [], truncated: false };
    rows.push(...res.rows);
    if (res.rows.length < AUX_PAGE_SIZE) return { ok: true, rows, truncated: false };
    offset += AUX_PAGE_SIZE;
    if (rows.length >= AUX_MAX_ROWS) return { ok: true, rows, truncated: true };
  }
}

const EMAIL_EVENTS = [
  "owner_notification", "owner_notification_failed",
  "confirmation_email_sent", "confirmation_email_failed", "confirmation_email_bounced",
] as const;
type EmailStatus = "sent" | "failed" | null;
type VisitEmailStatuses = { owner_notification: EmailStatus; confirmation_email: EmailStatus };
const NO_EMAIL_STATUSES: VisitEmailStatuses = { owner_notification: null, confirmation_email: null };

async function loadVisitEmailStatuses(ids: string[]) {
  const statuses = new Map<string, VisitEmailStatuses>();
  if (ids.length === 0) return { ok: true, truncated: false, statuses };
  // Select only the provider id, never the full email details. A delayed
  // failure of an older attempt must not override a newer confirmation.
  const result = await dbSelectPaged<{ visit_id: string; event: typeof EMAIL_EVENTS[number]; email_id?: string | null }>(
    "gh_events",
    `select=visit_id,event,email_id:detail->>email_id&visit_id=in.(${ids.join(",")})&event=in.(${EMAIL_EVENTS.join(",")})&order=created_at.desc,id.desc`,
  );
  const bounced = new Set(result.rows
    .filter(row => row.event === "confirmation_email_bounced" && row.email_id)
    .map(row => row.visit_id + ":" + row.email_id));
  for (const row of result.rows) {
    const status = statuses.get(row.visit_id) ?? { ...NO_EMAIL_STATUSES };
    if (row.event === "owner_notification" || row.event === "owner_notification_failed") {
      status.owner_notification ??= row.event === "owner_notification" ? "sent" : "failed";
    } else if (row.event === "confirmation_email_sent" || row.event === "confirmation_email_failed") {
      const failed = row.event === "confirmation_email_failed" || bounced.has(row.visit_id + ":" + row.email_id);
      status.confirmation_email ??= failed ? "failed" : "sent";
    }
    statuses.set(row.visit_id, status);
  }
  return { ok: result.ok, truncated: result.truncated, statuses };
}

// (Removed: hasPaymentFailed treated any historical payment_failed event
// as a current failure. Detail and list now compute it from the journal
// with currentPaymentFailed, which weighs a later payment_succeeded and
// a paid row status. See O3.)

export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "private, no-store");
  const requestId = Math.random().toString(36).slice(2);
  const json = (status: number, body: Record<string, unknown>) =>
    res.status(status).json({ requestId, ...body });
  const origin = req.headers["origin"];
  if (origin && !isAllowedOrigin(origin, ALLOWED_ORIGINS)) {
    return json(403, { ok: false, error: "origin_not_allowed" });
  }
  if (req.method !== "GET" && !(req.method === "POST" && ["create_invite","create_promo","email_access"].includes(String(req.body?.action)))) return json(405, { ok: false, error: "method_not_allowed" });
  const ADMIN_TOKEN = process.env["ADMIN_TOKEN"];
  if (!ADMIN_TOKEN) return json(500, { ok: false, error: "server_error" });
  const authRaw = req.headers["authorization"];
  const auth = Array.isArray(authRaw) ? authRaw[0] : authRaw ?? "";
  if (!isOwnerAuth(auth, ADMIN_TOKEN, Math.floor(Date.now() / 1000))) return json(401, { ok: false, error: "unauthorized" });
  if (!dbConfigured()) return json(501, { ok: false, error: "db_not_configured" });

  try {
    if (req.method === "POST") {
      const data = req.body ?? {};
      if (data.action === "create_promo") {
        if (!validPromoAmount(data.amount_cents)) return json(400, { ok: false, error: "invalid_amount" });
        const promo = await issuePromo(data.amount_cents);
        return promo ? json(200, { ok: true, ...promo }) : json(503, { ok: false, error: "promo_unavailable" });
      }
      if (data.action === "create_invite") {
        const offer = createInvitation(data, ADMIN_TOKEN);
        return offer ? json(200, {ok:true, ...offer}) : json(400, {ok:false, error:"invalid_quote"});
      }
      if (data.action !== "email_access" || typeof data.visit_id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(data.visit_id))
        return json(400, {ok:false, error:"invalid_request"});
      const result = await dbSelectStrict<{id:string; booking_id:string; cleaner_id:string; visit_date:string;
        window:string; status:string; updated_at:string; report_status:string; checklist:Checklist;
        job_response?:{answer?:string;access?:string} }>("gh_visits", "id=eq." + data.visit_id + "&limit=1");
      if (!result.ok) return json(502,{ok:false,error:"db_error"});
      const v = result.rows[0];
      if (!v?.checklist?.email_only || !v.updated_at || data.revision !== v.updated_at)
        return json(409, {ok:false,error:"visit_state_changed"});
      const [entry, journal] = await Promise.all([readEntry(v.id), dbSelectStrict<{id:number;event:string;detail:Record<string, unknown>|null;created_at:string}>(
        "gh_events", `visit_id=eq.${v.id}&event=in.(visit_confirmed,date_proposed)&order=created_at.desc,id.desc`)]);
      if (entry === undefined || !journal.ok) return json(502,{ok:false,error:"db_error"});
      if (!activeVisitConfirmation(journal.rows) || !await grantAccess(v, entry, "owner"))
        return json(409,{ok:false,error:"visit_state_changed"});
      return json(200,{ok:true});
    }
    const viewName = typeof req.query?.["view"] === "string" ? (req.query["view"] as string) : "list";
    if (viewName === "roster") {
      // The cleaner directory: only owner-selected people, never the
      // raw Indeed applicant pool. No client data lives here.
      // H7: a DB read error is a 502, never an empty directory — an
      // empty roster used to claim there were no cleaners.
      const cleanersRes = await dbSelectStrict(
        "gh_cleaners",
        "order=name.asc&limit=200",
      );
      if (!cleanersRes.ok) return json(502, { ok: false, error: "db_error" });
      return json(200, { ok: true, cleaners: cleanersRes.rows });
    }
    if (viewName === "detail") {
      const visitId = typeof req.query?.["visit_id"] === "string" ? (req.query["visit_id"] as string) : "";
      if (!/^[0-9a-f-]{36}$/i.test(visitId)) return json(400, { ok: false, error: "invalid_visit" });
      const visitsRes = await dbSelectStrict<VisitRow>("gh_visits", `id=eq.${visitId}&limit=1`);
      if (!visitsRes.ok) return json(502, { ok: false, error: "db_error" });
      const visit = visitsRes.rows[0];
      if (!visit) return json(404, { ok: false, error: "visit_not_found" });
      const photosRes = await dbSelectStrict<{ id: string; room: string; kind: string; note: string | null; storage_path: string; created_at: string }>(
        "gh_photos",
        `visit_id=eq.${visitId}&order=created_at.asc&limit=200`,
      );
      // MB-06 (DA-15): a failed photo read is a 502, never an empty
      // report — the old non-strict read fell back to an empty list.
      if (!photosRes.ok) return json(502, { ok: false, error: "db_error" });
      const publications = photosRes.rows.length ? await loadPhotoPublications(visitId) : { ok: true, publications: [] };
      if (!publications.ok) return json(502, { ok: false, error: "db_error" });
      const ttl = (ph: typeof photosRes.rows[number]) => photoDownloadTtl(ph.created_at,
        photoPublicationSentAt(ph.created_at, ph.kind, typeof visit.report_sent_at === "string" ? visit.report_sent_at : null, publications.publications, ph.id), 3600);
      const photos = photosRes.rows.filter((ph) => ttl(ph) > 0 &&
        (ph.kind === "client" || !roomPhotosBlocked(visit.checklist as Checklist | null,
          typeof visit.no_photo_zones === "string" ? visit.no_photo_zones : null, ph.room)));
      const photosWithUrls = await Promise.all(
        photos.map(async (ph) => {
          const seconds = ttl(ph);
          if (seconds <= 0) return null;
          const url = await storageSignDownload(ph.storage_path, seconds);
          // Cabinets audit (fix 6): the grid loads a small variant;
          // the full size is requested only for zoom. A failed
          // transform sign falls back to the full URL.
          const thumbSeconds = ttl(ph);
          if (thumbSeconds <= 0) return null;
          const thumb = url && thumbSeconds > 0 ? await storageSignDownload(ph.storage_path, thumbSeconds, { width: 480 }) : null;
          return {
            id: ph.id,
            room: ph.room,
            kind: ph.kind,
            note: ph.note,
            created_at: ph.created_at,
            url,
            ...(thumb ? { thumb_url: thumb } : {}),
          };
        }),
      );
      const eventsRes = await dbSelectPaged<JournalEvent>(
        "gh_events",
        `visit_id=eq.${visitId}&order=created_at.desc,id.desc`,
      );
      // MB-06 (DA-15): a failed journal read is a 502, never an empty
      // history — the old non-strict read hid open issues and the
      // payment-failed badge from the detail view.
      if (!eventsRes.ok || eventsRes.truncated) return json(502, { ok: false, error: "db_error" });
      // Activity is a short display window; state must use the complete
      // journal so photo activity cannot erase a confirmation or approval.
      const journalEvents = eventsRes.rows;
      const events = journalEvents.slice(0, 100);
      const { feeCents } = cancellationForVisit(activeVisitConfirmation(journalEvents), {
        status: visit["status"], visit_date: visit["visit_date"], window: visit["window"],
      }, Date.now(), freeCancellation(visit["checklist"], journalEvents, visitId));
      // O5: opened binds to the row's current issuance, not to history.
      const openedAt = openedAtForIssuance(journalEvents, visit["cleaner_link_issuance"]);
      // O3: current failure only (a later success or a paid row clears it).
      const paymentFailed = currentPaymentFailed(journalEvents, visit["status"]);
      const paymentRequiresAction = paymentFailed
        && journalEvents.find((event) => event.event === "payment_failed" || event.event === "payment_requires_action")?.event === "payment_requires_action";
      // O4: the Charge button's availability comes from the server's own
      // payment-basis rule — the same rule the charge action enforces —
      // so the panel never offers a retry the server would refuse.
      const canCharge = !allRoomsSkipped((visit.checklist as Checklist | null)?.rooms) && !["paid", "cancelled", "refunded"].includes(String(visit["status"])) && paymentBasis(
        {
          reportSentAt: typeof visit["report_sent_at"] === "string" ? (visit["report_sent_at"] as string) : null,
          events: journalEvents,
          issueOpenRow: typeof visit["issue_open"] === "boolean" ? (visit["issue_open"] as boolean) : null,
          issueEverRow: teamApprovalOnly(visit.checklist) || visit["issue_ever"] === true,
          // P02: same bounced input as the charge action — the panel
          // must not offer a timer charge the server would refuse.
          bounced: typeof visit["report_bounced"] === "boolean" ? (visit["report_bounced"] as boolean) : null,
          // Payment-date gate (B): the panel must not offer a charge
          // for a visit that has not happened yet.
          visitDate: effectiveVisitDate(confirmedDateOf(journalEvents), typeof visit["visit_date"] === "string" ? (visit["visit_date"] as string) : null),
          // Waive durability (fix round 2): the panel must not offer
          // a charge for a waived visit, even one whose waive fell
          // out of the journal window.
          chargeWaivedRow: typeof visit["charge_waived"] === "boolean" ? (visit["charge_waived"] as boolean) : null,
          // Fix round 2: a refunded visit has no basis — the panel
          // must not offer a charge for a visit whose payment was
          // returned.
          status: typeof visit["status"] === "string" ? (visit["status"] as string) : null,
        },
        Date.now(),
      ) !== null;
      const visitConfirmed = Boolean(activeVisitConfirmation(journalEvents));
      // V2: a pending client proposal (date_proposed without alt_dates,
      // newer than the latest confirmation) is visible in the Schedule
      // block after reload; the confirmed date stays the agreement.
      const proposal = pendingDateProposal(journalEvents);
      const requestApproved = journalEvents
        .some((e) => e.event === "request_approved");
      // Report-email status after the latest publish (manual or
      // automatic): the owner panel shows it next to the Report block,
      // with a re-send action when delivery failed.
      const reportEmailEvents = journalEvents
        .filter((e) => e.event === "report_sent")
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      const [emailStatuses, sms] = await Promise.all([loadVisitEmailStatuses([visitId]), loadQuoNotices([visitId])]);
      if (!emailStatuses.ok) return json(502, { ok: false, error: "db_error" });
      const entryRead = await readEntry(visitId);
      if (entryRead === undefined) return json(502, { ok: false, error: "db_error" });
      const entryRow = entryRead && !isAccessExpired(entryRead) ? entryRead : null;
      const gate = accessState(visit, entryRead);
      const entryReminderSent = journalEvents.some((e) => e.event === "entry_reminder_sent");
      return json(200, {
        ok: true,
        visit: {
          ...annotateVisit(visit, openedAt, entryRead, photos),
          sms_notices: sms.notices.get(visitId) ?? [],
          sms_latest: sms.delivery.get(visitId) ?? null,
          sms_status_unavailable: !sms.available,
          sms_opt_out_available: Boolean(process.env.QUO_API_KEY || process.env.QUO_PHONE_NUMBER_ID || process.env.QUO_WEBHOOK_SECRET),
          client_phone: await loadClientPhone(visitId),
          entry_choice: {
            method: visit["entry_method"] ?? null,
            detail: visit["entry_detail"] ?? null,
            notes: visit["entry_notes"] ?? null,
          },
          entry_agreed: visit.checklist?.email_only ? visitConfirmed && gate.confirmed : gate.requiresCode ? gate.ready : entryIsSettled(entryRow, visit),
          entry: entryRow ? {
            method: entryRow.entry_method,
            note: entryRow.entry_note ?? "",
            has_secret: Boolean(entryRow.entry_secret),
            // Only the assigned lead receives the actual code.
            assigned_cleaner_id: entryRow.assigned_cleaner_id,
            expires_at: entryRow.expires_at,
            reminder_sent: entryReminderSent,
          } : null,
          payment_failed: paymentFailed,
          payment_requires_action: paymentRequiresAction,
          can_charge: canCharge,
          visit_confirmed: visitConfirmed,
          cancel_fee_cents: feeCents,
          // A2: the journal card signal (same as the list view) — the
          // detail "Card:" line must read the card state, not the
          // payment lifecycle state.
          card_confirmed: cardSavedFromJournal(journalEvents),
          ...proposal,
          request_approved: requestApproved,
          report_email: reportEmailEvents.length === 0
            ? null
            : reportEmailEvents[0]?.detail?.email_sent === true
              ? "sent"
              : "failed",
          ...(emailStatuses.statuses.get(visitId) ?? NO_EMAIL_STATUSES),
        },
        photos: photosWithUrls.filter((ph) => ph !== null),
        events,
      });
    }

    // list
    const offsetRaw = typeof req.query?.offset === "string" ? req.query.offset : "0";
    const offset = /^\d{1,7}$/.test(offsetRaw) ? Number(offsetRaw) : 0;
    // H7: a DB read error is a 502, never an empty list — an empty
    // list used to claim there were no visits.
    const pageRes = await dbSelectStrict<VisitRow>("gh_visits", `order=created_at.desc,id.desc&offset=${offset}&limit=101`);
    if (!pageRes.ok) return json(502, { ok: false, error: "db_error" });
    const page = pageRes.rows;
    // A new request on an older paid visit must still reach the first queue.
    // Pagination stays anchored to the original visit page.
    let olderRequests: VisitRow[] = [];
    let requestsTruncated = false;
    if (offset === 0 && page.length > 100 && "same_cleaner_requested_at" in page[0]) {
      const pending = await dbSelectPaged<VisitRow>("gh_visits",
        "same_cleaner_requested_at=not.is.null&same_cleaner_reviewed_at=is.null&order=same_cleaner_requested_at.asc,id.asc");
      if (!pending.ok) return json(502, { ok: false, error: "db_error" });
      requestsTruncated = pending.truncated;
      const shown = new Set(page.slice(0, 100).map(v => v.id));
      olderRequests = pending.rows.filter(v => !shown.has(v.id));
    }
    const visits = page.slice(0, 100);
    const ids = visits.map((v) => v.id);
    const counts = new Map<string, number>();
    const afterPhotos = new Map<string, {room: string; kind: string}[]>();
    // Cabinets audit (fix 2): report photos and the client's own
    // complaint attachments are counted separately — the list labels
    // them "Cleaning report: N photos" and "Issue attachments: N".
    const issuePhotoCounts = new Map<string, number>();
    // MB-06/MB-19: a failed aux read is a 502 (never a silent zero),
    // and the read is paged (never one capped page that drops the
    // oldest visits' signals). signalsTruncated is reported below.
    let signalsTruncated = false;
    if (ids.length > 0) {
      const photosRes = await dbSelectPaged<{ visit_id: string; kind: string; room: string }>(
        "gh_photos",
        `visit_id=in.(${ids.join(",")})`,
      );
      if (!photosRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= photosRes.truncated;
      for (const ph of photosRes.rows) {
        if (ph.kind === "after") {
          const group = afterPhotos.get(ph.visit_id) ?? [];
          group.push(ph);
          afterPhotos.set(ph.visit_id, group);
        }
        if (ph.kind === "client") issuePhotoCounts.set(ph.visit_id, (issuePhotoCounts.get(ph.visit_id) ?? 0) + 1);
        else counts.set(ph.visit_id, (counts.get(ph.visit_id) ?? 0) + 1);
      }
    }
    // O5 (list): opened binds to each row's current issuance. The query
    // returns desc, so the first matching open per visit is its latest.
    const opened = new Map<string, string>();
    if (ids.length > 0) {
      const opensRes = await dbSelectPaged<{ visit_id: string; detail: Record<string, unknown> | null; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.cleaner_link_opened&order=created_at.desc`,
      );
      if (!opensRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= opensRes.truncated;
      const opens = opensRes.rows;
      const issuanceByVisit = new Map(visits.map((v) => [v.id, v["cleaner_link_issuance"]]));
      for (const o of opens) {
        if (opened.has(o.visit_id)) continue;
        const issuance = issuanceByVisit.get(o.visit_id);
        if (typeof issuance === "string" && issuance.length > 0 && o.detail?.["issuance"] !== issuance) continue;
        opened.set(o.visit_id, o.created_at);
      }
    }
    // O3 (list): a failure counts only until a later success or payment.
    const failed = new Set<string>();
    const requiresAction = new Set<string>();
    if (ids.length > 0) {
      const failsRes = await dbSelectPaged<{ visit_id: string; event: string; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=in.(payment_failed,payment_requires_action)&order=created_at.desc,id.desc`,
      );
      if (!failsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= failsRes.truncated;
      const fails = failsRes.rows;
      const successesRes = await dbSelectPaged<{ visit_id: string; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.payment_succeeded&order=created_at.desc`,
      );
      if (!successesRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= successesRes.truncated;
      const successes = successesRes.rows;
      const succeededAt = new Map<string, string>();
      for (const s of successes) {
        if (!succeededAt.has(s.visit_id)) succeededAt.set(s.visit_id, s.created_at);
      }
      const statusByVisit = new Map(visits.map((v) => [v.id, v["status"]]));
      for (const f of fails) {
        if (failed.has(f.visit_id)) continue;
        const sAt = succeededAt.get(f.visit_id);
        if (["paid", "cancelled", "refunded"].includes(String(statusByVisit.get(f.visit_id)))) continue;
        if (sAt && sAt >= f.created_at) continue;
        failed.add(f.visit_id);
        if (f.event === "payment_requires_action") requiresAction.add(f.visit_id);
      }
    }
    // Confirmed visits (batched, like opened/failed): the "Needs review"
    // signal is a submitted report WITHOUT a confirmation event — row
    // status alone cannot tell, because submit overwrites it.
    const confirmed = new Set<string>();
    const proposals = new Map<string, ReturnType<typeof pendingDateProposal>>();
    if (ids.length > 0) {
      const confsRes = await dbSelectPaged<JournalEvent & { visit_id: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=in.(visit_confirmed,date_proposed)&order=created_at.desc,id.desc`,
      );
      if (!confsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= confsRes.truncated;
      const confs = confsRes.rows;
      for (const id of ids) {
        const schedule = confs.filter((event) => event.visit_id === id);
        if (activeVisitConfirmation(schedule)) confirmed.add(id);
        proposals.set(id, pendingDateProposal(schedule));
      }
    }
    const entries = new Map<string, AccessRow>();
    if (ids.length > 0) {
      const accsRes = await dbSelectPaged<AccessRow>(
        "gh_visit_access",
        `visit_id=in.(${ids.join(",")})`,
      );
      if (!accsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= accsRes.truncated;
      for (const entry of accsRes.rows) entries.set(entry.visit_id, entry);
    }
    const approved = new Set<string>();
    if (ids.length > 0) {
      const apprsRes = await dbSelectPaged<{ visit_id: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.request_approved`,
      );
      if (!apprsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= apprsRes.truncated;
      const apprs = apprsRes.rows;
      for (const a of apprs) approved.add(a.visit_id);
    }
    // Booking-scoped saved/removed events keep the list consistent after
    // a detach without an external Stripe request for every list row.
    // The open detail still checks live Stripe state.
    const cardConfirmed = new Set<string>();
    if (ids.length > 0) {
      const cardsRes = await dbSelectPaged<JournalEvent & { visit_id: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=in.(card_confirmed,card_removed)&order=created_at.desc,id.desc`,
      );
      if (!cardsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= cardsRes.truncated;
      const cards = cardsRes.rows;
      for (const id of ids) {
        if (cardSavedFromJournal(cards.filter((event) => event.visit_id === id))) cardConfirmed.add(id);
      }
    }
    // TASK 1 (fix6): open-issue detail for the "Open issues" block —
    // latest issue_opened (opened_at + the client's words) and latest
    // issue_decision per visit, batched like the other row signals.
    // The list filters by the row's issue_open flag; these fields only
    // describe the current issue for those visits.
    const issueOpened = new Map<string, { opened_at: string; reason: string; room: string }>();
    const issueDecisions = new Map<string, { decision: string; resolution: string; decided_at: string }>();
    if (ids.length > 0) {
      const openedEvRes = await dbSelectPaged<{ visit_id: string; detail: Record<string, unknown> | null; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.issue_opened&order=created_at.desc`,
      );
      if (!openedEvRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= openedEvRes.truncated;
      const openedEv = openedEvRes.rows;
      for (const o of openedEv) {
        if (issueOpened.has(o.visit_id)) continue;
        issueOpened.set(o.visit_id, {
          opened_at: o.created_at,
          reason: typeof o.detail?.["reason"] === "string" ? (o.detail["reason"] as string) : "",
          room: typeof o.detail?.["room"] === "string" ? (o.detail["room"] as string) : "",
        });
      }
      const decisionsRes = await dbSelectPaged<{ visit_id: string; detail: Record<string, unknown> | null; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.issue_decision&order=created_at.desc`,
      );
      if (!decisionsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= decisionsRes.truncated;
      const decisions = decisionsRes.rows;
      for (const d of decisions) {
        if (issueDecisions.has(d.visit_id)) continue;
        const dec = d.detail?.["decision"];
        if (dec !== "payment_requested" && dec !== "reclean" && dec !== "waived") continue;
        issueDecisions.set(d.visit_id, {
          decision: dec,
          resolution: typeof d.detail?.["resolution"] === "string" ? (d.detail["resolution"] as string) : "",
          decided_at: d.created_at,
        });
      }
      // A later post-payment complaint supersedes a resolved pre-payment
      // issue. The queue must show the CURRENT problem, as detail does.
      const postpayEvRes = await dbSelectPaged<{ visit_id: string; detail: Record<string, unknown> | null; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.postpay_issue&order=created_at.desc`,
      );
      if (!postpayEvRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= postpayEvRes.truncated;
      const postpayEv = postpayEvRes.rows;
      for (const o of postpayEv) {
        const prior = issueOpened.get(o.visit_id);
        if (prior && prior.opened_at >= o.created_at) continue;
        issueOpened.set(o.visit_id, {
          opened_at: o.created_at,
          reason: typeof o.detail?.["reason"] === "string" ? (o.detail["reason"] as string) : "",
          room: typeof o.detail?.["room"] === "string" ? (o.detail["room"] as string) : "",
        });
      }
    }
    // N9 (list): client phone for search — also a batched journal read
    // (`client_contact` events, latest per visit), same pattern as above.
    const clientPhone = new Map<string, string>();
    if (ids.length > 0) {
      const contactsRes = await dbSelectPaged<{ visit_id: string; detail: Record<string, unknown> | null; created_at: string }>(
        "gh_events",
        `visit_id=in.(${ids.join(",")})&event=eq.client_contact&order=created_at.desc`,
      );
      if (!contactsRes.ok) return json(502, { ok: false, error: "db_error" });
      signalsTruncated ||= contactsRes.truncated;
      const contacts = contactsRes.rows;
      for (const c of contacts) {
        if (clientPhone.has(c.visit_id)) continue;
        const ph = normalizeClientPhone(c.detail?.["phone"]);
        if (ph) clientPhone.set(c.visit_id, ph);
      }
    }
    const [emailStatuses, sms] = await Promise.all([loadVisitEmailStatuses(ids), loadQuoNotices(ids)]);
    if (!emailStatuses.ok) return json(502, { ok: false, error: "db_error" });
    signalsTruncated ||= emailStatuses.truncated;
    return json(200, {
      ok: true,
      // L5: explicit total + page size, so the panel can show
      // "Showing N of M" and no visit is silently hidden past the
      // page. total is null only when the count itself was unreadable.
      total: await countVisits(),
      page_size: 100,
      // MB-19: true only when the 10000-row safety cap cut an aux
      // signal short — the badges below are then a partial view, and
      // the panel must not read them as complete.
      signals_truncated: signalsTruncated || requestsTruncated,
      sms_status_unavailable: !sms.available,
      next_offset: page.length > 100 ? offset + 100 : null,
      visits: [...visits.map((v) => {
        return {
          ...annotateVisit(v, opened.get(v.id) ?? null, entries.get(v.id) ?? null, afterPhotos.get(v.id)),
          sms_notices: sms.notices.get(v.id) ?? [],
          ...(emailStatuses.statuses.get(v.id) ?? NO_EMAIL_STATUSES),
          photo_count: counts.get(v.id) ?? 0,
          issue_photo_count: issuePhotoCounts.get(v.id) ?? 0,
          payment_failed: failed.has(v.id),
          payment_requires_action: requiresAction.has(v.id),
          visit_confirmed: confirmed.has(v.id),
          ...proposals.get(v.id),
          request_approved: approved.has(v.id),
          entry_agreed: (() => {
            const entry = entries.get(v.id) ?? null;
            const gate = accessState(v, entry);
            return v.checklist?.email_only ? confirmed.has(v.id) && gate.confirmed :
              gate.requiresCode ? gate.ready : entryIsSettled(entry, v);
          })(),
          card_confirmed: cardConfirmed.has(v.id),
          client_phone: clientPhone.get(v.id) ?? null,
          issue_opened_at: issueOpened.get(v.id)?.opened_at ?? null,
          issue_reason: issueOpened.get(v.id)?.reason ?? null,
          issue_room: issueOpened.get(v.id)?.room ?? null,
          issue_decision: issueDecisions.get(v.id) ?? null,
        };
      }), ...olderRequests.map(v => annotateVisit(v, null))],
    });
  } catch (err) {
    console.error(JSON.stringify({ requestId, step: "owner", error: err instanceof Error ? err.message : String(err) }));
    return json(500, { ok: false, error: "server_error" });
  }
}
