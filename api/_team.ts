import { createHmac } from "node:crypto";
import { cleanerLinkSecretCandidates, cleanerLinkUrl, mintCleanerLinkV2, verifyCleanerLinkV2 } from "./_cleaner_link.js";
import type { Checklist } from "./_room_report.js";
import { partnerRoomNames } from "../src/lib/teamRooms.js";

export type TeamProfile = { lead_name?: string; partner?: { id: string; name: string } };
export type TeamRole = "lead" | "partner";

// The partner has a separate signed capability. Neither URL contains the
// other's issuance. Revoking or rotating the lead issuance disables both.
export function partnerIssuance(secret: string, primary: string, partnerId: string) {
  return createHmac("sha256", secret).update(JSON.stringify(["gh-team-v1", primary, partnerId])).digest("hex").slice(0, 32);
}

export function partnerLinkUrl(primaryToken: string, partnerId: string): string {
  if (!partnerId) return "";
  for (const key of cleanerLinkSecretCandidates()) {
    const signed = verifyCleanerLinkV2(key, primaryToken);
    if (signed) return cleanerLinkUrl(mintCleanerLinkV2(key, signed.visitId, partnerIssuance(key, signed.issuanceId, partnerId)));
  }
  return "";
}

export function submittedBy(all: Checklist, role: TeamRole) {
  return role === "partner" ? all.partner_done : all.lead_done;
}

export function teamScope(all: Checklist, role: TeamRole) {
  const partner = partnerRoomNames(all.rooms);
  const owns = (room: string) => partner.has(room) === (role === "partner");
  return {
    ...all, rooms: all.rooms.filter(r => owns(r.name)),
    concerns: all.concerns?.filter(c => owns(c.room)),
    problem_note: role === "partner" ? all.partner_note : all.problem_note,
    partner_note: undefined, partner_done: undefined, lead_done: undefined, team_revisions: undefined,
    correction: all.correction && owns(all.correction.room) ? all.correction : undefined,
  };
}

export function combineTeamWork(all: Checklist, part: Checklist, role: TeamRole, revision: string): Checklist {
  const updates = new Map(part.rooms.map(r => [r.name, r]));
  return {
    ...all,
    rooms: all.rooms.map(r => updates.get(r.name) ?? r),
    ...(role === "partner" ? { partner_note: part.problem_note } : { problem_note: part.problem_note }),
    team_revisions: { ...all.team_revisions, [role]: revision },
  };
}
