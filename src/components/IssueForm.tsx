// The "Report an issue" form, shared by /report (awaiting view, open-issue
// follow-up, paid view) and the embedded report section on /visit. Defined
// at module level so typing never remounts it and loses focus. The uses
// differ only in the submit label and the helper text.
//
// The room picker lists only the report's REAL rooms plus "Other / not
// listed" — never a hardcoded room list (a hardcoded "Bathroom" next to
// the report's "Bathrooms" / "Bathroom 1" would let the client pick a
// room that isn't in the report).
import { useRef, useState } from "react";
import { convertToJpeg } from "@/lib/imageConvert";
import { Button } from "@/components/ui/button";

export type IssueFormProps = {
  rooms: string[];
  room: string;
  onRoom: (v: string) => void;
  text: string;
  onText: (v: string) => void;
  closed?: boolean;
  busy: boolean;
  submitLabel: string;
  helper: string;
  onSubmit: (photo: string) => void;
  onCancel: () => void;
};

type Attachment =
  | { status: "empty" | "preparing" | "failed" }
  | { status: "ready"; data: string };

function readPhoto(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" && reader.result ? resolve(reader.result) : reject();
    reader.onerror = reader.onabort = () => reject();
    reader.readAsDataURL(blob);
  });
}

export function IssueForm({ closed, rooms, room, onRoom, text, onText, busy, submitLabel, helper, onSubmit, onCancel }: IssueFormProps) {
  // Keep the bytes with the file input. Closing the form discards both.
  const [photo, setPhoto] = useState<Attachment>({ status: "empty" });
  const input = useRef<HTMLInputElement>(null);
  const selection = useRef(0);

  const pick = async (file: File | null) => {
    const current = ++selection.current;
    if (!file) {
      setPhoto({ status: "empty" });
      return;
    }
    setPhoto({ status: "preparing" });
    try {
      // /api/report accepts up to 1,400,000 characters including the data URL prefix.
      for (const side of [2048, 1280, 900]) {
        const jpeg = await convertToJpeg(file, side);
        if (current !== selection.current) return;
        if (jpeg.size > 1_000_000) continue;
        const data = await readPhoto(jpeg);
        if (current === selection.current) setPhoto({ status: "ready", data });
        return;
      }
    } catch {
      // The client can still send the issue without a photo.
    }
    if (current === selection.current) setPhoto({ status: "failed" });
  };

  return (
    <div className="text-left">
      <label htmlFor="issue-room" className="block font-semibold mb-2">
        Which room?
      </label>
      <select
        disabled={busy}
        id="issue-room"
        value={room}
        onChange={(e) => onRoom(e.target.value)}
        className="w-full rounded-xl border border-border bg-card p-3 text-sm mb-3"
      >
        <option value="">Choose a room…</option>
        {rooms.map((r) => (
          <option key={r} value={r}>{r}</option>
        ))}
        <option value="Other">Other / not listed</option>
      </select>
      <label htmlFor="issue-text" className="block font-semibold mb-2">
        What isn&apos;t right?
      </label>
      <textarea
        disabled={busy}
        id="issue-text"
        value={text}
        onChange={(e) => onText(e.target.value)}
        rows={4}
        maxLength={500}
        placeholder="Tell us what happened."
        className="w-full rounded-xl border border-border bg-card p-3 text-sm mb-3"
      />
      <label htmlFor="issue-photo" className="block font-semibold mb-2">
        Add a photo <span className="font-normal text-muted-foreground">(optional)</span>
      </label>
      <input
        id="issue-photo"
        type="file"
        accept="image/*"
        ref={input}
        disabled={busy}
        onChange={(e) => void pick(e.target.files?.[0] ?? null)}
        className="w-full text-sm mb-1"
      />
      <p className="text-xs text-muted-foreground mb-2">
        Up to 15 MB per photo. We compress it before sending. Issue photos are available for 90 days after upload.
      </p>
      <div role="status" className="text-sm">
        {photo.status === "preparing" && "Preparing photo…"}
        {photo.status === "ready" && "Photo attached."}
        {photo.status === "failed" && "We couldn’t attach this photo. Choose another or send without a photo."}
      </div>
      {photo.status !== "empty" && (
        <Button type="button" variant="link" disabled={busy} onClick={() => {
          if (input.current) input.current.value = "";
          void pick(null);
        }}>
          Remove photo
        </Button>
      )}
      {closed ? <IssueContact /> : <p className="text-sm mb-3">{helper}</p>}
      <div className="flex flex-col sm:flex-row gap-3">
        {!closed && <Button variant="hero" size="lg" disabled={busy || photo.status === "preparing" || !text.trim()}
          onClick={() => onSubmit(photo.status === "ready" ? photo.data : "")}>
          {busy ? "Sending…" : photo.status === "failed" ? "Send without photo" : submitLabel}
        </Button>}
        <Button variant="outline" size="lg" disabled={busy} onClick={onCancel}>
          Back
        </Button>
      </div>
    </div>
  );
}

export const draftHelp = "This draft hasn’t been sent. Send it and wait for confirmation that automatic payment is paused. We’ll reply within one business day.";
export const paidHelp = "This visit is paid. Sending a message won’t issue a refund automatically. We’ll review it and reply by email within one business day.";
export const damageHelp = "The 24-hour review period has ended. For damage, email us within 48 hours of service with a description, photos and proof of value if applicable.";
export const support = <a className="underline break-all" href="mailto:hello@gatehousehomecleaning.com">hello@gatehousehomecleaning.com</a>;
export function IssueContact() {
  return <p className="my-3 text-sm">The reporting window has closed. For help, email {support}.</p>;
}

export function ReceiptStatus({ report }: { report: { receipt_sent?: boolean } }) {
  if (report.receipt_sent) return <>Your receipt was emailed to you.</>;
  return <>We couldn’t confirm your receipt was sent. Check back shortly or request a copy at {support}. No further payment is needed.</>;
}

export default IssueForm;
