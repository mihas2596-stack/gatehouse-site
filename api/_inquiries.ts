import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { dbInsert, dbSelectStrict, dbUpdateReturning } from "./_db.js";

const table = "gh_inquiries";
export async function recordInquiry(requestId: string | undefined, fields: {
  name: string; email?: string; phone?: string; service?: string; zip?: string; message?: string;
}) {
  const key = createHash("sha256").update(JSON.stringify([requestId || randomUUID(), fields])).digest("hex");
  try {
    if (await dbInsert(table, { ...fields, dedup_key: key })) return true;
    // A lost response or a concurrent retry can leave a committed row.
    const prior = await dbSelectStrict(table, "select=id&dedup_key=eq." + key + "&limit=1");
    return prior.ok && prior.rows.length === 1;
  } catch {
    return false;
  }
}

const list = z.object({
  action: z.literal("inquiry_list"),
  archived: z.boolean(),
  offset: z.number().int().min(0).max(100000),
}).strict();
const edit = z.object({
  action: z.literal("inquiry_update"),
  id: z.guid(),
  updated_at: z.string().datetime({ offset: true }),
  status: z.enum(["new", "waiting_cleaner", "waiting_client", "booked", "closed"]),
  estimate_cents: z.number().int().positive().max(2147483647).nullable(),
}).strict();

// Called exclusively after the owner session check.
export async function ownerInquiry(body: unknown, json: (code: number, data: Record<string, unknown>) => unknown) {
  const parsed = z.discriminatedUnion("action", [list, edit]).safeParse(body);
  if (!parsed.success) return json(400, { ok: false, error: "invalid_request" });
  const d = parsed.data;
  const unavailable = () => json(503, { ok: false, error: "inquiries_unavailable" });
  try {
    if (d.action === "inquiry_list") {
      const filter = d.archived ? "in" : "not.in";
      const result = await dbSelectStrict(table,
        "select=id,name,email,phone,message,zip,status,estimate_cents,created_at,updated_at" +
        "&status=" + filter + ".(booked,closed)&order=created_at.desc,id.desc&limit=21&offset=" + d.offset);
      if (!result.ok) return unavailable();
      return json(200, { ok: true, items: result.rows.slice(0, 20), more: result.rows.length > 20 });
    }
    const rows = await dbUpdateReturning(table, "id=eq." + d.id + "&updated_at=eq." + encodeURIComponent(d.updated_at),
      { status: d.status, estimate_cents: d.estimate_cents });
    if (!rows) return unavailable();
    if (rows.length !== 1) return json(409, { ok: false, error: "refresh_required" });
    return json(200, { ok: true });
  } catch {
    return unavailable();
  }
}
