import { useEffect, useState } from "react";

const labels = {
  new: "New", waiting_cleaner: "Waiting for cleaner", waiting_client: "Waiting for client",
  booked: "Booked", closed: "Closed",
};
type Inquiry = {
  id: string; created_at: string; updated_at: string; name: string;
  email?: string; phone?: string; zip?: string; message?: string;
  status: keyof typeof labels; estimate_cents: number | null;
};
type Props = { headers: () => Record<string, string> };
const control = "min-h-11 rounded-lg border border-border bg-background px-3 text-base";

async function request(headers: Props["headers"], body: object, signal?: AbortSignal) {
  const response = await fetch("/api/booking-action", {
    method: "POST", headers: headers(), body: JSON.stringify(body), signal, cache: "no-store",
  });
  if (response.status === 409) throw new Error("This inquiry changed. Refresh before editing.");
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error("Please try again.");
  return data;
}

function Card({ item, headers, reload }: Props & { item: Inquiry; reload: () => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return <details className="border-t py-2">
    <summary className="min-h-11 cursor-pointer">
      <strong>{item.name}</strong> · {labels[item.status]}
      {item.estimate_cents != null && " · $" + (item.estimate_cents / 100).toFixed(2)}
      <span className="block text-sm text-muted-foreground">
        {new Date(item.created_at).toLocaleString("en-US", { timeZone: "America/New_York",
          month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET
        {item.zip && " · ZIP " + item.zip}
      </span>
    </summary>
    <p className="whitespace-pre-wrap py-2">{item.message}</p>
    <p>{item.email}</p><p>{item.phone}</p>
    <form className="mt-3 grid gap-2" onSubmit={async event => {
      event.preventDefault();
      if (saving) return;
      const values = new FormData(event.currentTarget);
      const price = String(values.get("estimate") ?? "").trim();
      if (price && (!/^\d+(\.\d{1,2})?$/.test(price) || +price <= 0 || +price > 21474836.47)) {
        setError("Enter a positive dollar amount or leave it blank."); return;
      }
      setSaving(true);
      setError("");
      try {
        await request(headers, { action: "inquiry_update", id: item.id, updated_at: item.updated_at,
          status: values.get("status"), estimate_cents: price ? Math.round(+price * 100) : null });
        reload();
      } catch (e) {
        setError(e instanceof Error && e.message.startsWith("This inquiry") ? e.message : "Could not confirm the save. Refresh to check.");
      } finally { setSaving(false); }
    }}>
      <label>Status<select name="status" className={control + " block w-full"} defaultValue={item.status}>
        {Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select></label>
      <label>Private estimate ($)<input name="estimate" inputMode="decimal" className={control + " block w-full"}
        defaultValue={item.estimate_cents == null ? "" : (item.estimate_cents / 100).toFixed(2)} /></label>
      <p className="text-sm">Only updates this note. No email, booking or charge.</p>
      {error && <p role="alert">{error}</p>}
      <button disabled={saving} className={control}>{saving ? "Saving…" : "Save inquiry"}</button>
    </form>
  </details>;
}

export function OwnerInquiries({ headers }: Props) {
  const [archived, setArchived] = useState(false);
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState<{ items: Inquiry[]; more: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const reload = () => setRefresh(n => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setPage(null);
    request(headers, { action: "inquiry_list", archived, offset }, controller.signal)
      .then(data => {
        if (!Array.isArray(data.items)) throw new Error();
        if (controller.signal.aborted) return;
        if (!data.items.length && offset) setOffset(offset - 20);
        else setPage(data);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [headers, archived, offset, refresh]);
  return <details className="mb-3 rounded-xl border border-border px-3">
    <summary className="min-h-11 cursor-pointer py-3 font-semibold">
      Website inquiries{archived ? " · Archive" : page && !offset ? " · " + page.items.length + (page.more ? "+" : "") + " open" : ""}
      {failed && " · Check email"}
    </summary>
    <div className="mb-2 flex flex-wrap gap-2">
      <button className={control} onClick={() => { setArchived(!archived); setOffset(0); }}>{archived ? "Open inquiries" : "Archive"}</button>
      <button className={control} onClick={reload}>Refresh inquiries</button>
    </div>
    {failed ? <p role="alert">Unavailable. Check your inbox and try again.</p> : !page ? <p>Loading…</p> :
      !page.items.length ? <p className="pb-3">No inquiries here.</p> :
      page.items.map(item => <Card key={item.id + item.updated_at} item={item} headers={headers} reload={reload} />)}
    {offset > 0 && <button className={control} onClick={() => setOffset(offset - 20)}>Previous</button>}
    {page?.more && <button className={control} onClick={() => setOffset(offset + 20)}>Next</button>}
  </details>;
}
