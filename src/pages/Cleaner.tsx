import { priorityNames, readPriority, type VisitPriority } from "../../api/_visit_priority";
import { CLEANER_CALL, CLEANER_NO_ENTRY, CLEANER_WAIT } from "@/config/entry";
import { SMS_CLEANER, SMS_DETAILS, SMS_VERSION } from "@/lib/smsDisclosure";
import { resolveLinkToken } from "@/lib/tokenStrip";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Helmet } from "react-helmet-async";
import { CheckCircle, AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { convertToJpeg } from "@/lib/imageConvert";
import { ReportChecklistView } from "@/components/ReportContent";
import { createAutosaveQueue, type AutosaveState } from "@/lib/autosaveQueue";
import ClientContact from "@/components/ClientContact";
import CleanerDispatch, { type DispatchInfo, type JobUpdate } from "@/components/CleanerDispatch";
import { formatArrivalWindow } from "@/lib/utils";
import { photoBlocked } from "@/lib/photoPolicy";

import { allRoomsSkipped, scopeReviewRooms, roomNeeds, skipNeedsOwner, type Checklist, type CleanerConcern } from "../../api/_room_report";
import CleanerRoom, { type CleanerPhoto as Photo, type UploadState } from "@/components/CleanerRoom";
import VisitGuide from "@/components/VisitGuide";

type CleanerView = {
  ok: boolean;
  visit: {
    service: string | null;
    date: string | null;
    window: string | null;
    address: string | null;
    access_notes: string | null;
    entry?: { method: string | null; note: string; secret: string | null; secret_undecryptable?: boolean } | null;
    lockup_on?: string | null;
    entry_choice?: { method: string | null; detail: string | null; notes: string | null } | null;
    client_notes?: string | null;
    team_note?: string;
    no_photo_zones: string | null;
    // A4: the full client name — the header must show the whole name,
    // not just the first word. client_first_name stays for compat.
    client_name?: string | null;
    client_first_name: string;
    client_phone?: string | null;
  };
  email_only?: boolean;
  email_pending?: boolean;
  client_confirmed_entry?: boolean;
  entry_authorized?: boolean;
  entry_ready?: boolean;
  entry_requires_code?: boolean;
  entry_valid_until?: number;
  entry_changed_after_start?: boolean;
  reclean_entry_revision?: string;
  team?: { role: "lead" | "partner"; your_name?: string; unfinished_rooms?: string[]; teammate: string; partner_done: boolean; own_rooms?: string[]; review_required?: boolean; other_rooms: string[]; completed: number; total: number };
  checklist: Checklist;
  photos: Photo[];
  // MB-05: the revision the next checklist save/submit must echo back
  // (the row's updated_at) — the server answers 409 checklist_stale
  // when it moved first.
  checklist_revision?: string | null;
  report_status: string;
  report_bounced?: boolean;
  report_held?: boolean;
  editable: boolean;
  confirmed: boolean;
  dispatch?: DispatchInfo | null;
  cancelled?: boolean;
  owner_note: string | null;
  // A re-clean the owner agreed (date + the decision text + the
  // assigned cleaner), and the client's original complaint (room +
  // text + source) — null when no re-clean was agreed / no issue
  // was filed. Task 4: the re-clean has its own cleaner and status.
  reclean?: { date: string; note: string; cleaner_name?: string; status?: string } | null;
  client_issue?: { reason: string; room: string; source: string } | null;
  degraded?: boolean;
  error?: string;
};

// Keep work in progress on a network failure, but never retain a code
// or a green light to travel from the previous snapshot.
function clearEntry(data: CleanerView): CleanerView {
  return {
    ...data, entry_authorized: false, entry_valid_until: undefined, reclean_entry_revision: undefined,
    dispatch: data.dispatch?.access === "confirmed" ? { ...data.dispatch, access: null } : data.dispatch,
    visit: { ...data.visit, entry: data.visit.entry ? { ...data.visit.entry, secret: null } : null },
  };
}

const Cleaner = () => {
  const [searchParams] = useSearchParams();
  // One-time link token: resolved from the URL once, then stripped from
  // the address bar so it never reaches analytics (see tokenStrip.ts).
  // searchParams stays for the preview flag (?pv=1), which the strip
  // preserves in the URL.
  const [ct] = useState<string>(() => resolveLinkToken("ct", "gh_cleaner_ct", searchParams.toString()));
  const preview = searchParams.get("pv") === "1";
  const [emailFallback, setEmailFallback] = useState<string[]>([]);
  const [data, setData] = useState<CleanerView | null>(null);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState(false);
  const [openRoom, setOpenRoom] = useState<string | null | undefined>(undefined);
  // Item 10: opening a room scrolls it to the top of the screen (with
  // an offset under the sticky header), so the cleaner starts at the
  // room's first step instead of its middle. Only on an explicit
  // open — never on first load, on close, or on a background refresh.
  const roomRefs = useRef<Record<string, HTMLElement | null>>({});
  const scrollToRoom = useCallback((name: string) => {
    const el = roomRefs.current[name];
    if (!el) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.querySelector<HTMLElement>(":scope > summary")?.focus({ preventScroll: true });
    el.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "start" });
  }, []);
  const [checklist, setChecklist] = useState<Checklist>({ rooms: [] });
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  const [busy, setBusy] = useState(false);
  const [startError, setStartError] = useState("");
  const dispatchWriting = useRef(false);
  const [dispatchError, setDispatchError] = useState("");
  const [dispatchPending, setDispatchPending] = useState(false);
  const sending = useRef(false);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  const [verifyRemoval, setVerifyRemoval] = useState(false);
  const uncertainPhoto = useRef<string | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [missing, setMissing] = useState<string[]>([]);
  // K06: visible autosave status — "Saved" only after the server confirms.
  const [saveState, setSaveState] = useState<AutosaveState>("idle");
  // A save writes the whole checklist, including changes in previous rooms.
  const unsavedRooms = useRef(new Set<string>());
  // Last successful refresh (Atlanta time) — the page refetches when
  // the tab becomes visible again, so a stale entry/date never sits
  // unnoticed.
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  // Whether a load has ever succeeded. A refetch that fails on the
  // network must not wipe a loaded page (see load()).
  const dataLoaded = useRef(false);
  const loadId = useRef(0);

  // MB-05: the server revision of the checklist this tab loaded (and
  // the newest one a save returned). Every save/submit echoes it back;
  // a 409 means another tab/device moved first. Kept in a ref so the
  // autosave write callback always sends the freshest known revision.
  const revisionRef = useRef<string | null>(null);
  // MB-32: mirrors the queue's "stale" state in a ref, so submit()
  // can tell a stale flush from a network failure after awaiting it
  // (the saveState closure it holds would be stale by then).
  const staleRef = useRef(false);
  // MB-05/MB-32: a submit that hits 409 checklist_stale sets this —
  // the stale banner (with its Reload button) then shows by the
  // submit error too, not only by the autosave status line.
  const [reviewedPriority, setReviewedPriority] = useState<VisitPriority>();
  const priority = readPriority(checklist.visit_priority);
  const checkPriority = priority && !checklist.priority_reviewed ? priority : undefined;
  const needsPriorityReview = !!checkPriority && reviewedPriority !== checkPriority;
  const [lockedOn, setLockedOn] = useState<string | null>(null);
  const [submitStale, setSubmitStale] = useState(false);
  // MB-30: the photo waiting for the owner-style in-page delete
  // confirmation — null when no delete is pending.
  const [deleteError, setDeleteError] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Photo | null>(null);

  const [smsChecked, setSmsChecked] = useState(false);
  const [smsFeedback, setSmsFeedback] = useState("");
  const post = useCallback(
    async (payload: Record<string, unknown>) => {
      if (preview) throw new Error("Preview is read-only.");
      const r = await fetch("/api/cleaner", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ct, ...payload }),
      });
      return (await r.json()) as Record<string, unknown> & { ok: boolean; error?: string };
    },
    [ct, preview],
  );
  const saver = useMemo(() => createAutosaveQueue<Checklist>(
    async (next) => {
      if (staleRef.current) return "stale";
      const r = await post({
        action: "checklist",
        checklist: next,
        // MB-05: echo the loaded revision; omit it only when the
        // server never sent one (old responses keep the old behaviour).
        ...(revisionRef.current ? { checklist_revision: revisionRef.current } : {}),
      });
      if (r.error === "checklist_stale") {
        staleRef.current = true;
        return "stale";
      }
      if (r.ok) {
        if (typeof r["checklist_revision"] === "string") revisionRef.current = r["checklist_revision"] as string;
        staleRef.current = false;
        return true;
      }
      return false;
    },
    state => {
      if (state === "saved") unsavedRooms.current.clear();
      setSaveState(state);
    },
  ), [post]);
  useEffect(() => { saver.activate(); return () => saver.dispose(); }, [saver]);

  const activeRead = useRef<number | null>(null);
  const hideEntry = useCallback(() => {
    setData(current => current && clearEntry(current));
  }, []);
  const load = useCallback(async (automatic = false) => {
    if (dispatchWriting.current || (automatic && activeRead.current !== null)) return;
    const id = ++loadId.current;
    activeRead.current = id;
    const startedAtRevision = saver.revision();
    const revisionBeforeLoad = revisionRef.current;
    try {
      // C1: preserve the owner/QA preview flag (?pv=1) on every load, so a
      // preview reload never creates a cleaner_link_opened event.
      const pv = searchParams.get("pv");
      const qs = `ct=${encodeURIComponent(ct)}${pv === "1" ? "&pv=1" : ""}`;
      const r = await fetch(`/api/cleaner?${qs}`);
      const j = (await r.json()) as CleanerView;
      if (id !== loadId.current) return;
      // A timer may run just before typing or a photo operation starts.
      // Never replace a draft or gallery with that older response.
      if (automatic && (sending.current || saver.isDirty() || saver.revision() !== startedAtRevision ||
        revisionBeforeLoad !== revisionRef.current)) return;
      if (!j.ok) {
        hideEntry();
        const err = j.error ?? "load_failed";
        // A refetch that fails must not wipe a loaded page: the cleaner
        // keeps working on the data they have (the "Updated …" stamp
        // shows it is stale). Only a dead link or a broken setup
        // replaces the form with the error page — and only those, never
        // a transient load failure, which used to show the misleading
        // "This link doesn't work" for a mere network hiccup.
        if (!dataLoaded.current || err === "link_expired" || err === "invalid_link" || err === "db_not_configured") {
          setError(err);
        } else {
          setRefreshError(true);
        }
        return;
      }
      dataLoaded.current = true;
      setError("");
      const expired = !!j.entry_valid_until && Date.now() >= j.entry_valid_until;
      const unverified = j.degraded === true || expired;
      setRefreshError(unverified);
      setData(preview || unverified || document.hidden ? clearEntry(j) : j);
      setLastUpdated(new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }));
      // Photo uploads refresh the page data too. A response started before
      // an edit must not replace the cleaner's newer local checklist.
      if (!staleRef.current && !saver.isDirty() && saver.revision() === startedAtRevision && revisionBeforeLoad === revisionRef.current) {
        if (!automatic || revisionBeforeLoad !== j.checklist_revision) {
          setLockedOn(null);
          setReviewedPriority(undefined);
        }
        revisionRef.current = j.checklist_revision ?? null;
        setChecklist(j.checklist ?? { rooms: [] });
      }
      // The server list replaces any optimistically shown photo (same id,
      // signed URL) — free its local preview URL now.
      for (const u of optimisticBlobUrls.current) URL.revokeObjectURL(u);
      optimisticBlobUrls.current.clear();
      setPhotos(j.photos ?? []);
      if (uncertainPhoto.current && !j.degraded) {
        const stillThere = j.photos?.some((p) => p.id === uncertainPhoto.current);
        setDeleteError(stillThere ? "The photo is still in the report. Remove it again if needed." : "");
        uncertainPhoto.current = null;
        setVerifyRemoval(false);
      }
    } catch {
      // Same as above: a failed refetch never wipes a loaded page.
      if (id === loadId.current) {
        hideEntry();
        if (!dataLoaded.current) setError("load_failed");
        else setRefreshError(true);
      }
    } finally {
      if (activeRead.current === id) activeRead.current = null;
    }
  }, [ct, searchParams, saver, hideEntry, preview]);

  useEffect(() => {
    void load();
  }, [load]);

  const todayET = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const photoRoomNames = [...checklist.rooms.map(r => r.name), ...(data?.team?.other_rooms ?? [])];
  const partner = data?.team?.role === "partner";
  const waitForPartner = data?.team?.role === "lead" && !data.team.partner_done;
  const awaitingDecision = !!checklist.concerns?.some((c) => !c.decision);
  const awaitingStart = !!checklist.free_cancellation && !checklist.started_at &&
    (data?.report_status === "none" || data?.report_status === "draft");
  const watchVisit = !!data && !data.cancelled && !error && !preview && (
    data.email_pending || data.confirmed === false || (data.editable && (waitForPartner || awaitingDecision || (awaitingStart && data.visit.date === todayET)))
  );
  // Clear stale access even when autosaves pause the normal refresh timer.
  useEffect(() => {
    if (!data?.entry_valid_until) return;
    const timer = window.setTimeout(() => {
      hideEntry();
      if (!data.checklist.started_at) setRefreshError(true);
    }, Math.max(0, Math.min(data.entry_valid_until - Date.now(), 90_000)));
    return () => window.clearTimeout(timer);
  }, [data, hideEntry]);
  // Follow an open decision or today's entry instructions only while the
  // cleaner can safely receive a new snapshot. No polling during edits.
  const pauseWatch = busy || !!pendingDelete || verifyRemoval || submitStale ||
    Object.values(uploads).some(upload => upload.status === "working") ||
    saveState === "saving" || saveState === "failed" || saveState === "stale";
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
      else {
        ++loadId.current;
        hideEntry();
      }
    };
    const timer = watchVisit && !pauseWatch ? window.setInterval(() => {
      if (document.visibilityState === "visible" && !sending.current && !saver.isDirty()) void load(true);
    }, 45_000) : undefined;
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [load, watchVisit, pauseWatch, saver, hideEntry]);

  const saveChecklist = useCallback(
    (next: Checklist, room?: string) => {
      if (room) {
        unsavedRooms.current.add(room);
        setReviewedPriority(undefined);
      }
      setChecklist(next);
      saver.schedule(next);
    },
    [saver],
  );

  const retrySave = () => { void saver.flush(); };

  // A navigation while offline can discard a checklist or the only copy of a pending upload.
  useEffect(() => {
    const warnIfUnsaved = (event: BeforeUnloadEvent) => {
      if (staleRef.current || (!saver.isDirty() && !Object.values(uploads).some((upload) => upload.file))) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnIfUnsaved);
    return () => window.removeEventListener("beforeunload", warnIfUnsaved);
  }, [saver, uploads]);

  const seenFiles = useRef(new Map<string, string | null>());
  // Blob URLs of optimistically shown photos (a photo whose register
  // succeeded but whose refetch has not landed yet). Revoked as soon as
  // the server list replaces them, so they never leak past the session.
  const optimisticBlobUrls = useRef<Set<string>>(new Set());

  const uploadPhoto = async (room: string, kind: "after" | "before", file: File, uploaded?: UploadState["uploaded"]) => {
    if (photoBlocked(data?.visit.no_photo_zones, room, photoRoomNames) || checklist.rooms.find((r) => r.name === room)?.no_photos) return;
    const tempId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const signature = `${room}|${kind}|${file.name}|${file.size}|${file.lastModified}`;
    if (seenFiles.current.has(signature)) {
      setUploads((u) => ({
        ...u,
        [tempId]: {
          room, kind, label: file.name || "photo", status: "error",
          error: "This looks like the same photo you already added for this room — skipped to avoid a duplicate.",
        },
      }));
      return;
    }
    ++loadId.current;
    seenFiles.current.set(signature, null);
    setUploads((u) => ({ ...u, [tempId]: { room, kind, label: file.name || "photo", status: "working", file } }));
    try {
      if (!uploaded) {
        const blob = await convertToJpeg(file);
        const sign = await post({ action: "photo_sign", room, kind });
        if (sign.error === "photo_not_allowed") throw new Error("The client asked for no photos in this room. Record the room result without a photo.");
        if (!sign.ok || typeof sign["upload_url"] !== "string" || typeof sign["storage_path"] !== "string") {
          throw new Error("Couldn't start the upload. Check your connection and retry.");
        }
        const put = await fetch(sign["upload_url"] as string, {
          method: "PUT",
          headers: { "Content-Type": "image/jpeg", "x-upsert": "false" },
          body: blob,
        });
        if (!put.ok) throw new Error("The upload failed. Check your connection and retry.");
        uploaded = { path: sign["storage_path"], blob };
      }
      const reg = await post({
        action: "photo_register",
        room,
        kind,
        storage_path: uploaded.path,
      });
      if (!reg.ok) {
        if (reg.error === "photo_not_allowed") throw new Error("The client asked for no photos in this room. Record the room result without a photo.");
        if (reg.error === "invalid_photo_file") {
          throw new Error("That file isn't a usable photo (JPG/PNG/HEIC, up to 15 MB). Please pick another one.");
        }
        throw new Error("The photo uploaded but couldn't be saved. Please retry.");
      }

      // Optimistic: show the photo at once, with the real id from the
      // register response, so the room reads as photo-complete even if
      // the refetch below fails (flaky connection). Without this, a
      // successful upload followed by a failed refetch leaves the page
      // showing "no photo" while a re-upload hits the duplicate guard —
      // a dead end for the cleaner. The refetch replaces this entry
      // with the server row (same id, signed URL) when it lands.
      const photoId = typeof reg["photo_id"] === "string" ? (reg["photo_id"] as string) : null;
      seenFiles.current.set(signature, photoId);
      if (photoId) {
        // createObjectURL is universal in browsers; guard it so a
        // non-browser runtime (tests) never turns a saved photo into
        // an error — the refetch below is the fallback there.
        try {
          const previewUrl = URL.createObjectURL(uploaded.blob);
          optimisticBlobUrls.current.add(previewUrl);
          setPhotos((prev) => {
            if (prev.some((p) => p.id === photoId)) return prev;
            return [...prev, { id: photoId, room, kind, note: null, created_at: new Date().toISOString(), url: previewUrl }];
          });
        } catch {
          // No local preview available; the refetch below still shows it.
        }
      }
      await load();
    } catch (err) {
      seenFiles.current.delete(signature);
      setUploads((u) => ({
        ...u,
        [tempId]: {
          room, kind, file, uploaded,
          label: file.name || "photo",
          status: "error",
          error: err instanceof Error ? err.message : "Upload failed. Please retry.",
        },
      }));
      return;
    }
    setUploads((u) => {
      const next = { ...u };
      delete next[tempId];
      return next;
    });
  };

  const retryUpload = (tempId: string) => {
    const u = uploads[tempId];
    if (!u?.file) return;
    setUploads((prev) => {
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    void uploadPhoto(u.room, u.kind, u.file, u.uploaded);
  };
  const dismissUpload = (tempId: string) =>
    setUploads((prev) => {
      const next = { ...prev };
      delete next[tempId];
      return next;
    });

  const deletePhoto = async (photo: Photo) => {
    // MB-30: the actual delete runs only after the in-page confirm
    // (see the AlertDialog below) — a stray tap on the trash icon
    // never deletes a photo on its own.
    if (sending.current || uncertainPhoto.current) return;
    sending.current = true;
    setRemovingPhoto(true);
    setBusy(true);
    setDeleteError("");
    try {
      // Deletion advances the same revision as checklist saves.
      if (!await saver.flush()) {
        setDeleteError("The photo is still here. Save the checklist before removing it.");
        return;
      }
      const r = await post({ action: "photo_delete", photo_id: photo.id,
        ...(revisionRef.current ? { checklist_revision: revisionRef.current } : {}) });
      if (!r.ok) throw new Error("photo_delete");
      // Reads started before the commit may still contain this photo.
      ++loadId.current;
      if (typeof r.checklist_revision === "string") revisionRef.current = r.checklist_revision;

      if (photo.url && photo.url.startsWith("blob:")) {
        URL.revokeObjectURL(photo.url);
        optimisticBlobUrls.current.delete(photo.url);
      }
      for (const [signature, id] of seenFiles.current) {
        if (id === photo.id) seenFiles.current.delete(signature);
      }
      setPhotos((list) => list.filter((p) => p.id !== photo.id));
    } catch {
      uncertainPhoto.current = photo.id;
      setVerifyRemoval(true);
      setDeleteError("We couldn’t confirm the removal. Refresh the photos before sending.");
      await load();
    } finally {
      sending.current = false;
      setBusy(false);
      setRemovingPhoto(false);
    }
  };

  const submit = async () => {
    if (staleRef.current || uncertainPhoto.current) return;
    // C3: never submit while a photo is still uploading — a photo_register
    // landing after submit would hit report_locked and be lost from the
    // published report.
    if (Object.values(uploads).some((u) => u.status === "working")) {
      setSubmitError("Photos are still uploading — please wait until they finish, then press Finish again.");
      return;
    }
    if (Object.values(uploads).some((u) => u.status === "error")) {
      setSubmitError("A photo still needs attention. Retry it, or dismiss it if you don't want to include it.");
      return;
    }
    // MA-03: nothing to submit when the visit has no rooms at all —
    // the Finish button is disabled then, but never send an empty
    // report from here either.
    if (checklist.rooms.length === 0) {
      setSubmitError("This visit has no rooms listed yet — reload the page; if the list is still empty, contact the office.");
      return;
    }
    if (sending.current) return;
    if (needsPriorityReview) return;
    if (allRoomsSkipped(checklist.rooms)) {
      setSubmitError("No rooms were cleaned. Call Gatehouse. Do not send a completion report.");
      return;
    }
    if (checklist.concerns?.some((c) => !c.decision) || checklist.rooms.some((r) => skipNeedsOwner(r, checklist.concerns))) {
      setSubmitError("This report is on hold. Check the room for a response from Gatehouse.");
      return;
    }
    const incomplete = checklist.rooms.filter((r) => roomNeeds(r, photos, data?.visit.no_photo_zones, photoRoomNames));
    if (incomplete.length) {
      setMissing(incomplete.map((r) => r.name));
      setSubmitError("Check the room result, reason, or after photo.");
      return;
    }
    sending.current = true;
    setBusy(true);
    setSubmitError("");
    setSubmitStale(false);
    setMissing([]);
    try {
      // Flush the debounced checklist save first, so the submitted report
      // contains the latest edits (no debounce/autosave race).
      if (!await saver.flush()) {
        // MB-32: a stale flush means another tab moved the checklist —
        // say so and offer a reload instead of the generic retry.
        if (staleRef.current) {
          setSubmitStale(true);
          setSubmitError("This checklist changed in another tab — reload the page to see the latest version before sending the report.");
        } else {
          setSubmitError("Couldn't save your latest checklist edits — please try again.");
        }
        return;
      }
      const r = await post({
        action: "submit",
        ...(lockedOn ? { locked_on: lockedOn } : {}),
        ...(checkPriority ? { reviewed_priority: reviewedPriority } : {}),
        checklist,
        // MB-05: echo the loaded revision, like every save.
        ...(revisionRef.current ? { checklist_revision: revisionRef.current } : {}),
      });
      if (r.ok) {
        if (r.partner_done) {
          setData(d => d?.team ? { ...d, team: { ...d.team, partner_done: true }, editable: false } : d);
          await load();
          return;
        }
        setData((d) => d ? { ...d, editable: false, report_status: r.published ? "sent" : "submitted",
          report_bounced: Boolean(r.published && (!r.email_sent || r.delivery_unconfirmed)), report_held: r.held === true } : d);
        await load();
        return;
      }
      if (r.error === "team_changed" || r.error === "partner_pending") {
        setSubmitError(r.error === "partner_pending" ? "Wait for your teammate to finish, then refresh." : "Your teammate saved work. Check the updated rooms and try again.");
        await load(); return;
      }
      if (r.error === "priority_review_required") {
        setReviewedPriority(undefined);
        setSubmitStale(true);
        setSubmitError("Reload the visit and check the client’s priority before sending.");
        return;
      }
      if (r.error === "lockup_changed") {
        setSubmitStale(true);
        setSubmitError(data?.email_only ? "Entry instructions changed. Reload and check with Gatehouse before finishing." : "Entry instructions changed. Reload and check with the client before finishing.");
        return;
      }
      // MB-05: a stale submit loses like a stale save — reload the
      // checklist and ask before overwriting, never publish over the
      // newer version. The Reload button below is the ask: nothing is
      // overwritten until the cleaner taps it.
      if (r.error === "checklist_stale") {
        staleRef.current = true;
        setSubmitStale(true);
        setSubmitError("This checklist changed in another tab — reload the page to see the latest version before sending the report.");
        return;
      }
      if (r.error === "no_work_completed") {
        setSubmitError("No rooms were cleaned. Call Gatehouse before leaving.");
        return;
      }
      if (r.error === "owner_decision_required") {
        setSubmitError("Wait for the owner’s decision before sending."); await load(); return;
      }
      if (r.error === "rooms_incomplete" && Array.isArray(r["missing"])) {
        setMissing(r["missing"] as string[]);
        setSubmitError("Check each room’s result, reason, and required after photo:");
        return;
      }
      // 16.11: the server's date gate is the backstop for the disabled
      // button — show its date instead of the generic connection text,
      // so a cleaner who moved past the client-side gate (e.g. after
      // an owner date change) sees why the server refused.
      if (r.error === "report_too_early") {
        const d = typeof r["visit_date"] === "string" ? (r["visit_date"] as string) : null;
        setSubmitError(d ? `This visit is on ${fmtDate(d)} — Finish unlocks after the visit.` : "This visit hasn't happened yet — Finish unlocks after the visit.");
        return;
      }
      setSubmitError("Couldn't submit. Check your connection and try again.");
    } catch {
      // G5 (cleaner half): busy always resets; re-read state before any
      // retry so a repeat cannot create a second action.
      setSubmitError("Couldn't reach the server — we don't know whether the report was sent. We're reloading the latest saved state; check it before sending the report again.");
      await load();
    } finally { sending.current = false; setBusy(false); }
  };

  const contactOwner = async (concern: CleanerConcern) => {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    try {
      if (!await saver.flush()) return false;
      const reply = await post({ action: "contact_gatehouse", concern_id: concern.id, kind: concern.kind, room: concern.room, note: concern.note });
      if (reply.ok) {
        if (reply.owner_emailed === false) setEmailFallback((ids) => [...ids, concern.id]);
        setChecklist((current) => ({ ...current, concerns: [...(current.concerns ?? []).filter((c) => c.id !== concern.id), concern] }));
      }
      await load();
      return reply.ok;
    } catch { await load(); return false; }
    finally { sending.current = false; setBusy(false); }
  };

  const fmtDate = (iso: string | null): string => {
    if (!iso) return "";
    const d = new Date(`${iso}T12:00:00`);
    return Number.isNaN(d.getTime())
      ? iso
      : d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  };

  // Short date for the disabled Finish label ("Finish unlocks on Nov 30").
  const fmtDateShort = (iso: string | null): string => {
    if (!iso) return "";
    const d = new Date(`${iso}T12:00:00`);
    return Number.isNaN(d.getTime())
      ? iso
      : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  };

  // Extension #2/#10: the warning icon used to sit under the fixed site
  // header — py-16 (64px) is less than the header height, so only the
  // lower half of the icon showed. page-shell is the same top clearance
  // the working view uses (88px desktop, 64px mobile), so the full icon
  // renders; shrink-0 keeps it from collapsing in the centered layout.
  if (error) {
    const retryable = !["invalid_link", "link_expired", "db_not_configured"].includes(error);
    return (
      <div className="min-h-screen bg-background page-shell px-4 pb-16 text-center">
        <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
        <AlertTriangle className="w-14 h-14 shrink-0 text-destructive mx-auto mb-4" strokeWidth={1.5} />
        <h1 className="font-heading text-2xl font-bold mb-3">
          {error === "link_expired" ? "This link has expired" : retryable ? "We couldn't load this visit" : "This link doesn't work"}
        </h1>
        <p className="text-muted-foreground max-w-sm mx-auto">
          {error === "link_expired"
            ? "Ask the office for a fresh link to this visit."
            : error === "db_not_configured"
              ? "The visit system isn't set up yet. Please contact the office."
              : error === "db_unavailable"
                ? "Something went wrong on our side — your link is fine. Please try again in a moment."
                : retryable ? "Check your connection, then try again."
                : "The link may be incomplete or no longer active. Ask the office for a fresh link."}
        </p>
        {!retryable && <Button asChild variant="hero" size="lg" className="mt-5">
          <a href="tel:+17705258599">Call Gatehouse</a>
        </Button>}
        {retryable && (
          <button type="button" onClick={() => void load()} className="mt-6 px-5 py-3 rounded-lg border border-border bg-background font-semibold min-h-[44px]">
            Try again
          </button>
        )}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const v = data.visit;
  const workDate = data.reclean?.date || v.date;
  const needsLockup = Boolean(v.lockup_on && lockedOn !== v.lockup_on);
  const authorized = data.entry_authorized && !preview && !refreshError && workDate === todayET;
  const mustConfirm = !authorized && !!(data.entry_requires_code || data.email_only ||
    (data.dispatch && data.dispatch.access !== "confirmed"));
  // Unconfirmed visits are read-only: the cleaner may look, but no
  // photos, checklist edits, or submit until the owner confirms. The
  // server enforces the same gate, so this is display, not security.
  // A cancellation supersedes every travel, entry and report instruction.
  if (data.cancelled) return (
    <div className="min-h-screen bg-background page-shell">
      <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
      <div className="cleaner-flow max-w-2xl mx-auto px-4 pb-6">
        <h1 className="font-heading text-3xl font-bold">This visit was cancelled.</h1>
        <p className="mt-3 text-lg">{fmtDate(workDate)}{v.service ? ` · ${v.service}` : ""}</p>
        <p className="my-3 text-lg">Do not travel to the home. If you’re already there, call Gatehouse.</p>
        <a className="inline-flex min-h-11 items-center font-semibold underline" href="tel:+17705258599">Call Gatehouse (770) 525-8599</a>
      </div>
    </div>
  );
  const dispatch = !data.reclean && !checklist.started_at && ["none", "draft"].includes(data.report_status)
    ? data.dispatch : null;
  if (dispatch?.answer === "declined" || dispatch?.access === "cancel_requested") return (
    <div className="min-h-screen bg-background page-shell">
      <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
      <div className="cleaner-flow max-w-2xl mx-auto px-4 pb-6">
        <h1 className="font-heading text-3xl font-bold">{dispatch.answer === "declined" ? "Job declined" : "Cancellation requested"}</h1>
        <p className="mt-3 text-lg">{fmtDate(workDate)}</p>
        <p role="status" className="my-3 text-lg">
          {dispatch.answer === "declined" ? "Gatehouse can see your decision." : "Gatehouse needs to review the client’s request."} Do not travel or start work.
        </p>
        <a className="inline-flex min-h-11 items-center font-semibold underline" href="tel:+17705258599">Call Gatehouse (770) 525-8599</a>
        <button type="button" className="block min-h-11 font-semibold underline" onClick={() => void load()}>Refresh</button>
        {refreshError && <p role="alert">Couldn’t refresh this update. Call Gatehouse for help.</p>}
      </div>
    </div>
  );
  const locked = !data.editable || data.confirmed === false || dispatch?.access === "unreachable";
  const updateDispatch = async (choice: JobUpdate) => {
    if (!dispatch || preview || busy || dispatchWriting.current || saver.isDirty() || sending.current || refreshError) return;
    // A read begun before this answer must never restore the old actions.
    ++loadId.current;
    hideEntry();
    dispatchWriting.current = true;
    setDispatchPending(true);
    setBusy(true);
    setStartError("");
    setDispatchError("");
    try {
      const result = await post({ action: "job_update", choice, version: dispatch.version });
      // Only a fresh GET can show access. A delayed reply to this POST
      // may already be obsolete if the client edited entry in another tab.
      if (!result.ok || !result.dispatch) {
        setDispatchError(result.error === "schedule_conflict"
          ? "This overlaps another job. Call Gatehouse before accepting."
          : result.error === "entry_not_ready" ? "Entry is incomplete. Do not travel. Contact Gatehouse."
          : result.error === "visit_state_changed" || result.error === "check_visit_date"
            ? "The visit changed. Check the current date and status before trying again."
            : "Couldn’t save your update. Do not travel until you’ve checked with Gatehouse.");
      }
    } catch {
      setDispatchError("Connection lost. Check your saved status before trying again. If unsure, call Gatehouse.");
    } finally {
      dispatchWriting.current = false;
      await load();
      setDispatchPending(false);
      setBusy(false);
    }
  };
  const roleLabel = data.team && <p className="font-semibold break-words">
    {partner ? "Second cleaner" : "Lead cleaner"}{data.team.your_name && <> · {data.team.your_name}</>}
  </p>;
  if (data.email_pending) return (
    <div className="min-h-screen bg-background page-shell">
      <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
      <div className="cleaner-flow max-w-2xl mx-auto px-4 pb-6 space-y-3">
        <h1 className="font-heading text-3xl font-bold">Wait for Gatehouse</h1>
        <p>{fmtDate(workDate)} · {formatArrivalWindow(v.window)} · {v.service}</p>
        <p role="status" className="rounded-xl bg-amber-50 text-amber-950 p-4 text-lg font-medium">Do not travel yet. Wait for Gatehouse to confirm access on the day of the visit. Check here before leaving.</p>
        {data.team && <div className="space-y-2 break-words">
          {roleLabel}
          <p>{partner ? "Your lead" : "Your teammate"} · {data.team.teammate}</p>
          {!!data.team.own_rooms?.length && <p><strong>Your rooms</strong> · {data.team.own_rooms.join(", ")}</p>}
          <p>{partner ? "Confirm your availability directly with Gatehouse. Your lead starts the visit and sends the report." : "You start the visit and send one report when both cleaners finish."}</p>
        </div>}
        {dispatch && !partner && !preview && dispatch.answer !== "accepted" && <div className="flex flex-wrap gap-3">
          <Button disabled={busy || dispatchPending || refreshError} onClick={() => void updateDispatch("accept")}>Accept job</Button>
          <Button variant="outline" disabled={busy || dispatchPending || refreshError} onClick={() => void updateDispatch("decline")}>Decline</Button>
        </div>}
        {dispatch?.answer === "accepted" && <p>Job accepted. Entry is still pending.</p>}
        {dispatchError && <p role="alert">{dispatchError}</p>}
        {refreshError && <p role="alert">Couldn’t refresh. Contact Gatehouse before leaving.</p>}
        <button className="block min-h-11 font-semibold underline" disabled={busy} onClick={() => void load()}>Refresh</button>
        <a href="tel:+17705258599" className="inline-flex min-h-11 items-center font-semibold underline">Call Gatehouse (770) 525-8599</a>
      </div>
    </div>
  );
  const needsStart = !locked && awaitingStart;
  const startCleaning = async (reclean = false) => {
    if (preview || busy || refreshError || (!reclean && mustConfirm)) return;
    ++loadId.current;
    hideEntry();
    setBusy(true);
    setStartError("");
    try {
      const result = await post(reclean ? { action: "confirm_reclean_entry", version: data.reclean_entry_revision } : { action: "start_cleaning" });
      if (!result.ok) setStartError("Check today’s entry instructions with Gatehouse before starting.");
    } catch {
      setStartError("We couldn’t confirm the start. Check your connection and try again before cleaning.");
    } finally {
      await load();
      setBusy(false);
    }
  };

  // B (payment-date gate): the visit has not happened yet — the report
  // may be sent only on or after the visit date, never before. "Today"
  // is the Atlanta calendar date (America/New_York), compared as
  // YYYY-MM-DD strings, mirroring the server gate in api/cleaner.ts.
  // The server enforces the same gate, so this is display, not security.
  const isFutureVisit = !!workDate && /^\d{4}-\d{2}-\d{2}$/.test(workDate) && workDate > todayET;
  const checkDate = needsStart && !isFutureVisit && v.date !== todayET;
  // Finish stays disabled until every room is ready — the cleaner sees
  // the missing list in section 3 instead of tapping Finish and getting
  // an error. submit() still checks as a backstop. MA-03: an empty
  // checklist is NOT "everything ready" — a visit with no rooms has
  // nothing to submit, so Finish stays disabled until at least one
  // room exists and is ready. (The server now seeds the standard
  // scope for a legacy row without a checklist, so 0 rooms should not
  // normally happen; this is the backstop.)
  const roomNames = photoRoomNames;
  const unfinished = checklist.rooms.filter((r) => roomNeeds(r, photos, v.no_photo_zones, roomNames));
  const notReadyCount = unfinished.length;
  const selectRoom = (name: string) => { setOpenRoom(name); requestAnimationFrame(() => scrollToRoom(name)); };
  const roomHasFailedUpload = (name: string) => Object.values(uploads).some((u) => u.room === name && u.status === "error");
  const roomAwaitingOwner = (room: Checklist["rooms"][number]) =>
    skipNeedsOwner(room, checklist.concerns) || !!checklist.concerns?.some((c) => c.room === room.name && !c.decision);
  const readyRoomCount = checklist.rooms.filter((room) => !unfinished.includes(room) &&
    !unsavedRooms.current.has(room.name) && !roomAwaitingOwner(room) &&
    !Object.values(uploads).some((u) => u.room === room.name)).length;
  const allRoomsReady = checklist.rooms.length > 0 && unfinished.length === 0;
  const noWork = allRoomsSkipped(checklist.rooms);
  const scopeReview = scopeReviewRooms(checklist.rooms).length > 0 || data.team?.review_required === true;
  const waitingForOwner = noWork || awaitingDecision || checklist.rooms.some((r) => skipNeedsOwner(r, checklist.concerns));
  const uploadingCount = Object.values(uploads).filter((u) => u.status === "working").length;
  const failedUploadCount = Object.values(uploads).filter((u) => u.status === "error").length;
  // Cabinets audit (fix 2): once the report is submitted the
  // "arrival window to be agreed" is stale history — show the date
  // alone instead of a window that will never be agreed.
  const windowLabel = v.window && !(v.window === "flexible" && (data.report_status === "submitted" || data.report_status === "sent"))
    ? formatArrivalWindow(v.window)
    : null;
  // Cabinets audit (fix 5): rooms with a published gallery (photos or
  // a skip reason) — the room-jump nav and the galleries below use the
  // same list, so a jump never points at nothing.
  const publishedRooms = checklist.rooms.filter((room) =>
    photos.some((ph) => ph.room === room.name && ph.kind !== "client") || room.skip_reason,
  );

  const inside = Boolean(checklist.started_at && !data.reclean);
  const correction = data.report_status === "returned" ? checklist.correction : null;
  const correctionRoom = correction && checklist.rooms.some(room => room.name === correction.room) ? correction.room : null;
  const canWork = !locked && !needsStart;
  const messages = checklist.concerns ?? [];
  const callForDecision = messages.some((c) => !c.decision && emailFallback.includes(c.id));
  const followUpRooms = canWork ? checklist.rooms.filter((r) =>
    roomAwaitingOwner(r) || messages.some((c) => c.room === r.name)) : [];
  const needsOwnerReview = scopeReview || !!data.reclean || (data.report_status === "returned" && !!data.client_issue);
  const entryContact = data.email_only ? "Gatehouse" : "the client";
  const arrivalDetails = (
    <>
      {data.email_only ? (!locked && !inside && <p className="rounded-xl bg-sage/25 p-3 font-semibold">
        {authorized ? <>{data.client_confirmed_entry ? "The client confirmed entry for today." : "Gatehouse confirmed entry by email."} Wait for the go-ahead from Gatehouse before traveling. If you can’t get in, contact Gatehouse right away and don’t start the visit.</>
          : "Do not travel yet. Refresh and check with Gatehouse."}
      </p>) : partner ? (!inside && !authorized && <p className="font-semibold">Do not travel until your lead confirms entry.</p>) : dispatch && !preview && (!v.date || v.date >= todayET) ? (
        <CleanerDispatch
          key={dispatch.version}
          dispatch={dispatch} confirmed={data.confirmed} entryReady={data.entry_ready}
          phone={v.client_phone} name={v.client_name ?? v.client_first_name}
          disabled={preview || pauseWatch || refreshError || !dispatch.version}
          sending={dispatchPending} error={dispatchError}
          onUpdate={choice => void updateDispatch(choice)}
        />
      ) : !locked && !inside && <div className="rounded-xl bg-sage/25 p-3 text-left">
        <p className="mb-2 font-semibold text-sage-foreground">{authorized ? "Entry confirmed with the client." : CLEANER_CALL}</p>
        <ClientContact phone={v.client_phone} name={v.client_name ?? v.client_first_name ?? null} />
        {!authorized && <p className="mt-2 text-sm">{CLEANER_NO_ENTRY}</p>}
        {data.reclean_entry_revision && <Button className="mt-2" disabled={busy || preview || refreshError}
          onClick={() => void startCleaning(true)}>Entry confirmed</Button>}
        {data.reclean && startError && <p role="alert" className="text-destructive">{startError}</p>}
      </div>}
      {v.address && (
        <div className="flex flex-wrap items-center justify-between gap-x-2">
          <p className="min-w-0 text-base"><span className="font-semibold">Address:</span> {v.address}</p>
          <a className="inline-flex min-h-11 shrink-0 items-center text-base font-medium underline underline-offset-4" target="_blank" rel="noreferrer" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(v.address)}`}>
            Open in Maps
          </a>
        </div>
      )}
      {!partner && !data.email_only && !locked && inside && <ClientContact phone={v.client_phone} name={v.client_name ?? v.client_first_name ?? null} />}
      {!partner && !data.entry_changed_after_start && <div className="rounded-xl border border-border bg-card p-4">
        <p className="font-heading text-lg font-bold mb-2">Getting in</p>
        {(() => {
          if (preview && data.entry_requires_code) return <p>Entry codes are hidden in preview.</p>;
          if (inside && data.entry_requires_code && !authorized) return <p>Refresh to check entry details. Contact Gatehouse if you need help.</p>;
          if (data.entry_requires_code && !data.entry_ready) return <p>A valid entry code is unavailable. Do not travel. Contact Gatehouse for help.</p>;
          if (data.entry_requires_code && data.entry_ready && !authorized) return <p>
            {refreshError ? "Refresh and check with Gatehouse before leaving." : "The code will appear here after entry is confirmed on the day of the visit."}
          </p>;
          // A preparation note alone does not replace an agreed entry
          // choice or imply that an entry code is required.
          if (v.entry && (v.entry.method || v.entry.secret || v.entry.secret_undecryptable)) {
            if (v.entry.method === "home") return (
              <div className="text-base space-y-1">
                <p>Client will be home to let you in.</p>
                {v.entry.note && <p><span className="font-semibold">Note:</span> {v.entry.note}</p>}
              </div>
            );
            if (v.entry.method === "someone") return (
              <div className="text-base space-y-1">
                <p>Someone else will meet you.</p>
                {v.entry.note && <p><span className="font-semibold">Note:</span> {v.entry.note}</p>}
              </div>
            );
            if (v.entry.secret && authorized) return (
              <div className="text-base space-y-1">
                <p><span className="font-semibold">Entry details:</span> {v.entry.secret}</p>
                <p className="text-sm">Use this code only for this visit. Keep it out of photos, messages and notes.</p>
                {v.entry.note && <p><span className="font-semibold">Note:</span> {v.entry.note}</p>}
              </div>
            );
            if (v.entry.secret_undecryptable) return <div className="text-base space-y-1">
              <p>The saved entry code couldn’t be read. {data.email_only ? "Call Gatehouse before leaving." : "Ask the client how to get in before you leave. If you can’t reach them, contact Gatehouse."}</p>
            </div>;
            if (v.entry_choice?.detail === "other" && v.entry.note?.trim()) return (
              <div className="space-y-1">
                <p>Confirm these entry instructions with {entryContact} before leaving.</p>
                <p><span className="font-semibold">Note:</span> {v.entry.note}</p>
              </div>
            );
            return (
              <div className="text-base space-y-1">
                <p>No entry code has been provided. Contact {entryContact} before you leave.</p>
                {v.entry.note && <p><span className="font-semibold">Note:</span> {v.entry.note}</p>}
              </div>
            );
          }
          const choice = { ...v.entry_choice, notes: v.entry?.note ?? v.entry_choice?.notes };
          if (choice?.method === "home") return (
            <div className="text-base space-y-1">
              <p>Client will be home to let you in.</p>
              {choice.notes && <p><span className="font-semibold">Note:</span> {choice.notes}</p>}
            </div>
          );
          if (choice?.method === "other_person") return (
            <div className="text-base space-y-1">
              <p>Someone else will meet you.</p>
              {choice.notes && <p><span className="font-semibold">Note:</span> {choice.notes}</p>}
            </div>
          );
          if (choice?.method === "arrange_before" && (choice.detail === "door_code" || choice.detail === "lockbox")) {
            return (
              <div className="text-base space-y-1">
                <p>No entry code has been provided. Contact {entryContact} before you leave.</p>
                {choice.notes && <p><span className="font-semibold">Note:</span> {choice.notes}</p>}
              </div>
            );
          }
          return (
            <div className="text-base space-y-1">
              <p>Entry arrangements are still missing. Contact {entryContact} before you leave.</p>
              {choice?.notes && <p><span className="font-semibold">Note:</span> {choice.notes}</p>}
            </div>
          );
        })()}
      </div>}
    </>
  );

  return (
    <div className="min-h-screen bg-background page-shell">
      <Helmet><meta name="robots" content="noindex,nofollow" /></Helmet>
      <div className="cleaner-flow mx-auto max-w-2xl px-4 pb-8 [overflow-wrap:anywhere]">
        <p className="mb-1 text-sm font-semibold tracking-wide text-primary">GATEHOUSE HOME CLEANING</p>
        {preview && <p role="status" className="mb-2 rounded-lg bg-amber-50 p-3 font-semibold text-amber-950">Preview only. Open your assigned link to make changes.</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-heading text-3xl font-bold mb-1">Your cleaning job</h1>
          {!data.email_only && !partner && <VisitGuide />}
        </div>
        <p className="mt-1 font-heading text-xl font-bold text-sage-foreground">
          {`${fmtDate(workDate)}${windowLabel && !data.reclean ? ` · ${windowLabel}` : ""}`}
        </p>
        {v.service && <p className="text-muted-foreground break-words">{`${v.service}${(v.client_name ?? v.client_first_name) ? ` · for ${v.client_name ?? v.client_first_name}` : ""}`}</p>}
        {data.team && <section role="status" className="mt-3 rounded-xl border bg-card p-4 space-y-2">
          {roleLabel}
          <h2 className="text-lg font-semibold">{partner ? "Your lead" : "Your teammate"} · {data.team.teammate}</h2>
          {data.team.partner_done && partner ? <p>Your rooms are saved. Your lead sends the combined report.</p>
            : <p>{partner ? (data.email_only ? "Wait for Gatehouse before traveling. Your lead starts the visit and sends one report. Finish only your rooms." : "Check with your lead before traveling. Your lead starts the visit and sends one report. Finish only your rooms.")
              : data.email_only ? "Gatehouse coordinates entry. You start the visit and send one report after both sets of rooms are ready." : "Confirm both cleaners can attend. You handle entry and send one report after both sets of rooms are ready."}</p>}
          <p>Team progress · {data.team.completed} of {data.team.total} rooms marked</p>
          {!locked && !inside && <p className="font-medium">Before starting, walk through the home together. Match each bedroom and bathroom to its number and check photo restrictions. Ask Gatehouse if anything is unclear.</p>}
          <details open={needsStart && !locked}><summary className="cursor-pointer py-2 font-semibold">Room assignments</summary>
            <p>Your rooms · {checklist.rooms.map(r => r.name).join(", ")}</p>
            <p>{data.team.teammate} · {data.team.other_rooms.join(", ")}</p>
          </details>
          {waitForPartner && <p>Waiting for your teammate to finish. Refresh to check progress.</p>}
          {!partner && data.team.partner_done && (data.team.review_required
            ? <p role="alert" className="rounded-lg bg-amber-50 p-3 font-semibold text-amber-950">
                Your teammate reported unfinished work{data.team.unfinished_rooms?.length ? " in " + data.team.unfinished_rooms.join(", ") : ""}. Check with them before leaving. Gatehouse must review the report.
              </p>
            : <p>Your teammate finished their rooms.</p>)}
        </section>}
        {/* B: the visit has not happened yet — the report can be sent
            only after the visit. The server rejects an early submit;
            this notice explains why Finish stays disabled. */}
        {isFutureVisit && !locked && (
          <p className="text-base font-medium rounded-lg border border-border bg-muted p-3 mt-3" role="status">
            {`This ${data.reclean ? "re-clean" : "visit"} is on ${fmtDate(workDate)} — you can send the report after the visit.`}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm text-muted-foreground">
          {lastUpdated && <span>Updated {lastUpdated} Atlanta time.</span>}
          <button type="button" className="inline-flex min-h-[44px] items-center px-1 font-semibold underline underline-offset-4" onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {refreshError && <p className="mt-3 rounded-lg border border-amber-500/60 bg-amber-50 p-3 text-base" role="alert">
          We couldn't refresh all visit details. Your saved work is still here. Refresh before relying on the date or entry instructions; if it still fails, call Gatehouse.
        </p>}
        {checkDate && <p className="mt-2 rounded-lg bg-amber-50 p-3 font-semibold text-amber-950" role="alert">
          This visit isn’t scheduled for today. <a href="tel:+17705258599" className="underline">Call Gatehouse</a> before traveling.
        </p>}
        {data.reclean && data.report_status !== "submitted" && data.report_status !== "sent" && (
          <div className="rounded-xl border border-primary/40 bg-primary/5 p-4 mt-4" role="status">
            <p className="text-base font-semibold">{`Re-clean agreed${data.reclean.date ? ` for ${fmtDate(data.reclean.date)}` : ""}${data.reclean.cleaner_name ? ` — ${data.reclean.cleaner_name}` : ""}`}</p>
            {data.reclean.note && <p className="text-base text-muted-foreground">{data.reclean.note}</p>}
            <p className="text-base text-muted-foreground">The owner will confirm the details with you — check the rooms below for what needs a second look.</p>
          </div>
        )}

        {data.confirmed === false && (!dispatch || preview) && (
          <div className="rounded-xl border border-amber-500/60 bg-amber-50 p-4 mt-4">
            <p className="text-base font-semibold">Visit awaiting confirmation</p>
            <p className="text-base text-muted-foreground">Reply to Gatehouse’s job offer to accept or decline. Opening this link does not accept the job. Wait for confirmation before traveling. Photos and sending unlock after confirmation.</p>
          </div>
        )}

        {data.report_status === "returned" && (data.owner_note || data.client_issue || correction) && (
          <div className="rounded-xl border border-amber-500/50 bg-amber-50 p-4 mt-4">
            <p className="text-base font-semibold mb-1">The owner sent this report back:</p>
            {data.owner_note ? <p className="text-base">{data.owner_note}</p>
              : correction && <p>{correction.room} — {correction.task}</p>}
            {data.client_issue && (
              <p className="text-base mt-2">
                {data.client_issue.source === "client" ? "What the client flagged" : "Issue reported"}
                {data.client_issue.room ? <> ({data.client_issue.room})</> : null}
                : “{data.client_issue.reason}”
              </p>
            )}
            {correctionRoom && canWork && (
              <button type="button" className="mt-1 min-h-11 text-left font-semibold underline underline-offset-4" onClick={() => selectRoom(correctionRoom)}>
                Open correction — {correctionRoom}
              </button>
            )}
          </div>
        )}
        {data.report_status === "submitted" && (
          <div className="rounded-xl border border-border bg-card p-4 mt-4 text-center" role="status">
            <CheckCircle className="w-8 h-8 text-sage-foreground mx-auto mb-2" strokeWidth={1.5} />
            {data.report_held ? (
              <>
                <p className="font-semibold">Report received — it&apos;s waiting for the owner to review the issue.</p>
                <p className="text-base text-muted-foreground">The owner will review it and let you know if anything needs a second look.</p>
              </>
            ) : (
              <>
                <p className="font-semibold">Gatehouse received your report. Client email has not been confirmed.</p>
                <p className="text-base text-muted-foreground">You&apos;re done here — thank you!</p>
              </>
            )}
          </div>
        )}
        {data.report_status === "sent" && data.report_bounced && (
          <div className="rounded-xl border border-amber-500/50 bg-amber-50 p-4 mt-4 text-center" role="status">
            <p className="font-semibold">Report saved. Client email delivery is unconfirmed.</p>
            <p className="text-base text-muted-foreground">The owner will re-send it. You don&apos;t need to do anything.</p>
          </div>
        )}
        {data.report_status === "sent" && !data.report_bounced && (
          <div className="rounded-xl border border-border bg-card p-4 mt-4 text-center" role="status">
            <CheckCircle className="w-8 h-8 text-sage-foreground mx-auto mb-2" strokeWidth={1.5} />
            <p className="font-semibold">Report published — the client can open it from their link.</p>
            <p className="text-base text-muted-foreground">You&apos;re done — thank you!</p>
          </div>
        )}
        {/* C: address/entry live here only while the job is in
            progress. Once the report is submitted, the job is done —
            the address and entry are no longer needed, so the block
            hides. (Gated on report_status, not `locked`: an
            unconfirmed visit still needs its address/entry.) */}
        {!(partner && data.team?.partner_done) && data.report_status !== "submitted" && data.report_status !== "sent" && (
          <div className="mt-2 space-y-3 rounded-2xl border border-border bg-card p-3 sm:p-5">
          {inside ? (
            <details>
              <summary className="cursor-pointer py-3 font-semibold">1. Visit details{!partner && !data.email_only && " & client contact"}</summary>
              <div className="mt-2 space-y-3">{arrivalDetails}</div>
            </details>
          ) : (
            <>
              <h2 className="font-heading text-xl font-bold">1. Before you go</h2>
              {arrivalDetails}
              <p className="text-sm text-muted-foreground">Bring your supplies and check pet notes and photo restrictions.</p>
              {!dispatch && <p className="text-sm text-muted-foreground">If you can no longer attend, call Gatehouse right away so we can arrange another cleaner.</p>}
            </>
          )}
          {data.entry_changed_after_start && <p role="status" className="rounded-xl bg-amber-50 p-3 text-amber-950">
            The entry instructions changed. Contact Gatehouse if you need help securing the home.
          </p>}
          {v.lockup_on && <p className="font-semibold">{inside ? "Lock up as agreed and check the door once everyone has finished." : "No one will be home. Confirm how to lock up with " + entryContact + " before you go."}</p>}
          {checkPriority && !locked && (
            <p className="rounded-lg bg-sage/20 px-3 py-2 text-sage-foreground">
              <strong>Client priority: {priorityNames[checkPriority]}.</strong> Double-check this area before you leave. Follow the full checklist and photo restrictions.
            </p>
          )}
          {inside && v.entry?.note && <p className="break-words"><strong>Entry note:</strong> {v.entry.note}</p>}
          {v.team_note && <p className="rounded-lg bg-sage/20 p-3 whitespace-pre-wrap break-words"><strong>Client instructions for both cleaners</strong><br />{v.team_note}</p>}
          {v.client_notes && (
            <p className="text-base"><span className="font-semibold">Customer notes:</span> {v.client_notes}</p>
          )}
          {v.no_photo_zones && (
            <p className="text-base text-destructive"><span className="font-semibold">Do not photograph:</span> {v.no_photo_zones}
              <span className="block">Confirm the room labels with {partner && !data.email_only ? "your lead" : entryContact} before taking pictures. If you’re unsure, skip the photo and mark it in the checklist.</span></p>
          )}
        </div>
        )}
        {/* C: the help line lives outside "Before you go" so it stays
            visible after the report is submitted too. One support
            block: the call names the owner, and texting gets its own
            sms: link instead of sharing the tel: one. */}
        <p className="text-base text-muted-foreground mt-4"><span className="font-semibold">Need help?</span>{!partner && !data.email_only && !locked && !inside ? <> If you can’t get in, call or text the client first. If you still can’t enter, pause the visit. Don’t submit a report. Contact Gatehouse right away. {CLEANER_WAIT} </> : " "}
          {/* Cabinets audit (fix 4): Call / Text as real 44px tap
              zones, not inline text links. */}
          <a className="underline inline-flex min-h-[44px] items-center px-1" href="tel:+17705258599">Call Gatehouse (owner Nick)</a>{" or "}
          <a className="underline inline-flex min-h-[44px] items-center px-1" href="sms:+17705258599">Text Gatehouse</a> at (770) 525-8599.{!locked && " If you damage something or skip a room without the client’s agreement, use Contact Gatehouse in that room."}</p>



        {/* Item 9: the "Entry not arranged yet" warning used to live
            here as a second copy of the entry state — the "Getting
            in" card above carries it now, so the duplicate is gone. */}

        {/* C: "Photo guidelines" is a quiet collapsed note, not a card —
            the room steps already explain the photos. */}
        <details className="mt-4">
          <summary className="text-base text-muted-foreground cursor-pointer min-h-[44px] flex items-center">Photo guidelines</summary>
          <p className="text-base text-muted-foreground mt-2">
            Please don&apos;t photograph people, documents, bank cards, alarm codes or other
            personal items. Photos go only into the client&apos;s report for this visit — they are
            never used for marketing without separate consent.
          </p>
          <p className="text-base text-muted-foreground mt-2">
            Take one clear after photo of each room you cleaned where photos are allowed. If you find damage before cleaning, contact Gatehouse before working in that area.
          </p>
        </details>



        {locked && (data.report_status === "submitted" || data.report_status === "sent") && checklist.rooms.length > 0 && (
          <div className="rounded-xl border border-border bg-card p-4 mt-4">
            <ReportChecklistView checklist={checklist} />
          </div>
        )}

        {locked && (
          <div className="mt-4 space-y-4">
            {/* Cabinets audit (fix 5): room jumps — the published
                galleries sit far below the checklist, so each room
                gets a jump straight to its photos. */}
            {publishedRooms.length > 1 && (
              <nav aria-label="Jump to a room's photos" className="flex flex-wrap gap-2">
                {publishedRooms.map((room) => (
                  <button
                    key={room.name}
                    type="button"
                    className="min-h-[44px] rounded-full border border-border bg-card px-3 text-sm font-semibold"
                    onClick={() => scrollToRoom(room.name)}
                  >
                    {room.name}
                  </button>
                ))}
              </nav>
            )}
            {publishedRooms.map((room) => {
              // The customer's own problem-report photos (kind "client")
              // belong to the owner review, not the cleaner's summary.
              const roomPhotos = photos.filter((ph) => ph.room === room.name && ph.kind !== "client");
              return (
                <div key={room.name} ref={(el) => { roomRefs.current[room.name] = el; }} className="rounded-xl border border-border bg-card p-4 scroll-mt-24">
                  <h2 className="font-heading text-xl font-bold mb-2">{room.name}</h2>
                  {room.skip_reason && (
                    <p className="text-base text-muted-foreground mb-2">Room note — {room.skip_reason}</p>
                  )}
                  <div className="grid grid-cols-3 gap-2">
                    {roomPhotos.map((ph) => {
                      const sameKind = roomPhotos.filter((x) => x.kind === ph.kind);
                      const frameNo = sameKind.indexOf(ph) + 1;
                      const stage = ph.kind === "before" ? "Before" : "After";
                      return (
                      <div key={ph.id} className="relative">
                        {ph.url ? (
                          <img
                            src={ph.thumb_url ?? ph.url}
                            alt={`${room.name} ${ph.kind}`}
                            className="rounded-lg object-cover w-full h-24"
                            loading="lazy"
                            onError={(e) => { if (ph.thumb_url && e.currentTarget.src !== ph.url) e.currentTarget.src = ph.url; }}
                          />
                        ) : (
                          <div className="rounded-lg bg-muted w-full h-24" />
                        )}
                        <span className="absolute left-1 top-1 text-[10px] bg-black/60 text-white px-1.5 py-0.5 rounded">
                          {sameKind.length > 1 ? `${stage} · ${frameNo} of ${sameKind.length}` : stage}
                        </span>
                      </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {needsStart && partner && <section className="mt-4 rounded-xl border bg-card p-4">
          <p className="font-semibold">Wait for your lead to start cleaning inside the home. Then refresh to open your rooms.</p>
          <details>
            <summary className="cursor-pointer py-2 font-semibold">Preview rooms and tasks</summary>
            <ReportChecklistView checklist={checklist} />
          </details>
        </section>}
        {needsStart && !partner && <section className="mt-4 rounded-xl border bg-card p-4 space-y-3">
            <h2 className="font-heading text-xl font-bold">2. Start at the home</h2>
            <p>Tap only when you’re inside and ready to clean. Wait for the checklist to open before starting. The client can cancel for free until then.</p>
            <details>
              <summary className="cursor-pointer py-2 font-semibold">Preview rooms and tasks</summary>
              <ReportChecklistView checklist={checklist} />
            </details>
            <Button variant="hero" size="lg" className="w-full" disabled={busy || isFutureVisit || checkDate || preview || refreshError || !!mustConfirm}
              onClick={() => void startCleaning()}>{busy ? "Checking visit…" : "Start cleaning"}</Button>
            {startError && <p role="alert" className="text-destructive">{startError}</p>}
          </section>}
        {!locked && !needsStart && checklist.rooms.length > 0 && (
          <div className="mt-4">
            <h2 className="font-heading text-xl font-bold">2. Clean each room</h2>
            <p className="mt-1 text-sm text-muted-foreground">Choose any room. You can reopen it at any time.</p>
          </div>
        )}
        {!locked && !needsStart && (checklist.rooms.length > 0 || saveState !== "idle") && (
          <div className="cleaner-progress sticky top-14 z-20 mt-2 rounded-xl border bg-card px-3 py-2 shadow-sm md:top-[72px] lg:top-[88px]">
            {checklist.rooms.length > 0 && <>
              <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm">
                <p className="font-semibold" aria-live="polite">Rooms ready: {readyRoomCount} of {checklist.rooms.length}</p>
                {(saveState === "saving" || saveState === "saved") && (
                  <span role="status" className="text-sage-foreground">
                    {saveState === "saving" ? "Saving…" : uploadingCount || failedUploadCount ? "Checklist saved." : "All changes saved."}
                  </span>
                )}
              </div>
              <progress className="mt-1 block h-1.5 w-full accent-primary" aria-label="Rooms ready" max={checklist.rooms.length} value={readyRoomCount} />
            </>}
            {saveState === "failed" && (
              <div role="alert" className="mt-1 flex items-center justify-between gap-1 rounded-lg bg-red-50 px-2 text-sm font-semibold text-red-900">
                Checklist not saved
                <button type="button" className="min-h-11 px-2 underline" onClick={retrySave}>Retry</button>
              </div>
            )}
            {saveState === "stale" && (
              <p className="mt-2 text-sm text-destructive" role="alert">
                This checklist changed in another tab —{" "}
                <button type="button" className="underline font-semibold" onClick={() => window.location.reload()}>reload to see the latest version</button>.
                Your unsaved edits will be replaced.
              </p>
            )}
          </div>
        )}
        {followUpRooms.length > 0 && (
          <section aria-label="Messages from Gatehouse" className="mt-3 rounded-xl border bg-card p-3">
            <h3 className="font-semibold">Room updates</h3>
            {callForDecision && (
              <p role="alert" className="mt-2 rounded-lg bg-amber-50 p-3 text-amber-950">
                Your message was saved, but the email to Gatehouse didn’t go through.{" "}
                <a className="font-semibold underline" href="tel:+17705258599">Call Gatehouse now</a>.
              </p>
            )}
            <div aria-live="polite" className="mt-1 flex flex-wrap gap-2">
              {followUpRooms.map(room => {
                const pending = messages.some(c => c.room === room.name && !c.decision);
                const needsContact = skipNeedsOwner(room, messages) &&
                  !messages.some(c => c.room === room.name && c.kind === "room_skipped");
                return (
                  <button key={room.name} type="button" className={pending || needsContact
                    ? "min-h-11 rounded-lg bg-amber-50 px-3 text-left text-sm font-semibold text-amber-950 underline"
                    : "min-h-11 rounded-lg bg-sage/30 px-3 text-left text-sm font-semibold text-sage-foreground underline"}
                    onClick={() => {
                      selectRoom(room.name);
                      if (needsContact) requestAnimationFrame(() => {
                        const button = roomRefs.current[room.name]?.querySelector<HTMLElement>("[data-contact-owner]");
                        button?.focus({ preventScroll: true });
                        button?.scrollIntoView?.({ block: "center" });
                      });
                    }}>
                    {needsContact ? "Report skip" : pending ? "Awaiting reply" : "View reply"} — {room.name}
                  </button>
                );
              })}
            </div>
            {awaitingDecision && !preview && <p className="mt-2 text-sm">
              {saveState === "failed" || saveState === "stale" || submitStale || verifyRemoval
                ? "Automatic updates are paused. Check the warning on this page or refresh for a reply."
                : "Keep this page open for a reply. You can work on other rooms while you wait."}
            </p>}
          </section>
        )}
        {!locked && !needsStart && checklist.rooms.map((room, i) => {
          const open = openRoom === undefined ? (correctionRoom ? room.name === correctionRoom : i === 0) : openRoom === room.name;
          const next = [...checklist.rooms.slice(i + 1), ...checklist.rooms.slice(0, i)]
            .find((candidate) => !roomAwaitingOwner(candidate) && (unfinished.includes(candidate) || roomHasFailedUpload(candidate.name)));
          return <CleanerRoom key={room.name} room={room} index={i} total={checklist.rooms.length} open={open}
            setOpen={() => open ? setOpenRoom(null) : selectRoom(room.name)} roomRef={(el) => { roomRefs.current[room.name] = el; }}
            photos={photos.filter((p) => p.room === room.name)} zones={v.no_photo_zones} roomNames={roomNames} concerns={checklist.concerns ?? []}
            pendingSave={unsavedRooms.current.has(room.name) ? saveState : undefined}
            busy={preview || busy || verifyRemoval} awaitingOwner={roomAwaitingOwner(room)}
            update={(changes) => saveChecklist({ ...checklist, rooms: checklist.rooms.map((r) => r.name === room.name ? { ...r, ...changes } : r) }, room.name)}
            upload={(kind, file) => void uploadPhoto(room.name, kind, file)} uploads={uploads} retry={retryUpload} dismiss={dismissUpload}
            remove={setPendingDelete} contact={contactOwner} next={next ? { name: next.name, open: () => selectRoom(next.name) } : undefined} />;
        })}

        {!locked && !needsStart && (
          <>
            <details className="rounded-xl border border-border bg-card p-4 mt-4">
              <summary className="min-h-[44px] cursor-pointer font-semibold">Add a note for Gatehouse (optional)</summary>
              <label className="block font-semibold mb-2 mt-2" htmlFor="problem-note">
                Anything the owner should know?
              </label>
              <textarea
                id="problem-note"
                className="w-full border border-border rounded-lg px-3 py-2 bg-background text-base"
                rows={3}
                disabled={busy || preview}
                placeholder="For example, supplies to bring next time"
                value={checklist.problem_note ?? ""}
                onChange={(e) => saveChecklist({ ...checklist, problem_note: e.target.value })}
              />
            </details>
            {deleteError && <p className="text-base text-destructive mt-4" role="alert">{deleteError}
              {verifyRemoval && <button type="button" className="min-h-11 px-2 underline" disabled={busy} onClick={() => void load()}>Refresh photos</button>}
            </p>}
            {submitError && (
              <p className="text-base text-destructive mt-4" role="alert">
                {submitError}
                {missing.length > 0 && <> {missing.join(", ")}</>}
                {submitStale && (
                  <>
                    {" "}
                    <button type="button" className="underline font-semibold" onClick={() => window.location.reload()}>
                      Reload the latest checklist
                    </button>
                  </>
                )}
              </p>
            )}
            {Object.values(uploads).some((u) => u.status === "error") && (
              <p className="text-base text-destructive mt-4" role="alert">
                Photos not uploaded:{" "}
                {checklist.rooms.filter((room) => roomHasFailedUpload(room.name)).map((room) => (
                  <button key={room.name} type="button" className="mr-2 min-h-11 font-semibold underline" onClick={() => selectRoom(room.name)}>{room.name}</button>
                ))}
              </p>
            )}
            {Object.values(uploads).some((u) => u.status === "working") && (
              <p className="text-base text-muted-foreground mt-4" role="status">
                Photos are still uploading — Finish will unlock when they are done.
              </p>
            )}
            <div className="mt-4 rounded-xl border bg-card p-4" role="status">
              <h2 className="font-heading text-xl font-bold">3. Finish your job</h2>
              {checkPriority && !noWork && (
                <label className="my-3 flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border p-3 font-semibold">
                  <input type="checkbox" className="h-6 w-6 shrink-0"
                    disabled={preview || busy || isFutureVisit || !allRoomsReady || waitingForOwner}
                    checked={!needsPriorityReview} onChange={e => setReviewedPriority(e.target.checked ? checkPriority : undefined)} />
                  I reviewed the client’s priority ({priorityNames[checkPriority]}) and noted any missed work.
                </label>
              )}
              {scopeReview && <p className="my-2 font-semibold text-amber-900">{partner
                ? "Tell your lead about unfinished work before leaving. Gatehouse will review the report."
                : "Check any unfinished work with Gatehouse before leaving. The client will not receive the report until Gatehouse approves it."}</p>}
              {waitForPartner ? <p className="my-2">Wait for your teammate to finish before securing the home or sending the report.</p>
                : partner ? <p className="my-2">Gather your supplies and check out with your lead. Your lead handles lock-up.</p>
                : v.lockup_on ? (
                <div className="my-3 space-y-2">
                  <p>Take your supplies outside, lock up as agreed and check the door. If you can’t lock up, contact {data.email_only ? "Gatehouse" : "the client and Gatehouse"} right away.</p>
                  <label className={needsLockup && allRoomsReady && !waitingForOwner
                    ? "flex min-h-12 items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 font-semibold text-amber-950"
                    : "flex min-h-12 items-center gap-3 rounded-xl border p-3 font-semibold"}>
                    <input type="checkbox" className="h-6 w-6 shrink-0" disabled={preview || busy || isFutureVisit || !allRoomsReady || waitingForOwner}
                      checked={!needsLockup} onChange={e => setLockedOn(e.target.checked ? v.lockup_on ?? null : null)} />
                    I locked up and left the home.
                  </label>
                </div>
              ) : <p className="my-2">Gather your supplies and secure the home as instructed.</p>}
              {!checklist.rooms.length && <p>No rooms listed for this visit yet. Refresh or contact Gatehouse.</p>}
              {unfinished.map((room) => <p key={room.name}><button type="button" className="min-h-11 font-semibold underline" onClick={() => selectRoom(room.name)}>{room.name}: {roomNeeds(room, photos, v.no_photo_zones, roomNames)}</button></p>)}
              {noWork && <p role="alert">No rooms were cleaned. Don’t send a completion report. <a className="font-semibold underline" href="tel:+17705258599">Call Gatehouse</a> to arrange the next step.</p>}
              {!noWork && waitingForOwner && <p>Report on hold. {awaitingDecision
                ? "Wait for the owner’s response. Check Room updates above."
                : "Open the skipped room and contact Gatehouse before finishing."}</p>}
              {failedUploadCount > 0 && <p>Retry failed photos, or dismiss any you don't want to include.</p>}
              {allRoomsReady && (saveState === "saved" || saveState === "idle") && !needsLockup && !needsPriorityReview && !removingPhoto && !verifyRemoval && !uploadingCount && !failedUploadCount && !waitingForOwner && !isFutureVisit && !preview && !waitForPartner && <p>{partner ? "Your lead will send the full report." : needsOwnerReview ? "Gatehouse will review this report before it goes to the client." : "Ready to send. The client will get a private report link by email."}</p>}
            </div>
            {/* Item 12: the button itself states why it is disabled —
                the cleaner must not have to guess. */}
            <Button variant="hero" size="lg" className="w-full mt-4" disabled={waitForPartner || preview || busy || needsLockup || needsPriorityReview || verifyRemoval || saveState === "stale" || submitStale || isFutureVisit || !allRoomsReady || uploadingCount > 0 || failedUploadCount > 0 || waitingForOwner} onClick={() => void submit()}>
              {removingPhoto ? "Removing photo…" : verifyRemoval ? "Refresh photos before sending" : busy
                ? partner ? "Finishing your rooms…" : "Sending report…"
                : isFutureVisit
                  ? `Finish unlocks on ${fmtDateShort(workDate)}`
                  : uploadingCount > 0
                    ? "Uploading photos…"
                    : failedUploadCount > 0
                      ? "Review failed photos"
                    : saveState === "stale" || submitStale
                      ? "Reload checklist before sending"
                      : noWork ? "No cleaning completed"
                : waitingForOwner
                        ? "Waiting for Gatehouse"
                        : checklist.rooms.length === 0
                          ? "Finish & send report"
                          : !allRoomsReady
                            ? `Complete ${notReadyCount} more room${notReadyCount === 1 ? "" : "s"}`
                : needsPriorityReview ? "Check the client’s priority"
                            : partner ? "Finish my rooms" : waitForPartner ? "Waiting for teammate" : scopeReview ? "Send to Gatehouse for review" : "Finish & send report"}
            </Button>
            <p className="text-base text-muted-foreground text-center mt-2">
              Your work saves automatically. Wait for confirmation after sending.
            </p>
          </>
        )}
        {!partner && import.meta.env.VITE_SERVICE_SMS_ENABLED === "true" && searchParams.get("pv") !== "1" && <details className="my-3">
          <summary>Assignment text messages</summary>
          <label><input type="checkbox" checked={smsChecked} onChange={e => setSmsChecked(e.target.checked)} /> {SMS_CLEANER} {SMS_DETAILS}</label>
          <p><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms</a></p>
          <button type="button" disabled={!smsChecked} onClick={async () => {
            try {
              const result = await post({ action: "sms_consent", agreed: true, version: SMS_VERSION });
              setSmsFeedback(result.ok ? "Preference saved. If previously opted out, reply START to the sender." : "Could not save. Check your roster phone with the owner.");
            } catch { setSmsFeedback("Could not save. Please try again."); }
          }}>Save text preference</button>
          <p role="status">{smsFeedback}</p>
        </details>}
        <section aria-labelledby="cleaner-pay" className="mt-6 space-y-2 border-t border-border pt-4 text-base">
          <h2 id="cleaner-pay" className="font-heading text-lg font-semibold">Your pay and return visit</h2>
          <p>Gatehouse sends your agreed pay within 1–3 business days after the completed visit, even if the client disputes the charge.</p>
          <p>Your rate includes one return visit to correct a confirmed issue from the original checklist. Gatehouse handles the complaint, sends you the specific task in writing, and coordinates the return.</p>
        </section>
      </div>
      {/* MB-30: deleting a photo asks first (same in-page dialog as
          the owner cabinet) — a stray tap on the trash icon never
          deletes a before/after photo on its own. */}
      <AlertDialog open={pendingDelete !== null}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this photo?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete ? `This removes the ${pendingDelete.kind} photo for ${pendingDelete.room}. If this is the only required after photo, add a replacement before sending.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingDelete(null)}>Keep photo</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => { const photo = pendingDelete; setPendingDelete(null); if (photo) void deletePhoto(photo); }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove photo
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default Cleaner;
