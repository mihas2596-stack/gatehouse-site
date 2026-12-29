import { useState, type RefCallback } from "react";
import { Camera, ImagePlus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { photoBlocked } from "@/lib/photoPolicy";
import { roomNeeds, roomResults, type ChecklistRoom, type CleanerConcern, type RoomResult } from "../../api/_room_report";

export type CleanerPhoto = { id: string; room: string; kind: string; note: string | null; created_at: string; url: string | null; thumb_url?: string | null };
export type UploadState = { room: string; kind: "before" | "after"; label: string; status: "working" | "error"; error?: string; file?: File; uploaded?: { path: string; blob: Blob } };

function ConcernForm({ room, disabled, send }: {
  room: ChecklistRoom; disabled: boolean; send: (c: CleanerConcern) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CleanerConcern["kind"]>("damage");
  const [note, setNote] = useState("");
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  return <div className="mt-4 border-t pt-3">

    <p className="text-sm text-muted-foreground">If you damaged an item or couldn't clean this room without the client's agreement, let Gatehouse know now.</p>
    <Button data-contact-owner type="button" variant="outline" className="mt-2 min-h-11" disabled={disabled} aria-expanded={open} onClick={() => {
      if (!open && !id) { const skipped = room.result === "skipped" && !room.client_requested_skip;
        setId(crypto.randomUUID()); setKind(skipped ? "room_skipped" : "damage"); setNote(skipped ? room.skip_reason ?? "" : ""); }
      setOpen(!open);
    }}>Contact Gatehouse</Button>
    {open && <div className="mt-3 space-y-2">
      <label className="block">What happened?
        <select className="mt-1 min-h-11 w-full max-w-full rounded-lg border p-2" disabled={disabled} value={kind} onChange={(e) => setKind(e.target.value as CleanerConcern["kind"])}>
          <option value="damage">I damaged an item</option><option value="room_skipped">Room skipped without client agreement</option>
        </select>
      </label>
      <label className="block">Message to Gatehouse
        <textarea className="mt-1 w-full rounded-lg border p-2" rows={2} maxLength={500} disabled={disabled} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <p className="text-sm text-muted-foreground">For Gatehouse only. Use the room note for anything the client should see.</p>
      <Button type="button" disabled={disabled || !note.trim()} onClick={async () => {
        setError("");
        if (await send({ id, room: room.name, kind, note: note.trim() })) { setOpen(false); setId(""); setNote(""); }
        else setError("Couldn’t confirm your message. Your draft is here. Try again or call Gatehouse.");
      }}>Send to owner</Button>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}

export default function CleanerRoom({ team, room, index, total, open, setOpen, roomRef, photos, zones, roomNames, concerns, busy, awaitingOwner,
  pendingSave, update, upload, uploads, retry, dismiss, remove, contact, next }: {
  team?: boolean;
  pendingSave?: import("@/lib/autosaveQueue").AutosaveState;
  room: ChecklistRoom; index: number; total: number; open: boolean; setOpen: () => void; roomRef: RefCallback<HTMLDetailsElement>;
  photos: CleanerPhoto[]; zones: string | null; roomNames?: string[]; concerns: CleanerConcern[]; busy: boolean; awaitingOwner: boolean;
  update: (changes: Partial<ChecklistRoom>) => void; upload: (kind: "before" | "after", file: File) => void;
  uploads: Record<string, UploadState>; retry: (id: string) => void; dismiss: (id: string) => void;
  remove: (p: CleanerPhoto) => void; contact: (c: CleanerConcern) => Promise<boolean>; next?: { name: string; open: () => void };
}) {
  const bookedNoPhotos = photoBlocked(zones, room.name, roomNames);
  const blocked = bookedNoPhotos || room.no_photos;
  const need = roomNeeds(room, photos, zones, roomNames);
  const roomUploads = Object.entries(uploads).filter(([, u]) => u.room === room.name);
  const hasFailedUpload = roomUploads.some(([, u]) => u.status === "error");
  const isUploading = roomUploads.some(([, u]) => u.status === "working");
  const status = hasFailedUpload ? "Photo needs retry" : isUploading ? "Uploading photo" :
    pendingSave === "failed" ? "Not saved" : pendingSave === "stale" ? "Reload needed" :
    pendingSave === "saving" ? "Saving changes" : awaitingOwner ? "Approval needed" : need ? (room.result ? "Needs attention" : "Not started") : "Ready";
  const controls = () => {
    const kind = "after";
    return <div className="mt-2">
      <p className="text-sm text-muted-foreground">
        {photos.some(p => p.kind === kind) && !isUploading && !hasFailedUpload
          ? <strong className="text-sage-foreground">After photo uploaded</strong>
          : "Take one clear photo of the cleaned room. Wait for it to upload."}
      </p>
      <div className="my-2 grid grid-cols-3 gap-2">{photos.filter((p) => p.kind === kind).map((p) => <div key={p.id} className="relative">
        {p.url ? <img src={p.thumb_url ?? p.url} alt={room.name + " " + p.kind} loading="lazy" className="h-24 w-full rounded-lg object-cover"
          onError={(e) => { if (p.thumb_url && p.url && e.currentTarget.src !== p.url) e.currentTarget.src = p.url; }} /> : <span>Preview unavailable</span>}
        <button type="button" className="absolute right-0 top-0 grid h-11 w-11 place-items-center rounded bg-black/60 text-white" aria-label="Remove photo" disabled={busy} onClick={() => remove(p)}><Trash2 size={16} /></button>
      </div>)}</div>
      <div className="flex flex-wrap gap-2">{[true, false].map((camera) => <label key={String(camera)}
        className={`relative flex min-h-11 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 ${camera ? "bg-primary text-primary-foreground" : ""}`}>
        {camera ? <Camera size={16} /> : <ImagePlus size={16} />}{camera ? "Take after photo" : "Gallery (after)"}
        <input type="file" className="absolute inset-0 w-full cursor-pointer opacity-0" accept="image/*" capture={camera ? "environment" : undefined}
          multiple={!camera} disabled={busy} onChange={(e) => { for (const f of Array.from(e.target.files ?? [])) upload(kind, f); e.target.value = ""; }} />
      </label>)}</div>
    </div>;
  };
  return <details open={open} ref={roomRef} className="mt-4 min-w-0 scroll-mt-24 rounded-xl border border-border bg-card p-4">
    <summary aria-expanded={open} className="flex min-h-12 cursor-pointer flex-wrap items-center justify-between gap-2" onClick={(e) => { e.preventDefault(); setOpen(); }}>
      <span><strong className="block font-heading text-xl">{room.name}</strong><small>Room {index + 1} of {total}</small></span>
      <span className={`rounded px-2 py-1 text-sm font-semibold ${status === "Ready" ? "bg-primary/10 text-foreground" : "bg-muted"}`}>{status}</span>
    </summary>
    {concerns.filter(c => c.room === room.name).map(c => (
      <div key={c.id} role="status" className={c.decision
        ? "mt-3 rounded-xl bg-sage/25 p-3 text-sage-foreground"
        : "mt-3 rounded-xl bg-amber-50 p-3 text-amber-950"}>
        <strong>{c.decision ? "Gatehouse response" : "Waiting for Gatehouse"}</strong>
        {c.decision && <p className="mt-1 font-medium">{c.decision}</p>}
        <p className="mt-2 text-sm font-semibold">Your message</p>
        <p className="text-sm">{c.note}</p>
      </div>
    ))}
    <p className="mt-3 text-sm text-muted-foreground">Check your work and fix anything you missed before choosing a result.</p>
    {team && room.result === "partial" ? <fieldset disabled={busy} className="mt-2">
      <legend className="font-semibold">Check the tasks you completed</legend>
      {room.items.map((it, i) => <label key={i} className="flex min-h-11 items-center gap-2">
        <input className="h-5 w-5 shrink-0" type="checkbox" checked={it.done} onChange={e =>
          update({ items: room.items.map((item, n) => n === i ? { ...item, done: e.target.checked } : item) })} />
        {it.label}
      </label>)}
    </fieldset> : <ul className="mt-2 list-disc space-y-1 pl-5">{room.items.map((it, i) => <li key={i}>{it.label === "Inside cabinets cleaned" ? "Clean inside cabinets and drawers" : it.label}</li>)}</ul>}
    <fieldset className="my-3" disabled={busy}><legend className="font-semibold">Room result</legend>
      <div className="mt-1 flex flex-wrap gap-2">{(Object.keys(roomResults) as RoomResult[]).map((value) => <label key={value}
        className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 ${room.result === value ? "border-primary bg-primary/5" : ""}`}>
        <input type="radio" name={`result-${room.name}`} checked={room.result === value} onChange={() => update({ result: value, client_requested_skip: undefined,
          ...(team ? { items: room.items.map(item => ({ ...item, done: value === "complete" })) } : {}) })} />{roomResults[value]}
      </label>)}</div>
    </fieldset>
    <label className="block font-medium">{room.result === "partial" || room.result === "skipped" ? "What did you skip and why?" : "Room note (optional)"}
      <input className="mt-1 min-h-11 w-full rounded-lg border px-3" maxLength={200} disabled={busy} value={room.skip_reason ?? ""} onChange={(e) => update({ skip_reason: e.target.value })} />
    </label><p className="mt-1 text-sm text-muted-foreground">The client sees this note. Leave out door codes and key instructions.</p>
    {room.result === "skipped" && <label className="mt-2 flex min-h-11 items-center gap-2"><input type="checkbox" disabled={busy}
      checked={!!room.client_requested_skip} onChange={(e) => update({ client_requested_skip: e.target.checked })} />The client asked me to skip this room</label>}
    {bookedNoPhotos ? <p className="my-3 font-semibold">No photos in this room.</p> : <label className="my-2 flex min-h-11 items-center gap-2">
      <input type="checkbox" checked={!!room.no_photos} disabled={busy} onChange={(e) => update({ no_photos: e.target.checked })} />The client requested no photos here</label>}
    {!blocked && room.result !== "skipped" && <div className="mt-3"><h3 className="font-semibold">After photo</h3>{controls()}</div>}
    {roomUploads.map(([id, u]) => u.status === "working" ?
      <p key={id} role="status" className="mt-2">Uploading photo…</p> :
      <div key={id} role="alert" className="mt-2 rounded-lg border p-3">
        <p>{u.error || "Photo not uploaded."}</p>
        {u.file && !blocked && (u.kind !== "after" || room.result !== "skipped") &&
          <Button type="button" variant="outline" className="mt-1 min-h-11" disabled={busy} onClick={() => retry(id)}>Retry</Button>}
        <Button type="button" variant="ghost" className="mt-1 min-h-11" disabled={busy} onClick={() => dismiss(id)}>Dismiss</Button>
      </div>)}
    <ConcernForm room={room} disabled={busy} send={contact} />
    {!need && !awaitingOwner && !hasFailedUpload && !isUploading && next &&
      <Button type="button" variant="outline" className="mt-4 w-full min-h-12" onClick={next.open}>Next room — {next.name}</Button>}
  </details>;
}
